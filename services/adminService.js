// services/adminService.js
const { deveSerCobrado, getCicloCobranca, getCicloParaCliente, foraDoCiclo } = require('./statusService');
const { comTimeout } = require('./whatsappService');
const { TIPO_LABEL } = require('./tipoCobranca');

// =====================================================
// AVISO DE PENDENTES — só informa os admins, NÃO dispara
// cobrança nenhuma. Cobrança real é sempre manual (painel/PWA).
// =====================================================
async function enviarAvisoPendentes(client, ADMINISTRADORES, dataVenc, tipo, listaClientes) {
    const nomes = listaClientes.slice(0, 30).map((c, i) => `${i + 1}. ${c.nome}`).join('\n');
    const extra = listaClientes.length > 30 ? `\n... e mais ${listaClientes.length - 30}` : '';

    const mensagem =
        `📋 *AVISO DE PENDENTES*\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📅 *Dia ${dataVenc}* — ${TIPO_LABEL[tipo] || tipo}\n` +
        `👥 *${listaClientes.length} pendente(s):*\n\n` +
        `${nomes}${extra}\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `ℹ️ Cobre pelo painel quando quiser.`;

    for (const adm of ADMINISTRADORES) {
        await comTimeout(client.sendMessage(adm, mensagem), 30000, 'sendMessage-aviso').catch(() => {});
    }
}

// =====================================================
// AVISO DE PENDENTES — CLIENTES COM config_cobranca CUSTOMIZADA
// Bloco separado do calendário fixo acima — não mexe em nada do que já
// funciona pros clientes 10/20/30 legados. Usa diff em dias reais (via
// Date) em vez de aritmética de dia-do-mês, pra não repetir os bugs de
// virada de mês que corrigimos no calendário fixo.
// =====================================================
async function verificarClientesCustomizados(client, firebaseDb, ADMINISTRADORES, agoraBR, opcoes = {}) {
    // limit obrigatorio pela regra 1 do AGENTS.md. 500 e folga larga pra um campo
    // que so existe em cliente com calendario proprio; se um dia encostar no teto,
    // o aviso abaixo aparece antes de virar cliente esquecido em silencio.
    const TETO_CUSTOMIZADOS = 500;
    const snap = await firebaseDb.collection('clientes')
        .where('tem_config_customizada', '==', true)
        .limit(TETO_CUSTOMIZADOS)
        .get();
    if (snap.empty) return;
    if (snap.size === TETO_CUSTOMIZADOS) {
        console.warn('⚠️ verificarClientesCustomizados bateu o teto de ' + TETO_CUSTOMIZADOS + ' — ha cliente customizado fora da verificacao');
    }

    const anoHoje = agoraBR.getUTCFullYear();
    const mesHoje = agoraBR.getUTCMonth() + 1;
    const diaHoje = agoraBR.getUTCDate();
    const hojeUTC = Date.UTC(anoHoje, mesHoje - 1, diaHoje);

    // Tres passos, em vez de um await por cliente dentro do laco: primeiro a parte
    // que e so conta (nao toca no banco), depois as leituras de todos os candidatos
    // em paralelo, e so entao o envio — que segue em serie de proposito, porque
    // disparar mensagem em paralelo e padrao de robo.
    const candidatos = [];
    for (const doc of snap.docs) {
        const cliente = { id: doc.id, ...doc.data() };
        if (foraDoCiclo(cliente) || cliente.status === 'promessa') continue;
        if (opcoes.pularCarneEfi && cliente.carne_origem === 'efi') continue;

        const config = cliente.config_cobranca;
        if (!config || !Array.isArray(config.offsets) || config.offsets.length === 0) continue;

        const diaVenc = config.dia_vencimento_customizado || parseInt(cliente.dia_vencimento) || 10;
        const ultimoDiaMes = new Date(anoHoje, mesHoje, 0).getDate();
        const diaVencReal = Math.min(diaVenc, ultimoDiaMes);
        const dataVencimentoUTC = Date.UTC(anoHoje, mesHoje - 1, diaVencReal);
        const diffDias = Math.round((hojeUTC - dataVencimentoUTC) / 86400000);

        if (!config.offsets.includes(diffDias)) continue;

        const offsetsPositivos = config.offsets.filter(o => o >= 0).sort((a, b) => a - b);
        const isUltimo = offsetsPositivos.length > 0 && diffDias === offsetsPositivos[offsetsPositivos.length - 1];
        const tipoLabel = diffDias < 0 ? 'lembrete' : (isUltimo ? 'limite' : 'atraso');
        const dataAvisoStr = `${anoHoje}-${String(mesHoje).padStart(2, '0')}-${String(diaVencReal).padStart(2, '0')}`;

        candidatos.push({ cliente, diaVenc, diffDias, tipoLabel, dataAvisoStr });
    }

    if (candidatos.length === 0) return;

    const [jaAvisados, historicos] = await Promise.all([
        Promise.all(candidatos.map(c =>
            firebaseDb.collection('log_avisos_pendentes')
                .where('data_vencimento', '==', String(c.diaVenc))
                .where('tipo', '==', `custom_offset_${c.diffDias}`)
                .where('data_envio', '==', c.dataAvisoStr)
                .limit(1).get().catch(e => { console.error('erro-ja-avisado', e.message); return null; })
        )),
        Promise.all(candidatos.map(c =>
            firebaseDb.collection('clientes').doc(c.cliente.id)
                .collection('historico_pagamentos').doc(getCicloParaCliente(c.cliente, agoraBR).docId)
                .get().catch(() => null)
        )),
    ]);

    for (let i = 0; i < candidatos.length; i++) {
        const { cliente, diaVenc, diffDias, tipoLabel, dataAvisoStr } = candidatos[i];

        // null aqui e leitura que FALHOU, nao "nunca foi avisado". Seguir em
        // frente mandaria o aviso de novo pro mesmo cliente no mesmo ciclo, que
        // e justo o que essa consulta existe pra impedir. Na duvida, nao manda:
        // um aviso atrasado ate a proxima passada custa menos que um repetido.
        const jaAvisadoSnap = jaAvisados[i];
        if (!jaAvisadoSnap) {
            console.warn(`⚠️ Nao deu pra checar se ${cliente.nome} ja foi avisado — pulando pra nao repetir`);
            continue;
        }
        if (!jaAvisadoSnap.empty) continue;

        const historicoDoc = historicos[i];
        const registro = historicoDoc?.exists ? historicoDoc.data() : null;
        if (!deveSerCobrado(cliente, registro)) continue;

        console.log(`📋 Avisando admins (config customizada): ${cliente.nome} — dia ${diaVenc}, offset ${diffDias}`);
        await enviarAvisoPendentes(client, ADMINISTRADORES, diaVenc, tipoLabel, [cliente]);

        await firebaseDb.collection('log_avisos_pendentes').add({
            data_vencimento: String(diaVenc),
            tipo: `custom_offset_${diffDias}`,
            data_envio: dataAvisoStr,
            total: 1,
            enviado_em: new Date().toISOString(),
        }).catch(e => console.error('⚠️ Erro ao gravar log_avisos_pendentes (custom):', e.message));
    }
}

// =====================================================
// VERIFICAÇÃO DE PENDENTES
// Roda a cada 2 horas — identifica quem está pendente e só
// AVISA os admins (nome, quantidade, tipo). Não cobra sozinho.
// =====================================================
async function verificarCobrancasAutomaticas(client, firebaseDb, ADMINISTRADORES, situacaoRede, previsaoRetorno, redeNormal, opcoes = {}) {
    const agora   = new Date();
    const agoraBR = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    const diaSemana  = agoraBR.getUTCDay(); // 0=dom, 6=sab
    const diaHoje    = agoraBR.getUTCDate();
    const mesHoje    = agoraBR.getUTCMonth() + 1;
    const anoHoje    = agoraBR.getUTCFullYear();
    const hojeStr    = `${anoHoje}-${String(mesHoje).padStart(2,'0')}-${String(diaHoje).padStart(2,'0')}`;

    // Último dia real do mês atual
    const ultimoDiaMesHoje = new Date(anoHoje, mesHoje, 0).getDate();

    if (diaSemana === 0) {
        console.log('📅 Aviso de pendentes: domingo — sem aviso');
        return;
    }
    if (!redeNormal()) {
        console.log(`📡 Aviso de pendentes: rede ${situacaoRede} — bloqueado`);
        return;
    }

    // Clientes com config_cobranca customizada — bloco independente,
    // roda sempre que chegou até aqui, sem afetar o calendario fixo abaixo
    await verificarClientesCustomizados(client, firebaseDb, ADMINISTRADORES, agoraBR, opcoes).catch(e =>
        console.error('⚠️ Erro em verificarClientesCustomizados:', e.message)
    );

    // =====================================================
    // CALENDÁRIO DE AVISOS
    //   Data 10: lembrete=9, atraso=11, atraso_final=13, limite=15, reconquista=17, reconquista_final=19
    //   Data 20: lembrete=19, atraso=21, atraso_final=23, limite=25, reconquista=27, reconquista_final=último dia
    //   Data 30: lembrete=último-1, atraso=1, atraso_final=3, limite=4, reconquista=5, reconquista_final=7
    // Os dias 1/3/4/5/7 do disparo dia-30 caem no mês seguinte ao
    // vencimento, mas o filtro abaixo compara contra o mês ATUAL de
    // verdade — por isso usam mesHoje/anoHoje como todo o resto,
    // não o mês seguinte (usar o mês seguinte aqui nunca bate com
    // "hoje" e o aviso nunca dispara pra esses tipos).
    // =====================================================
    const calendarioAvisos = [
        { dataVenc: 10, tipo: 'lembrete',          diaDisparo:  9, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 10, tipo: 'atraso',             diaDisparo: 11, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 10, tipo: 'atraso_final',       diaDisparo: 13, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 10, tipo: 'limite',             diaDisparo: 15, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 10, tipo: 'reconquista',        diaDisparo: 17, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 10, tipo: 'reconquista_final',  diaDisparo: 19, mesDisparo: mesHoje, anoDisparo: anoHoje },

        { dataVenc: 20, tipo: 'lembrete',          diaDisparo: 19, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 20, tipo: 'atraso',             diaDisparo: 21, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 20, tipo: 'atraso_final',       diaDisparo: 23, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 20, tipo: 'limite',             diaDisparo: 25, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 20, tipo: 'reconquista',        diaDisparo: 27, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 20, tipo: 'reconquista_final',  diaDisparo: Math.min(29, ultimoDiaMesHoje), mesDisparo: mesHoje, anoDisparo: anoHoje },

        { dataVenc: 30, tipo: 'lembrete',          diaDisparo: Math.min(29, ultimoDiaMesHoje - 1), mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 30, tipo: 'atraso',             diaDisparo:  1, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 30, tipo: 'atraso_final',       diaDisparo:  3, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 30, tipo: 'limite',             diaDisparo:  4, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 30, tipo: 'reconquista',        diaDisparo:  5, mesDisparo: mesHoje, anoDisparo: anoHoje },
        { dataVenc: 30, tipo: 'reconquista_final',  diaDisparo:  7, mesDisparo: mesHoje, anoDisparo: anoHoje },
    ];

    const avisosHoje = calendarioAvisos.filter(c =>
        c.diaDisparo === diaHoje &&
        c.mesDisparo === mesHoje &&
        c.anoDisparo === anoHoje
    );

    // Se segunda-feira, recupera avisos perdidos do domingo (bloqueado)
    if (diaSemana === 1) {
        for (const diasAtras of [1, 2]) {
            const d = new Date(agoraBR.getTime() - diasAtras * 86400000);
            const diaD = d.getUTCDate();
            const mesD = d.getUTCMonth() + 1;
            const anoD = d.getUTCFullYear();
            const perdidos = calendarioAvisos.filter(c =>
                c.diaDisparo === diaD && c.mesDisparo === mesD && c.anoDisparo === anoD
            );
            avisosHoje.push(...perdidos);
        }
    }

    if (avisosHoje.length === 0) {
        console.log('📭 Aviso de pendentes: nada pra avisar hoje');
        return;
    }

    for (const aviso of avisosHoje) {
        // dedupe usa a data ORIGINAL do aviso (nao "hoje"), pra recuperacao
        // de segunda-feira nao reenviar aviso de sabado (que ja nao é bloqueado)
        const dataAvisoStr = `${aviso.anoDisparo}-${String(aviso.mesDisparo).padStart(2,'0')}-${String(aviso.diaDisparo).padStart(2,'0')}`;
        const jaAvisadoSnap = await firebaseDb.collection('log_avisos_pendentes')
            .where('data_vencimento', '==', String(aviso.dataVenc))
            .where('tipo', '==', aviso.tipo)
            .where('data_envio', '==', dataAvisoStr)
            .limit(1)
            .get();

        if (!jaAvisadoSnap.empty) {
            console.log(`⏭️ Aviso dia ${aviso.dataVenc} (${aviso.tipo}) já feito em ${dataAvisoStr}`);
            continue;
        }

        const [snapNum, snapStr] = await Promise.all([
            firebaseDb.collection('clientes').where('dia_vencimento', '==', aviso.dataVenc).get(),
            firebaseDb.collection('clientes').where('dia_vencimento', '==', String(aviso.dataVenc)).get(),
        ]);
        const vistos = new Set();
        const clientesDocs = [...snapNum.docs, ...snapStr.docs].filter(d => {
            if (vistos.has(d.id)) return false;
            vistos.add(d.id); return true;
        });

        if (clientesDocs.length === 0) continue;

        const cicloRef = getCicloCobranca(aviso.dataVenc, aviso.tipo, agoraBR);

        const [carneSnaps, historicoDocs] = await Promise.all([
            Promise.all(clientesDocs.map(doc =>
                firebaseDb.collection('carne_solicitacoes')
                    .where('cliente_id', '==', doc.id)
                    .where('status', 'in', ['solicitado', 'impresso'])
                    .limit(1).get().catch(() => null)
            )),
            Promise.all(clientesDocs.map(doc =>
                firebaseDb.collection('clientes').doc(doc.id)
                    .collection('historico_pagamentos').doc(cicloRef.docId)
                    .get().catch(() => null)
            ))
        ]);

        const pendentes = [];
        for (let i = 0; i < clientesDocs.length; i++) {
            const doc = clientesDocs[i];
            const cliente = { id: doc.id, ...doc.data() };

            if (foraDoCiclo(cliente)) continue;
            if (opcoes.pularCarneEfi && cliente.carne_origem === 'efi') {
                console.log(`⏭️ ${cliente.nome} — carne Efi e conciliacao nao confirmou: fora desta rodada`);
                continue;
            }

            const carneSnap = carneSnaps[i];
            if (carneSnap && !carneSnap.empty) continue;

            const historicoDoc = historicoDocs[i];
            const registro = historicoDoc?.exists ? historicoDoc.data() : null;

            if (!deveSerCobrado(cliente, registro)) continue;

            pendentes.push(cliente);
        }

        if (pendentes.length === 0) {
            console.log(`📭 Dia ${aviso.dataVenc} (${aviso.tipo}) — ninguém pendente`);
            continue;
        }

        console.log(`📋 Avisando admins: dia ${aviso.dataVenc} (${aviso.tipo}) — ${pendentes.length} pendente(s)`);
        await enviarAvisoPendentes(client, ADMINISTRADORES, aviso.dataVenc, aviso.tipo, pendentes);

        await firebaseDb.collection('log_avisos_pendentes').add({
            data_vencimento: String(aviso.dataVenc),
            tipo: aviso.tipo,
            data_envio: dataAvisoStr,
            total: pendentes.length,
            enviado_em: new Date().toISOString(),
        }).catch(e => console.error('⚠️ Erro ao gravar log_avisos_pendentes:', e.message));
    }
}

module.exports = { verificarCobrancasAutomaticas };
