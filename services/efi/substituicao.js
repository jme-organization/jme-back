// services/efi/substituicao.js
// =====================================================
// Troca de plano/preco/vencimento e cancelamento de parcelas futuras
// (plano .specs/planos/carne-efi.md, fluxos 6 e 7). DINHEIRO: na duvida, nao cancela.
//
// Troca: GERA o carne novo PRIMEIRO (mesma reserva/idempotencia do gerarCarne) e so
// depois cancela, na Efi, as parcelas do antigo a partir da competencia em que o novo
// comeca. Gerar falhou ou ficou incerto -> o antigo fica intacto.
// - Antes de tudo o carne antigo e relido da Efi (parcela paga ha minutos conta como paga).
// - Parcela vencida e nao paga FICA no antigo (e divida).
// - Cancelamento que falha -> alerta 'cancelamento_pendente' (o cliente tem 2 boletos
//   no mes) e segue com as demais.
// - dia_vencimento do cliente so muda depois do sucesso.
// - Mesma chave de novo: nao gera nem cancela de novo; so termina o que faltou.
// - simular NUNCA chama a Efi: usa o que esta guardado ("dados de <data>").
// Deps injetadas: { db, efi, fluxo (criarFluxo), agora }.
// =====================================================
'use strict';

const crypto = require('crypto');
const { ErroFluxo, MOTIVOS_TROCA, dataNaCompetencia, somarMeses, hojeBRT } = require('./carneFluxo');
const { cicloAoTrocarDia } = require('../cadastro/cicloCobranca');

const PAGO = new Set(['paid', 'settled']);
// Parcela ainda "no ar" e cancelavel. Status desconhecido (identified, contested...) NAO se cancela.
const ABERTA = new Set(['new', 'waiting', 'unpaid', 'link']);

const aberta = (p) => !p.aplicada_em && !PAGO.has(p.status) && (p.status === null || p.status === undefined || ABERTA.has(p.status));
const paga = (p) => Boolean(p.aplicada_em) || PAGO.has(p.status);
const pad = (n) => String(n).padStart(2, '0');
const compDe = (p) => p.competencia || (p.vencimento ? String(p.vencimento).slice(0, 7) : null);
const resumo = (p) => ({ parcela: p.parcela, competencia: compDe(p), vencimento: p.vencimento || null, valor_centavos: p.valor_centavos ?? null, status: p.status ?? null });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Erro em que a Efi pode ter criado o carne novo (a reserva fica 'incerta').
function resultadoIncerto(e) {
    const codigo = (e && e.corpo && e.corpo.codigo) || (e && e.codigo);
    return codigo === 'incerto' || codigo === 'gravacao_falhou';
}
// O que da troca precisa ser guardado pra termina-la depois do conferir.
function corpoTroca(b) {
    const out = { motivo: b.motivo, parcelas: b.parcelas };
    for (const k of ['plano_id', 'valor_centavos', 'dia_vencimento', 'cliente_id']) if (b[k] !== undefined) out[k] = b[k];
    return out;
}

function criarSubstituicao({ db, efi, fluxo, agora = () => Date.now() }) {
    const hoje = () => hojeBRT(agora);
    const ts = () => new Date(agora()).toISOString();

    async function carregarCarne(id) {
        const snap = await db.collection('efi_carnes').doc(String(id)).get();
        if (!snap.exists) throw new ErroFluxo(404, { erro: 'Carne nao encontrado' });
        return { id: String(id), ...snap.data() };
    }

    function erroEfi(e, msg) {
        const codigo = (e && e.codigo) || 'efi_falhou';
        if (codigo === 'efi_desligada' || codigo === 'efi_sem_configuracao') return new ErroFluxo(503, { codigo, erro: 'Efi desligada ou sem configuracao.' });
        return new ErroFluxo(502, { codigo, erro: msg });
    }

    /** Mescla o que a Efi diz agora (status/vencimento) sobre as parcelas guardadas. Em memoria. */
    async function parcelasAtuais(doc) {
        const locais = [...(doc.parcelas || [])].sort((a, b) => (a.parcela || 0) - (b.parcela || 0));
        if (!doc.carnet_id) throw new ErroFluxo(409, { codigo: 'sem_carnet_id', erro: 'Carne sem carnet_id: nao da pra conferir na Efi.' });
        let remoto;
        try { remoto = await efi.consultarCarne(doc.carnet_id); } catch (e) {
            throw erroEfi(e, 'Nao foi possivel conferir o carne na Efi agora; nada foi alterado. Tente de novo.');
        }
        const porNumero = new Map((remoto.parcelas || []).map((r) => [r.parcela, r]));
        return locais.map((p) => {
            const r = porNumero.get(p.parcela);
            if (!r) return { ...p };
            // Cancelada por nos e ainda nao refletida la: nao "ressuscita".
            if (String(p.status || '').startsWith('cancelado')) return { ...p };
            return { ...p, status: r.status ?? p.status, vencimento: r.vencimento || p.vencimento, charge_id: p.charge_id ?? r.chargeId ?? null };
        });
    }

    async function alertarCancelamento(doc, p, extra) {
        await db.collection('alertas_efi').add({
            tipo: 'cancelamento_pendente', cliente_id: doc.cliente_id, carne_id: doc.id, carnet_id: doc.carnet_id ?? null,
            parcela: p.parcela, competencia: compDe(p), criado_em: ts(), resolvido: false, ...extra,
        }).catch(() => {});
    }

    /**
     * Marca UMA parcela relendo o carne na transacao: so a parcela alvo muda; o resto
     * (ex.: a conciliacao marcando outra parcela como aplicada nesse meio tempo) fica.
     * Devolve as parcelas como ficaram.
     */
    async function marcarParcela(id, numero, marca) {
        const ref = db.collection('efi_carnes').doc(id);
        return db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) return null;
            const parcelas = (snap.data().parcelas || []).map((x) => (x.parcela === numero ? { ...x, status: marca } : x));
            tx.update(ref, { parcelas });
            return parcelas;
        });
    }

    /** Cancela na Efi cada parcela de `alvo`, gravando a marca depois de CADA sucesso. */
    async function cancelarNaEfi(doc, alvo, marca, motivoAlerta) {
        const cancelados = [];
        const falhas = [];
        let parcelas = [...(doc.parcelas || [])];
        for (const p of alvo) {
            try {
                await efi.cancelarParcela(doc.carnet_id, p.parcela);
            } catch (e) {
                const codigo = (e && e.codigo) || 'efi_falhou';
                falhas.push({ parcela: p.parcela, competencia: compDe(p), codigo, erro: String((e && e.message) || e).slice(0, 200) });
                await alertarCancelamento(doc, p, { codigo, mensagem: `${motivoAlerta} Parcela ${p.parcela} (${compDe(p)}) NAO foi cancelada na Efi: cancele manualmente no painel da Efi.` });
                continue;
            }
            cancelados.push(resumo(p));
            // Nunca grava o array inteiro a partir de uma copia velha.
            const relidas = await marcarParcela(doc.id, p.parcela, marca).catch((e) => {
                console.error(`⚠️ efi: parcela ${p.parcela} cancelada na Efi mas nao marcada aqui:`, e.message);
                return null;
            });
            parcelas = relidas || parcelas.map((x) => (x.parcela === p.parcela ? { ...x, status: marca } : x));
        }
        return { cancelados, falhas, parcelas };
    }


    // ---------- trava por carne (evita 2 abas = 2 carnes novos) ----------
    const TRAVA_MS = 10 * 60 * 1000;
    async function travar(id, chave, corpo = null) {
        const ref = db.collection('efi_carnes').doc(id);
        await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) throw new ErroFluxo(404, { erro: 'Carne nao encontrado' });
            const d = snap.data();
            if (d.status !== 'ativo') throw new ErroFluxo(409, { codigo: 'carne_nao_ativo', erro: `Carne esta '${d.status}': so 'ativo' pode ser alterado.` });
            if (d.substituicao_incerta) {
                throw new ErroFluxo(409, {
                    codigo: 'substituicao_incerta',
                    erro: 'A ultima troca deste carne ficou com resultado incerto na Efi: use conferir dessa chave antes de qualquer nova troca/cancelamento.',
                    chave: d.substituicao_incerta.chave,
                });
            }
            const t = d.substituicao_em_andamento;
            const emAndamento = () => new ErroFluxo(409, { codigo: 'substituicao_em_andamento', erro: 'Ja existe uma troca/cancelamento em andamento neste carne. Aguarde e confira antes de repetir.' });
            if (t && t.chave !== chave) {
                // Trava de TROCA (tem corpo e chave): enquanto a reserva do carne novo
                // estiver 'reservada' ou 'incerta' a Efi pode ter criado o novo. Nao
                // expira com o tempo (#55): so o conferir daquela chave libera.
                if (t.corpo && typeof t.chave === 'string' && t.chave && !t.chave.includes('/')) {
                    const rSnap = await tx.get(db.collection('efi_reservas').doc(t.chave));
                    const st = rSnap.exists ? rSnap.data().status : null;
                    if (st === 'reservada' || st === 'incerta') {
                        throw new ErroFluxo(409, {
                            codigo: 'substituicao_em_andamento',
                            erro: 'A troca anterior deste carne ainda esta em conferencia na Efi: use conferir dessa chave antes de qualquer nova troca/cancelamento.',
                            chave: t.chave,
                        });
                    }
                }
                if (agora() - Date.parse(t.desde) < TRAVA_MS) throw emAndamento();
            }
            tx.update(ref, { substituicao_em_andamento: { chave, desde: ts(), ...(corpo ? { corpo } : {}) } });
        });
    }
    /** Tira a trava so se ela ainda e DESTA chave (#55): nunca apaga a trava de outro pedido. */
    async function destravar(id, chave) {
        const ref = db.collection('efi_carnes').doc(id);
        try {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                if (!snap.exists) return;
                const t = snap.data().substituicao_em_andamento;
                if (!t || t.chave !== chave) return;
                tx.update(ref, { substituicao_em_andamento: null });
            });
        } catch (e) {
            console.error(`⚠️ efi: trava do carne ${id} nao retirada:`, e.message);
        }
    }

    // ---------- troca ----------
    function validarTroca(b, doc) {
        const motivo = b.motivo;
        if (!MOTIVOS_TROCA.includes(motivo)) throw new ErroFluxo(400, { erro: `motivo deve ser ${MOTIVOS_TROCA.join('|')}` });
        if (b.cliente_id !== undefined && b.cliente_id !== doc.cliente_id) throw new ErroFluxo(403, { erro: 'Carne nao pertence a este cliente' });
        if (motivo === 'troca_plano' && !b.plano_id) throw new ErroFluxo(400, { erro: 'troca_plano exige plano_id' });
        if (motivo === 'troca_preco' && b.valor_centavos === undefined) throw new ErroFluxo(400, { erro: 'troca_preco exige valor_centavos' });
        if (motivo === 'troca_vencimento' && b.dia_vencimento === undefined) throw new ErroFluxo(400, { erro: 'troca_vencimento exige dia_vencimento' });
        if (b.dia_vencimento !== undefined && (!Number.isInteger(b.dia_vencimento) || b.dia_vencimento < 1 || b.dia_vencimento > 31)) {
            throw new ErroFluxo(400, { erro: 'dia_vencimento deve ser inteiro de 1 a 31' });
        }
        if (!Number.isInteger(b.parcelas) || b.parcelas < 2 || b.parcelas > 12) throw new ErroFluxo(400, { erro: 'parcelas deve ser inteiro de 2 a 12' });
    }

    /** Onde o carne novo comeca e o que sai do antigo. Puro (sem I/O). */
    function planejar(doc, parcelas, cliente, b) {
        const h = hoje();
        const idx = parcelas.findIndex((p) => aberta(p) && String(p.vencimento || '') >= h);
        if (idx < 0) throw new ErroFluxo(422, { codigo: 'nada_a_substituir', erro: 'O carne nao tem parcela em aberto com vencimento de hoje em diante.' });
        const intercalada = parcelas.slice(idx + 1).find(paga);
        if (intercalada) {
            throw new ErroFluxo(422, {
                codigo: 'pagamento_intercalado',
                erro: `A parcela ${intercalada.parcela} (${compDe(intercalada)}) ja esta paga depois de uma parcela em aberto: o carne novo repetiria esse mes. Resolva manualmente.`,
            });
        }
        const base = parcelas[idx];
        const [a, m] = compDe(base).split('-').map(Number);
        const dia = b.dia_vencimento
            || parseInt(cliente.dia_vencimento, 10)
            || parseInt(String(base.vencimento).slice(8, 10), 10);
        let comp = { ano: a, mes: m };
        // A 1a data do novo precisa ser depois de hoje; se nao for, comeca no mes seguinte
        // e a parcela deste mes continua valendo no antigo.
        while (dataNaCompetencia(comp, dia) <= h) comp = somarMeses(comp, 1);
        const compStr = `${comp.ano}-${pad(comp.mes)}`;
        return {
            dia,
            competencia_inicio: compStr,
            primeiro_vencimento: dataNaCompetencia(comp, dia),
            cancelar: parcelas.filter((p) => aberta(p) && compDe(p) >= compStr),
            manter: parcelas.filter((p) => !(aberta(p) && compDe(p) >= compStr)),
        };
    }

    async function corpoGerar(doc, b, plano, chave) {
        const corpo = {
            cliente_id: doc.cliente_id, parcelas: b.parcelas, chave, motivo: b.motivo,
            primeiro_vencimento: plano.primeiro_vencimento,
            sem_carne_sgp_confirmado: true,    // o cliente ja e Efi: o aviso do SGP nao se aplica
            substitui: doc.id,                  // o carne antigo nao empurra o inicio do novo
        };
        if (b.plano_id) corpo.plano_id = b.plano_id;
        if (b.valor_centavos !== undefined) corpo.valor_centavos = b.valor_centavos;
        else if (b.motivo === 'troca_vencimento') corpo.valor_centavos = doc.valor_centavos;
        return corpo;
    }

    async function carregarCliente(id) {
        const snap = await db.collection('clientes').doc(id).get();
        if (!snap.exists) throw new ErroFluxo(404, { erro: 'Cliente nao encontrado' });
        return { id, ...snap.data() };
    }

    async function simularTroca(id, corpo) {
        const b = corpo || {};
        const doc = await carregarCarne(id);
        validarTroca(b, doc);
        if (doc.status !== 'ativo') throw new ErroFluxo(409, { codigo: 'carne_nao_ativo', erro: `Carne esta '${doc.status}': so 'ativo' pode ser substituido.` });
        const cliente = await carregarCliente(doc.cliente_id);
        const parcelas = [...(doc.parcelas || [])].sort((a, c) => (a.parcela || 0) - (c.parcela || 0));
        const plano = planejar(doc, parcelas, cliente, b);
        const gerar = await fluxo.simular(await corpoGerar(doc, b, plano, undefined));
        return {
            carne_id: doc.id,
            dados_de: doc.atualizado_em || doc.criado_em || null,
            aviso: 'Prévia com os dados guardados (sem consultar a Efi). Ao confirmar, o carne e relido na Efi e parcela paga nesse meio tempo e respeitada.',
            competencia_inicio: plano.competencia_inicio,
            cancelar: plano.cancelar.map(resumo),
            manter: plano.manter.map(resumo),
            gerar,
            dia_vencimento_novo: b.dia_vencimento ?? null,
            bloqueado: gerar.bloqueado,
        };
    }

    async function substituir(id, corpo, { criadoPor = 'painel' } = {}) {
        const b = corpo || {};
        const doc = await carregarCarne(id);
        validarTroca(b, doc);
        if (typeof b.chave !== 'string') throw new ErroFluxo(400, { erro: 'chave deve ser um uuid' });

        // Mesma chave de novo: o novo ja existe -> so termina o que faltou, sem gerar nem recancelar.
        const jaNovo = await db.collection('efi_carnes').doc(b.chave).get();
        let novo;
        let retomado = false;
        let plano;
        let antigo = doc;
        if (jaNovo.exists && jaNovo.data().substitui === doc.id) {
            retomado = true;
            novo = { id: b.chave, ...jaNovo.data() };
        } else {
            if (doc.status !== 'ativo') throw new ErroFluxo(409, { codigo: 'carne_nao_ativo', erro: `Carne esta '${doc.status}': so 'ativo' pode ser substituido.` });
            await travar(doc.id, b.chave, corpoTroca(b));
            try {
                const cliente = await carregarCliente(doc.cliente_id);
                // Relê a Efi ANTES de decidir: parcela paga ha minutos conta como paga.
                const parcelas = await parcelasAtuais(doc);
                plano = planejar(doc, parcelas, cliente, b);
                antigo = { ...doc, parcelas };
            } catch (e) {
                await destravar(doc.id, b.chave);
                throw e;
            }
            try {
                // Gera o NOVO primeiro. Falhou ou incerto -> erro sobe e o antigo nem foi tocado.
                novo = await fluxo.gerarCarne(await corpoGerar(doc, b, plano, b.chave), { criadoPor, substitui: doc.id, motivosPermitidos: MOTIVOS_TROCA });
            } catch (e) {
                if (resultadoIncerto(e)) {
                    // A Efi pode ter criado o novo: a trava FICA e marca a duvida. Nova
                    // troca/cancelamento = 409 ate o conferir desta chave decidir.
                    await db.collection('efi_carnes').doc(doc.id).update({
                        substituicao_incerta: { chave: b.chave, desde: ts(), corpo: corpoTroca(b) },
                    }).catch((ee) => {
                        // A trava (com o corpo) continua no antigo e segura nova troca
                        // enquanto a reserva estiver incerta; fica o registro da falha.
                        console.error(`⚠️ efi: troca incerta nao marcada no carne antigo ${doc.id} (chave ${b.chave}):`, ee && ee.message);
                    });
                } else {
                    await destravar(doc.id, b.chave);
                }
                throw e;
            }
        }

        // Daqui o novo existe. Marca o antigo ja (a conciliacao passa a tratar pagamento dele como dobro).
        const atual = await carregarCarne(doc.id);
        if (atual.status === 'ativo') {
            await db.collection('efi_carnes').doc(doc.id).update({ status: 'substituido', substituido_por: novo.id, substituido_em: ts(), substituicao_em_andamento: null, substituicao_incerta: null });
        }

        let alvo;
        let duplicadasNoNovo = null;
        if (retomado) {
            const inicio = (novo.parcelas[0] || {}).competencia;
            // Relê o antigo na Efi (#55): entre a troca incerta e o conferir o cliente
            // pode ter pago um mes do antigo que o novo tambem cobra.
            let parcelasAntigo;
            try {
                parcelasAntigo = await parcelasAtuais(atual);
            } catch (e) {
                console.error(`⚠️ efi: retomada da troca sem reler o carne ${atual.id} na Efi:`, e && e.message);
                parcelasAntigo = [...(atual.parcelas || [])];
                await db.collection('alertas_efi').add({
                    tipo: 'conferir_pagamentos_troca', cliente_id: doc.cliente_id, carne_id: atual.id, carne_novo_id: novo.id,
                    mensagem: 'Troca retomada sem conseguir reler o carne antigo na Efi: confira se algum mes foi pago no antigo e ficou aberto no novo.',
                    criado_em: ts(), resolvido: false,
                }).catch((ea) => console.error('⚠️ efi: alerta da retomada nao gravado:', ea.message));
            }
            alvo = parcelasAntigo.filter((p) => aberta(p) && compDe(p) >= inicio);
            const pagasNoAntigo = new Set(parcelasAntigo.filter((p) => paga(p) && compDe(p) >= inicio).map(compDe));
            const duplicadas = (novo.parcelas || []).filter((p) => aberta(p) && pagasNoAntigo.has(compDe(p)));
            if (duplicadas.length) {
                duplicadasNoNovo = await cancelarNaEfi(novo, duplicadas, 'cancelado_pago_no_antigo',
                    'O mes ja foi pago no carne antigo e continua aberto no carne novo (cliente pode pagar 2 vezes).');
            }
        } else {
            // So o que a Efi acabou de confirmar em aberto e o gravado ainda nao marcou.
            alvo = plano.cancelar.filter((p) => {
                const local = (atual.parcelas || []).find((x) => x.parcela === p.parcela);
                return !local || !String(local.status || '').startsWith('cancelado');
            });
        }
        const motivoAlerta = 'O cliente ficou com 2 boletos para este mes (o do carne antigo e o do novo).';
        const r = await cancelarNaEfi(atual, alvo, 'cancelado_substituicao', motivoAlerta);

        let diaAtualizado = false;
        let ciclo = null;
        if (b.dia_vencimento !== undefined) {
            // Revisao 2 do PR #79, item 6: o dia novo pode mudar o ciclo atual; o status
            // passa a ser o do historico do ciclo novo, junto com o dia (mesma regra da
            // edicao do contrato, services/cadastro/cicloCobranca.js). Aqui nao ha a quem
            // perguntar: a substituicao ja aconteceu na Efi.
            const refCli = db.collection('clientes').doc(doc.cliente_id);
            ciclo = await db.runTransaction(async (tx) => {
                const c = await tx.get(refCli);
                const dados = c.exists ? c.data() || {} : {};
                const cc = await cicloAoTrocarDia((x) => tx.get(x), refCli, dados, b.dia_vencimento, agora());
                tx.update(refCli, { dia_vencimento: b.dia_vencimento, ...(cc.acao !== 'nada' ? { status: cc.novo } : {}) });
                return cc;
            });
            diaAtualizado = true;
        }
        const pendenciasCadastro = await fecharPendentesDoCadastro(doc.cliente_id, b);
        await db.collection('log_bot').add({
            numero: 'sistema', direcao: 'decisao', tipo: 'carne_efi_substituido',
            conteudo: JSON.stringify({ antigo: doc.id, novo: novo.id, motivo: b.motivo, cancelados: r.cancelados.length, falhas: r.falhas.length }).slice(0, 500),
            criado_em: ts(),
        }).catch(() => {});

        return {
            retomado,
            novo,
            substituido: { id: doc.id, status: 'substituido', substituido_por: novo.id, cancelados: r.cancelados, falhas: r.falhas, mantidas: antigo.parcelas.filter((p) => !r.cancelados.some((c) => c.parcela === p.parcela)).map(resumo) },
            dia_vencimento_atualizado: diaAtualizado,
            ...(ciclo && ciclo.de !== ciclo.para ? { ciclo } : {}),
            ...(pendenciasCadastro.length ? { cadastro_pendencias_fechadas: pendenciasCadastro } : {}),
            ...(duplicadasNoNovo ? { novo_pagas_no_antigo: { cancelados: duplicadasNoNovo.cancelados, falhas: duplicadasNoNovo.falhas } } : {}),
        };
    }

    /**
     * Revisao do PR #79, item 7 (e revisao 2, item 7): a edicao do contrato (fatia A3)
     * deixa dia/plano/valor PENDENTES quando ha carne ativo. Substituicao que deu certo
     * fecha a marca que ELA cumpriu: numa transacao por contrato, relendo o contrato e
     * o registro de cobranca, e so se a marca ainda e a mesma (mesmo dia / mesmo
     * plano) e o registro ainda segue este contrato. Plano/valor vao para a lista
     * junto. Nunca derruba a substituicao (ja feita na Efi).
     */
    async function fecharPendentesDoCadastro(cobId, b) {
        const fechadas = [];
        try {
            const snap = await db.collection('cad_contratos').where('cobranca_cliente_id', '==', String(cobId)).limit(10).get();
            for (const d of snap.docs) {
                const refK = db.collection('cad_contratos').doc(d.id);
                const refCob = db.collection('clientes').doc(String(cobId));
                const r = await db.runTransaction(async (tx) => {
                    const ks = await tx.get(refK);
                    const cs = await tx.get(refCob);
                    const k = ks.exists ? ks.data() || {} : {};
                    if (String(k.cobranca_cliente_id ?? '') !== String(cobId)) return null;
                    const dono = cs.exists ? cs.data()?.contrato_id : null;
                    if (dono && String(dono) !== String(d.id)) return null;
                    const mud = {};
                    const vp = k.vencimento_pendente_carne;
                    if (vp && b.dia_vencimento !== undefined && Number(vp.dia) === Number(b.dia_vencimento)) mud.vencimento_pendente_carne = null;
                    const pp = k.plano_pendente_carne;
                    let lista = null;
                    if (pp && b.plano_id && String(pp.plano_id) === String(b.plano_id) && cs.exists) {
                        mud.plano_pendente_carne = null;
                        lista = { plano: pp.plano ?? null, plano_id: pp.plano_id, valor_centavos: pp.valor_centavos ?? null, atualizado_em: ts() };
                    }
                    // Fatia A4: valor do contrato (diferenciado/ajuste/reajuste) esperando a troca de preco.
                    const vv = k.valor_pendente_carne;
                    if (vv && Number.isInteger(b.valor_centavos) && Number(vv.valor_centavos) === b.valor_centavos && cs.exists) {
                        mud.valor_pendente_carne = null;
                        lista = { ...(lista || {}), valor_centavos: vv.valor_centavos, atualizado_em: ts() };
                    }
                    if (!Object.keys(mud).length) return null;
                    tx.update(refK, { ...mud, versao: (Number(k.versao) || 0) + 1, atualizado_em: ts() });
                    if (lista) tx.update(refCob, lista);
                    return { contrato_id: d.id, campos: Object.keys(mud) };
                });
                if (r) fechadas.push(r);
            }
        } catch (e) {
            console.error('⚠️ efi: marca pendente do cadastro nao fechada:', e.message);
        }
        return fechadas;
    }

    // ---------- conferir reserva (inclusive a de uma troca incerta) ----------
    /**
     * Confere a reserva na Efi (fluxo.conferir). Se a chave e de uma troca que ficou
     * incerta: achou na Efi -> termina a troca (marca o antigo e cancela as futuras dele);
     * nao achou -> tira a trava do antigo (ele segue valendo, intacto).
     */
    async function conferir(chave, { criadoPor = 'painel' } = {}) {
        // Chave fora do formato: o fluxo.conferir recusa (400) antes de qualquer leitura.
        if (typeof chave !== 'string' || !UUID.test(chave)) return fluxo.conferir(chave, { criadoPor });
        const resSnap = await db.collection('efi_reservas').doc(chave).get();
        const reserva = resSnap && resSnap.exists ? resSnap.data() : null;
        const antigoId = reserva && reserva.dados && reserva.dados.substitui;
        // Troca desta chave pendurada no antigo: marcada incerta, ou so a trava (o processo
        // caiu no meio e a reserva ficou 'reservada').
        let antigo = null;
        let pendente = null;
        if (antigoId) {
            const s = await db.collection('efi_carnes').doc(String(antigoId)).get();
            const d = s.exists ? s.data() : {};
            pendente = [d.substituicao_incerta, d.substituicao_em_andamento].find((x) => x && x.chave === chave && x.corpo) || null;
            if (pendente && d.status === 'ativo') antigo = { id: String(antigoId), ...d };
        }

        // Reserva ja resolvida antes (conferir anterior caiu no meio da troca): so termina.
        let r;
        if (antigo && reserva.status === 'criada') r = { encontrado: true, ja_conferida: true };
        else if (antigo && reserva.status === 'falhou') r = { encontrado: false, ja_conferida: true };
        else r = await fluxo.conferir(chave, { criadoPor });
        if (!antigo) return r;

        if (r.encontrado) {
            const corpoT = { ...pendente.corpo, chave };
            const troca = await substituir(antigo.id, corpoT, { criadoPor });
            return { ...r, troca };
        }
        await db.collection('efi_carnes').doc(antigo.id).update({ substituicao_em_andamento: null, substituicao_incerta: null });
        return { ...r, troca: { carne_id: antigo.id, destravado: true, mensagem: 'O carne novo nao existe na Efi: o antigo segue valendo, intacto.' } };
    }

    // ---------- cancelar parcelas do cliente ----------
    async function carnesAtivos(clienteId) {
        if (!clienteId) throw new ErroFluxo(400, { erro: 'cliente_id obrigatorio' });
        const snap = await db.collection('efi_carnes').where('cliente_id', '==', clienteId).where('status', '==', 'ativo').limit(20).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    }

    const futura = (p, h) => aberta(p) && String(p.vencimento || '') >= h;

    /**
     * Fatia A4, revisao 2 do PR #81, item 1: `competencias` (AAAA-MM) restringe o
     * cancelamento as parcelas EM ABERTO desses meses (isencao do contrato), com
     * motivo 'isencao'. Sem o filtro: as futuras (cliente cancelado), como antes.
     */
    function lerFiltro(corpo) {
        const b = corpo && typeof corpo === 'object' ? corpo : {};
        if (b.motivo !== undefined && b.motivo !== 'isencao') throw new ErroFluxo(400, { erro: "motivo: 'isencao' (ou ausente)" });
        if (b.competencias === undefined) {
            if (b.motivo === 'isencao') throw new ErroFluxo(400, { erro: 'motivo isencao exige competencias' });
            return null;
        }
        if (!Array.isArray(b.competencias) || !b.competencias.length || b.competencias.length > 24
            || b.competencias.some((c) => typeof c !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(c))) {
            throw new ErroFluxo(400, { erro: 'competencias: lista de 1 a 24 meses AAAA-MM' });
        }
        return new Set(b.competencias);
    }
    const doFiltro = (filtro, h) => (p) => (filtro ? aberta(p) && filtro.has(compDe(p)) : futura(p, h));

    async function simularCancelamento(clienteId, corpo = {}) {
        const filtro = lerFiltro(corpo);
        const h = hoje();
        const alvo = doFiltro(filtro, h);
        const carnes = await carnesAtivos(clienteId);
        return {
            cliente_id: clienteId,
            ...(filtro ? { motivo: 'isencao', competencias: [...filtro] } : {}),
            aviso: filtro
                ? 'Prévia com os dados guardados (sem consultar a Efi). So as parcelas em aberto dos meses isentos. Isto nao cancela o cliente no painel.'
                : 'Prévia com os dados guardados (sem consultar a Efi). Parcela vencida e nao paga fica: e divida. Isto nao cancela o cliente no painel.',
            carnes: carnes.map((c) => {
                const ps = [...(c.parcelas || [])].sort((a, b) => (a.parcela || 0) - (b.parcela || 0));
                return {
                    carne_id: c.id, dados_de: c.atualizado_em || c.criado_em || null,
                    cancelar: ps.filter(alvo).map(resumo),
                    manter_vencidas: ps.filter((p) => aberta(p) && !futura(p, h) && !alvo(p)).map(resumo),
                };
            }),
            total_a_cancelar: carnes.reduce((n, c) => n + (c.parcelas || []).filter(alvo).length, 0),
        };
    }

    async function cancelarParcelas(clienteId, corpo) {
        if (!corpo || corpo.confirmar !== true) throw new ErroFluxo(400, { erro: 'confirmar: true obrigatorio (use /simular para a previa)' });
        const filtro = lerFiltro(corpo);
        const h = hoje();
        const carnes = await carnesAtivos(clienteId);
        const resultado = [];
        // Uma chave por pedido (#55): dois cancelamentos ao mesmo tempo nao passam
        // pela mesma trava, e um nao tira a trava do outro.
        const chaveTrava = `cancelar-parcelas:${crypto.randomUUID()}`;
        for (const c of carnes) {
            try { await travar(c.id, chaveTrava); } catch (e) {
                resultado.push({ carne_id: c.id, cancelados: [], falhas: [], erro: e instanceof ErroFluxo ? e.corpo : { erro: String(e.message || e) } });
                continue;
            }
            let parcelas;
            try { parcelas = await parcelasAtuais(c); } catch (e) {
                await destravar(c.id, chaveTrava);
                // Sem poder conferir, nao cancela nada deste carne.
                resultado.push({ carne_id: c.id, cancelados: [], falhas: [], erro: e instanceof ErroFluxo ? e.corpo : { erro: String(e.message || e) } });
                continue;
            }
            const alvo = parcelas.filter(doFiltro(filtro, h));
            const atual = { ...c, parcelas: c.parcelas };
            const r = filtro
                ? await cancelarNaEfi(atual, alvo, 'cancelado_isencao', 'O mes esta isento no contrato mas este boleto continua valendo na Efi.')
                : await cancelarNaEfi(atual, alvo, 'cancelado_cliente', 'O cliente foi cancelado mas este boleto continua valendo na Efi.');
            // Nada em aberto (nem divida vencida) -> carne cancelado.
            // Divida vencida, parcela que falhou ao cancelar ou paga ainda nao baixada: carne segue ativo.
            const statusFinal = r.parcelas.some(aberta) ? 'ativo' : 'cancelado';
            if (statusFinal === 'cancelado') await db.collection('efi_carnes').doc(c.id).update({ status: 'cancelado', cancelado_em: ts() });
            await destravar(c.id, chaveTrava);
            resultado.push({ carne_id: c.id, status: statusFinal, cancelados: r.cancelados, falhas: r.falhas, mantidas_vencidas: parcelas.filter((p) => aberta(p) && !futura(p, h)).map(resumo) });
        }
        await db.collection('log_bot').add({
            numero: 'sistema', direcao: 'decisao', tipo: 'efi_parcelas_canceladas',
            conteudo: JSON.stringify({ cliente_id: clienteId, motivo: filtro ? 'isencao' : 'cancelamento', competencias: filtro ? [...filtro] : null, cancelados: resultado.reduce((n, r) => n + r.cancelados.length, 0) }).slice(0, 500),
            criado_em: ts(),
        }).catch(() => {});
        return { cliente_id: clienteId, ...(filtro ? { motivo: 'isencao', competencias: [...filtro] } : {}), carnes: resultado, cliente_cancelado_no_painel: false };
    }

    return { simularTroca, substituir, simularCancelamento, cancelarParcelas, conferir, fecharPendentesDoCadastro };
}

module.exports = { criarSubstituicao };
