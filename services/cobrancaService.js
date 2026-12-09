// services/cobrancaService.js
const { gerarMensagemCobranca } = require('./mensagemService');
const { enviarMensagemSegura, comTimeout }  = require('./whatsappService');
const { getCicloAtual, getCicloCobranca, foraDoCiclo } = require('./statusService');
const { TIPO_LABEL } = require('./tipoCobranca');
const { tituloParaCobranca } = require('./sgpSyncService');
const { tituloEfiParaCobranca } = require('./efi/boasVindasEfi');

/**
 * Dispara cobranças para uma lista de clientes já filtrada.
 * Aceita a lista de clientes diretamente (já filtrados pelo adminService).
 *
 * @param {Object}   client             - Cliente WhatsApp
 * @param {Object}   firebaseDb         - Instância do Firestore
 * @param {string}   data               - Dia de vencimento ('10', '20', '30')
 * @param {string}   tipo               - Tipo da cobrança ('lembrete', 'atraso', etc.)
 * @param {Array}    clientesFiltrados  - Clientes já verificados pelo adminService
 * @param {Array}    ADMINISTRADORES    - Lista de admins para receber relatório
 * @param {boolean}  forcar             - Pula o filtro de "já cobrado hoje" (reenvio forçado)
 */
async function dispararCobrancaReal(client, firebaseDb, data, tipo = null, clientesFiltrados = null, ADMINISTRADORES = [], forcar = false) {
    console.log(`📬 Iniciando disparo dia ${data}, tipo: ${tipo || 'auto'}`);
    console.log(`📬 clientesFiltrados recebido: ${clientesFiltrados ? clientesFiltrados.length : 'NENHUM'}`);

    try {
        const hoje     = new Date();
        const hojeStr  = new Date(hoje.getTime() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
        const agoraISO = hoje.toISOString();

        let clientes = clientesFiltrados;
        const dataNum = parseInt(data);
        const cicloRef = getCicloCobranca(dataNum, tipo);
        console.log(`📬 DEBUG cicloRef: dataNum=${dataNum} tipo=${tipo} cicloRef=${cicloRef.docId}`);

        if (!clientes) {
            // ─────────────────────────────────────────────────────────
            // MODO: BUSCANDO DO BANCO (disparo manual sem lista)
            // ─────────────────────────────────────────────────────────
            console.log(`📬 Modo: BUSCANDO DO BANCO (sem lista filtrada)`);

            const [snapNum, snapStr] = await Promise.all([
                firebaseDb.collection('clientes').where('dia_vencimento', '==', dataNum).get(),
                firebaseDb.collection('clientes').where('dia_vencimento', '==', String(dataNum)).get(),
            ]);

            const vistos = new Set();
            const docs = [...snapNum.docs, ...snapStr.docs].filter(d => {
                if (vistos.has(d.id)) return false;
                vistos.add(d.id); return true;
            });

            console.log(`📬 Encontrados ${docs.length} clientes com vencimento dia ${data}`);
            console.log(`📬 Ciclo de referência: ${cicloRef.docId}`);

            const [promessaSnaps, historicosDocs, carneSnaps] = await Promise.all([
                // Filtrava por `where('ativa','==',true)`, e NENHUM documento da
                // colecao tem esse campo — o filtro era codigo morto, e quem
                // realmente segurava a cobranca era so o `cliente.status ===
                // 'promessa'` logo abaixo. `status == 'pendente'` e o campo que
                // existe de verdade. Promessa antiga sem `cliente_id` continua
                // nao casando aqui, igual a hoje: nao ha regressao.
                Promise.all(docs.map(doc =>
                    firebaseDb.collection('promessas')
                        .where('cliente_id', '==', doc.id)
                        .where('status', '==', 'pendente')
                        .limit(1).get().catch(() => null)
                )),
                Promise.all(docs.map(doc =>
                    firebaseDb.collection('clientes').doc(doc.id)
                        .collection('historico_pagamentos').doc(cicloRef.docId)
                        .get().catch(() => null)
                )),
                Promise.all(docs.map(doc =>
                    firebaseDb.collection('carne_solicitacoes')
                        .where('cliente_id', '==', doc.id)
                        .where('status', 'in', ['solicitado', 'impresso'])
                        .limit(1).get().catch(() => null)
                ))
            ]);

            clientes = [];
            for (let i = 0; i < docs.length; i++) {
                const doc = docs[i];
                const cliente = { id: doc.id, ...doc.data() };

                if (foraDoCiclo(cliente)) {
                    console.log(`   ❌ ${cliente.nome} - ${cliente.status}`);
                    continue;
                }
                if (cliente.status === 'promessa') {
                    console.log(`   🤝 ${cliente.nome} - status promessa, NÃO cobrar`);
                    continue;
                }
                if (promessaSnaps[i] && !promessaSnaps[i].empty) {
                    console.log(`   🤝 ${cliente.nome} - tem promessa ativa, NÃO cobrar`);
                    continue;
                }
                const registro = historicosDocs[i]?.exists ? historicosDocs[i].data() : null;
                if (registro?.status === 'pago' || registro?.status === 'isento') {
                    console.log(`   ✅ ${cliente.nome} - já pagou ${cicloRef.docId}`);
                    continue;
                }
                if (carneSnaps[i] && !carneSnaps[i].empty) {
                    console.log(`   📋 ${cliente.nome} - tem carnê pendente`);
                    continue;
                }
                const tel = Array.isArray(cliente.telefones) ? cliente.telefones[0] : cliente.telefone;
                if (!tel) {
                    console.log(`   ⚠️ ${cliente.nome} - SEM TELEFONE`);
                    continue;
                }
                console.log(`   ⏳ ${cliente.nome} - PENDENTE (será cobrado)`);
                clientes.push({ ...cliente, telefone: tel });
            }

        } else {
            // ─────────────────────────────────────────────────────────
            // MODO: LISTA APROVADA (vem do adminService após votação)
            // ─────────────────────────────────────────────────────────
            console.log(`📬 Modo: LISTA APROVADA (${clientesFiltrados.length} clientes)`);
            console.log(`📬 NOMES NA LISTA: ${clientesFiltrados.map(c => c.nome).join(', ')}`);

            const clientesValidos = [];

            for (const cliente of clientesFiltrados) {
                // Bloqueado/cancelado nunca e cobrado, nem quando a lista ja veio
                // aprovada: a lista pode ter sido montada antes do bloqueio.
                if (foraDoCiclo(cliente)) {
                    console.log(`   ❌ ${cliente.nome} - ${cliente.status}, NÃO cobrar`);
                    continue;
                }

                // Verifica promessa ativa mesmo na lista aprovada (segurança extra)
                const promessaSnap = await firebaseDb.collection('promessas')
                    .where('cliente_id', '==', cliente.id)
                    .where('status', '==', 'pendente')
                    .limit(1)
                    .get();

                if (!promessaSnap.empty) {
                    console.log(`   🤝 ${cliente.nome} - tem promessa ativa, NÃO cobrar (filtro extra)`);
                    continue;
                }

                const tel = Array.isArray(cliente.telefones)
                    ? cliente.telefones[0]
                    : cliente.telefone;

                if (!tel) {
                    console.log(`   ⚠️ ${cliente.nome} - SEM TELEFONE`);
                    continue;
                }
                console.log(`   ✅ ${cliente.nome} - TELEFONE OK: ${tel}`);
                clientesValidos.push({ ...cliente, telefone: tel });
            }

            clientes = clientesValidos;
            console.log(`📬 Após filtrar telefones e promessas: ${clientes.length} clientes válidos`);
        }

        if (clientes.length === 0) {
            console.log(`📭 NENHUM CLIENTE PARA COBRAR (dia ${data})`);
            return 0;
        }

        console.log(`📬 INICIANDO ENVIO para ${clientes.length} clientes`);

        // Verifica duplicatas no log (APENAS para modo sem lista — busca manual, e só se nao for forcar)
        if (!clientesFiltrados && !forcar) {
            console.log(`📬 Verificando duplicatas no log...`);
            // Filtrava tambem por `data_vencimento` e `tipo`, e por isso so
            // pegava repeticao do MESMO tipo: um cliente que ja recebeu
            // 'atraso' hoje seguia elegivel pro 'limite' no mesmo dia, e — o
            // caso que trouxe isto a tona — quem recebeu o aviso manual de
            // promessa quebrada de manha levava a automatica a tarde. Dois
            // contatos no mesmo dia nunca sao o que se quer; `forcar` continua
            // furando o filtro de proposito. A consulta le so os envios de HOJE
            // (dezenas de documentos) e usa indice de campo unico.
            const jaCobradasSnap = await firebaseDb.collection('log_cobrancas')
                .where('data_envio', '==', hojeStr)
                .get();

            const numerosJaCobrados = new Set();
            jaCobradasSnap.docs.forEach(doc => {
                const reg = doc.data();
                // Tentativa que falhou nao consumiu o dia do cliente — ele nao
                // recebeu nada, entao continua elegivel.
                if (reg.status === 'falha') return;
                const num = (reg.numero || '').replace('@c.us', '').replace(/\D/g, '').slice(-8);
                if (num) numerosJaCobrados.add(num);
            });

            console.log(`📬 ${numerosJaCobrados.size} números já cobrados hoje`);

            const antes = clientes.length;
            clientes = clientes.filter(cliente => {
                if (!cliente.telefone) return false;
                let tel = cliente.telefone.replace(/\D/g, '');
                if (tel.length > 11) tel = tel.slice(-11);
                const jaCobrado = numerosJaCobrados.has(tel.slice(-8));
                if (jaCobrado) console.log(`   🔄 ${cliente.nome} - já cobrado hoje`);
                return !jaCobrado;
            });
            console.log(`📬 Após filtrar duplicatas: ${clientes.length} clientes (eram ${antes})`);
        }

        if (clientes.length === 0) {
            console.log(`📭 Todos já foram cobrados hoje (dia ${data})`);
            return 0;
        }

        let enviadas = 0, falhas = 0;
        const clientesFalha = [];

        for (const cliente of clientes) {
            // Rele o doc antes de CADA envio: o disparo leva minutos (8-20s entre
            // um cliente e outro) e a lista pode ter sido montada/aprovada antes
            // de um cancelamento ou bloqueio. Falha de leitura segue como antes.
            if (cliente.id) {
                const atual = await firebaseDb.collection('clientes').doc(String(cliente.id)).get().catch(() => null);
                if (atual?.exists && foraDoCiclo(atual.data())) {
                    console.log(`   ❌ ${cliente.nome} - ${atual.data().status} desde a montagem da lista, NÃO cobrar`);
                    continue;
                }
            }
            console.log(`📤 Enviando para: ${cliente.nome} - ${cliente.telefone}`);

            let tel = cliente.telefone.replace(/\D/g, '');
            if (!tel.startsWith('55')) tel = '55' + tel;

            // Nome completo: quem formata a saudacao e o mensagemService
            // (nomeExibicao normaliza caixa e particulas). Cortar aqui no primeiro
            // nome anulava o nome+sobrenome pedido na cobranca.
            const nome = cliente.nome || '';
            
            // =====================================================
            // GERA AS MENSAGENS COM AS CHAVES PIX REAIS
            // =====================================================
            // Titulo real do SGP, lido do CACHE que a sincronizacao grava — nunca
            // da API aqui dentro: uma chamada HTTP no laco de envio poria ate 20s
            // de espera por cliente no meio do disparo. Cache velho ou ausente cai
            // no texto antigo com a chave PIX generica.
            // Cliente com carne Efi: o boleto vem da parcela do ciclo cobrado, nao do SGP.
            // Sem parcela achada, segue como o caso sem titulo (texto padrao) e registra.
            const ehEfi = cliente.carne_origem === 'efi';
            const tituloSgp = ehEfi
                ? await tituloEfiParaCobranca(firebaseDb, cliente.id, cicloRef.docId)
                : await tituloParaCobranca(firebaseDb, cliente.id);
            if (ehEfi && !tituloSgp) console.log(`   ⚠️ ${cliente.nome} - carne Efi sem parcela aberta pro ciclo ${cicloRef.docId}, cobranca sem boleto`);
            const valor = cliente.plano?.valor || 79.90;
            const mesStr  = String(cicloRef.mesRef).padStart(2, '0');
            // Clampa pro ultimo dia real do mes (ex: dia_vencimento=30 em fevereiro nao existe)
            const ultimoDiaMesRef = new Date(cicloRef.anoRef, cicloRef.mesRef, 0).getDate();
            const diaReal = Math.min(dataNum, ultimoDiaMesRef);
            const dataReal = `${String(diaReal).padStart(2, '0')}/${mesStr}/${cicloRef.anoRef}`;
            const { mensagemCompleta: msgTexto, segundaMensagem, temTitulo } =
                gerarMensagemCobranca(nome, data, tipo, valor, dataReal, tituloSgp);

            let enviado = false;
            console.log(`   📞 Resolvendo: ${tel}`);
            if (process.env.DRY_RUN === 'true') {
                console.log(`🧪 DRY RUN — simulando envio para ${cliente.nome} (${tel})`);
                enviadas++;
                enviado = true;
            } else {
                // enviarMensagemSegura resolve o numero real via getNumberId antes
                // de enviar — evita "sucesso" falso em numero nao registrado
                const resultado = await enviarMensagemSegura(client, tel, msgTexto);
                if (resultado.sucesso) {
                    cliente._enviado = true;
                    console.log(`   ✅ ENVIADO para ${resultado.numero}`);

                    // Segunda mensagem (so quando a primeira levou boleto): as
                    // chaves PIX da empresa, pra quem nao quer abrir link. Falhar
                    // aqui NAO reenvia a cobranca — a divida ja foi comunicada.
                    let chavesEnviadas = false;
                    if (segundaMensagem) {
                        await new Promise(r => setTimeout(r, 3000));
                        const envio = await enviarMensagemSegura(client, tel, segundaMensagem);
                        chavesEnviadas = Boolean(envio.sucesso);
                        if (!chavesEnviadas) console.log(`   ⚠️ chaves PIX nao enviadas: ${envio.erro || 'desconhecido'}`);
                    }

                    await firebaseDb.collection('log_cobrancas').add({
                        numero: resultado.numero,
                        nome: cliente.nome,
                        data_vencimento: data,
                        data_envio: hojeStr,
                        tipo: tipo || 'auto',
                        origem: clientesFiltrados ? 'auto' : 'manual',
                        enviado_em: agoraISO,
                        status: 'enviado',
                        mensagem: msgTexto,
                        com_titulo_sgp: Boolean(temTitulo),
                        sgp_titulo_id: tituloSgp?.maisAntigo?.id || null,
                        chaves_pix_enviadas: chavesEnviadas,
                        ...(ehEfi ? { boleto_efi: Boolean(tituloSgp), efi_charge_id: tituloSgp?.maisAntigo?.id ?? null } : {}),
                    }).catch(e => console.error('⚠️ Erro ao gravar log_cobrancas (enviado):', e.message));
                    enviadas++;
                    enviado = true;
                } else {
                    console.log(`   ❌ FALHA para ${tel}: ${resultado.erro || 'desconhecido'}`);
                }
            }

            if (!enviado) {
                falhas++;
                clientesFalha.push(cliente);
                console.log(`   ❌❌ FALHA TOTAL para ${cliente.nome}`);
                await firebaseDb.collection('log_cobrancas').add({
                    numero: tel + '@c.us',
                    nome: cliente.nome,
                    data_vencimento: data,
                    data_envio: hojeStr,
                    tipo: tipo || 'auto',
                    origem: clientesFiltrados ? 'auto' : 'manual',
                    status: 'falha',
                    mensagem: msgTexto
                }).catch(e => console.error('⚠️ Erro ao gravar log_cobrancas (falha):', e.message));
            }

            // Intervalo aleatorio entre um cliente e outro. O delay fixo de 5s era
            // uma cadencia perfeita demais pra ser humana, e cadencia constante e
            // um dos sinais de automacao mais simples de medir do outro lado.
            if (enviado) {
                const espera = 8000 + Math.floor(Math.random() * 12000);
                await new Promise(r => setTimeout(r, espera));
            }
        }

        console.log(`✅ DISPARO CONCLUÍDO dia ${data} (${tipo}): ${enviadas} enviadas, ${falhas} falhas`);

        // ── Relatório final para admins ──
        if (ADMINISTRADORES.length > 0) {
            const falhasTexto = clientesFalha.length > 0
                ? `\n\n⚠️ *Não entregues (${clientesFalha.length}):*\n` +
                  clientesFalha.map((c, i) => `${i + 1}. ${c.nome} — ${c.telefone}`).join('\n')
                : '';

            const relatorio =
                `📊 *COBRANÇA CONCLUÍDA*\n` +
                `━━━━━━━━━━━━━━━━━━\n` +
                `📅 Dia ${data} — ${TIPO_LABEL[tipo] || tipo || 'auto'}\n` +
                `✅ Enviadas: ${enviadas}\n` +
                `❌ Falhas: ${falhas}\n` +
                `👥 Total: ${clientes.length}` +
                falhasTexto +
                (falhas === 0 ? `\n\n🎉 Todos cobrados com sucesso!` : '');

            for (const adm of ADMINISTRADORES) {
                // Sem teto aqui, um sendMessage pendurado trava rodarCobrancas() pra
                // sempre; o finally do middleware/timers.js nunca roda, cobrancaRodando
                // fica preso em true e NENHUM disparo automatico futuro acontece.
                await comTimeout(client.sendMessage(adm, relatorio), 30000, 'relatorio-admin').catch(() => {});
            }
        }

        return enviadas;

    } catch (error) {
        console.error('❌ ERRO NO DISPARO:', error);
        return 0;
    }
}

async function obterAgendaDia(firebaseDb, dia, mes, ano) {
    try {
        const diaStr = String(dia).padStart(2, '0');
        const mesStr = String(mes).padStart(2, '0');
        const dataBusca = `${ano}-${mesStr}-${diaStr}`;

        const enviadasSnapshot = await firebaseDb.collection('log_cobrancas')
            .where('data_envio', '==', dataBusca)
            .get();

        const grupos = {};
        enviadasSnapshot.docs.forEach(doc => {
            const c = doc.data();
            const chave = `${c.data_vencimento}_${c.tipo || 'auto'}`;
            if (grupos[chave]) { grupos[chave].clientes++; }
            else grupos[chave] = { data: c.data_vencimento, tipo: c.tipo || 'auto', clientes: 1, status: 'realizado', origem: c.origem || 'auto' };
        });

        return Object.values(grupos);
    } catch (error) {
        console.error('❌ Erro na agenda:', error);
        return [];
    }
}

module.exports = { dispararCobrancaReal, obterAgendaDia };