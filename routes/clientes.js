// routes/clientes.js
const { getCicloAtual, calcularStatusCliente, foraDoCiclo, estaCancelado } = require('../services/statusService');
const { liquidarNoSgp } = require('../services/sgpSyncService');
const { montarCobrancaIndividual } = require('../services/cobrancaIndividual');
const { enviarMensagemSegura } = require('../services/whatsappService');
const { camposTelefone, camposTelefoneDoDoc } = require('../database/camposTelefone');
const { docClienteCobranca } = require('../database/clienteCobranca');

const { falhou } = require('../helpers/erroHttp');
const cacheLeituras = require('../services/cacheLeituras');
const baixaManual = require('../services/baixaManual');
const efi = require('../services/efi');
module.exports = function setupClientesRoutes(app, ctx) {
    const {
        db: firebaseDb, banco, sseService
    } = ctx;

    // ─────────────────────────────────────────────────────
    // BUSCA DE CLIENTES
    // ─────────────────────────────────────────────────────
    app.get('/api/clientes/buscar', async (req, res) => {
        const { q } = req.query;
        if (!q || q.trim().length < 2) return res.json([]);
        try {
            const clientes = await banco.buscarClientePorNome(q.trim());
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            const result = clientes.map(c => {
                const diaVenc = parseInt(c.dia_vencimento) || 10;
                const c10 = getCicloAtual(diaVenc, agoraBR);
                const mesRef = c10.chave;
                return { id: c.id, nome: c.nome, telefone: c.telefone, dia_vencimento: c.dia_vencimento, status: c.status, mes_referencia: mesRef, base_nome: c.base_nome };
            });
            res.json(result);
        } catch { res.json([]); }
    });

    app.get('/api/clientes/busca-global', async (req, res) => {
        const { q } = req.query;
        if (!q || q.length < 2) return res.json([]);
        try { res.json((await banco.buscarClientePorNome(q.trim())).slice(0, 20)); }
        catch { res.json([]); }
    });

    // ─────────────────────────────────────────────────────
    // BASES
    // ─────────────────────────────────────────────────────
    // /api/bases — totais de cada base a partir do campo status direto (sem
    // historico). Os totais saem de agregacoes count() (1 leitura a cada 1000
    // docs) em vez de ler todos os clientes, e o resultado fica 60s em cache
    // (apagado em toda escrita: services/cacheLeituras.js). A conta:
    // total = clientes da base MENOS os cancelados; bloqueados = 'bloqueado';
    // pagos = 'pago' + 'isento'; cancelados = 'cancelado' (a parte).
    // Desde 08/12/2026 o pedido de cancelamento mantem o cliente na base com
    // status 'cancelado' (antes apagava). Sem tirar do total, o painel
    // (pendentes = total - pagos) contava cancelado como pendente.
    app.get('/api/bases', async (req, res) => {
        try {
            // Revisao do PR #79, item 15: quem le so para cadastrar (sem
            // financeiro.ver) ve a base, nunca as contagens da cobranca.
            const escopo = require('../middleware/permissao');
            if (req.acesso && !escopo.podeVerDinheiro(req)) {
                const snap = await firebaseDb.collection('bases').orderBy('criado_em', 'asc').limit(50).get();
                return res.json(await Promise.all(snap.docs.map(async (b) => {
                    const dias = await firebaseDb.collection('bases').doc(b.id).collection('datas_base').orderBy('dia', 'asc').limit(31).get();
                    return { id: b.id, nome: b.data()?.nome ?? null, dias: dias.docs.map((d) => d.data().dia) };
                })));
            }
            res.json(await cacheLeituras.lembrar('clientes:bases', 60000, async () => {
                const contar = async (q) => (await q.count().get()).data().count;
                const snap = await firebaseDb.collection('bases').orderBy('criado_em', 'asc').get();

                return Promise.all(snap.docs.map(async baseDoc => {
                    const base = { id: baseDoc.id, ...baseDoc.data() };
                    const daBase = firebaseDb.collection('clientes').where('base_id', '==', parseInt(baseDoc.id));

                    const [diasSnap, todos, bloqueados, pago, isento, cancelados] = await Promise.all([
                        firebaseDb.collection('bases').doc(baseDoc.id)
                            .collection('datas_base').orderBy('dia', 'asc').get(),
                        contar(daBase),
                        contar(daBase.where('status', '==', 'bloqueado')),
                        contar(daBase.where('status', '==', 'pago')),
                        contar(daBase.where('status', '==', 'isento')),
                        contar(daBase.where('status', '==', 'cancelado')),
                    ]);

                    const dias = diasSnap.docs.map(d => d.data().dia);
                    const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
                    const mesRef = getCicloAtual(dias[0] || 10, agoraBR).chave;
                    return { ...base, dias, total: todos - cancelados, pagos: pago + isento, bloqueados, cancelados, mes_referencia: mesRef };
                }));
            }));
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.post('/api/bases', async (req, res) => {
        const { nome, descricao, dias } = req.body;
        if (!nome) return res.status(400).json({ erro: 'Nome obrigatório' });
        if (!dias?.length) return res.status(400).json({ erro: 'Informe pelo menos um dia' });
        try {
            const existe = await firebaseDb.collection('bases').where('nome','==',nome.trim()).get();
            if (!existe.empty) return res.status(400).json({ erro: 'Já existe uma base com esse nome' });
            const baseRef = await firebaseDb.collection('bases').add({ nome: nome.trim(), descricao: descricao||'', criado_em: new Date().toISOString() });
            const batch = firebaseDb.batch();
            for (const dia of dias) { const d=parseInt(dia); if(d>=1&&d<=31) batch.set(firebaseDb.collection('bases').doc(baseRef.id).collection('datas_base').doc(), {dia:d}); }
            await batch.commit();
            const diasSnap = await firebaseDb.collection('bases').doc(baseRef.id).collection('datas_base').orderBy('dia','asc').get();
            res.json({ id: baseRef.id, nome: nome.trim(), descricao: descricao||'', dias: diasSnap.docs.map(d=>d.data().dia), total: 0, pagos: 0 });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.delete('/api/bases/:id', async (req, res) => {
        try {
            const baseDoc = await firebaseDb.collection('bases').doc(req.params.id).get();
            if (!baseDoc.exists) return res.status(404).json({ erro: 'Base não encontrada' });
            if (baseDoc.data().nome === 'JME') return res.status(400).json({ erro: 'A base JME não pode ser excluída' });
            const batch = firebaseDb.batch();
            const clientesSnap = await firebaseDb.collection('clientes').where('base_id','==',parseInt(req.params.id)).get();
            clientesSnap.forEach(d => batch.delete(d.ref));
            const diasSnap = await firebaseDb.collection('bases').doc(req.params.id).collection('datas_base').get();
            diasSnap.forEach(d => batch.delete(d.ref));
            batch.delete(firebaseDb.collection('bases').doc(req.params.id));
            await batch.commit();
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // ─────────────────────────────────────────────────────
    // LISTAGEM DE CLIENTES
    // Usa campo status do Firebase diretamente — sem buscar histórico
    // Isso mantém o custo de leitura em O(n) e não O(3n)
    // O campo status é atualizado sempre que dá/reverte baixa
    // ─────────────────────────────────────────────────────
    app.get('/api/bases/:id/clientes', async (req, res) => {
        const { id } = req.params;
        const { dia, busca, mes_ref } = req.query;
        try {
            const [snapNum, snapStr] = await Promise.all([
                firebaseDb.collection('clientes').where('base_id','==', parseInt(id)).get(),
                firebaseDb.collection('clientes').where('base_id','==', String(id)).get(),
            ]);
            const map = new Map();
            snapNum.docs.forEach(d => map.set(d.id, { id: d.id, ...d.data() }));
            snapStr.docs.forEach(d => map.set(d.id, { id: d.id, ...d.data() }));
            let clientes = Array.from(map.values());

            if (dia)   clientes = clientes.filter(c => c.dia_vencimento === parseInt(dia));
            if (busca) {
                const t = busca.toLowerCase();
                clientes = clientes.filter(c =>
                    (c.nome||'').toLowerCase().includes(t) ||
                    (c.cpf||'').includes(t) ||
                    (c.telefone||'').includes(t) ||
                    (c.endereco||'').toLowerCase().includes(t)
                );
            }
            clientes.sort((a, b) => (a.nome||'').localeCompare(b.nome||''));

            // Promessas ativas — 1 query
            const promSnap = await firebaseDb.collection('promessas').where('status','==','pendente').get();
            const promMap = {};
            promSnap.docs.forEach(d => {
                const p = d.data();
                const tel = (p.numero||'').replace('@c.us','').replace(/^55/,'').replace(/\D/g,'').slice(-8);
                if (tel) promMap[tel] = p;
            });

            const mesRefNorm = (mes_ref || '').trim();
            const docIdSelecionado = mesRefNorm ? mesRefNorm.replace(/\//g, '-') : null;

            if (docIdSelecionado) {
                await Promise.all(clientes.map(async c => {
                    try {
                        const hDoc = await firebaseDb.collection('clientes')
                            .doc(c.id).collection('historico_pagamentos').doc(docIdSelecionado).get();
                        const hist = {};
                        hist[docIdSelecionado] = hDoc.exists ? hDoc.data() : null;
                        c._historico = hist;
                    } catch(_) { c._historico = {}; }
                }));
            } else {
                const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
                await Promise.all(clientes.map(async c => {
                    try {
                        const diaVenc = parseInt(c.dia_vencimento) || 10;
                        const cicloRef = getCicloAtual(diaVenc, agoraBR);
                        const hDoc = await firebaseDb.collection('clientes')
                            .doc(c.id).collection('historico_pagamentos').doc(cicloRef.docId).get();
                        const hist = {};
                        hist[cicloRef.docId] = hDoc.exists ? hDoc.data() : null;
                        c._historico = hist;
                    } catch(_) { c._historico = {}; }
                }));
            }

            clientes = clientes.map(c => {
                const tel = (c.telefone||'').replace(/\D/g,'').slice(-8);
                const prom = promMap[tel];
                const diaVenc = parseInt(c.dia_vencimento) || 10;
                const cicloRef = getCicloAtual(diaVenc, new Date(Date.now() - 3 * 60 * 60 * 1000));

                let statusReal;
                if (docIdSelecionado) {
                    if (foraDoCiclo(c)) statusReal = c.status;
                    else if (c.status === 'promessa') statusReal = 'promessa';
                    else {
                        const reg = c._historico?.[docIdSelecionado] || null;
                        statusReal = (reg && (reg.status === 'pago' || reg.status === 'isento')) ? 'pago' : 'pendente';
                    }
                } else {
                    statusReal = calcularStatusCliente(c, c._historico || null);
                }

                if (prom?.data_promessa && statusReal !== 'pago' && !foraDoCiclo(statusReal)) {
                    statusReal = 'promessa';
                }

                return {
                    ...c,
                    data_promessa: prom?.data_promessa || null,
                    status_calculado: statusReal,
                    mes_referencia: docIdSelecionado ? docIdSelecionado.replace('-', '/') : cicloRef.chave,
                    _historico: undefined,
                };
            });

            res.json(clientes);
        } catch(e) {
            console.error('Erro /api/bases/:id/clientes:', e);
            res.json([]);
        }
    });

    // ─────────────────────────────────────────────────────
    // HISTÓRICO E PAGAMENTOS
    // ─────────────────────────────────────────────────────
    app.get('/api/clientes/:clienteId/historico', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const historicoSnap = await firebaseDb.collection('clientes').doc(clienteId).collection('historico_pagamentos').get();
            res.json({
                cliente:  { id: clienteDoc.id, ...clienteDoc.data() },
                historico: historicoSnap.docs.map(d => ({ id: d.id, ...d.data() })),
            });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // ─────────────────────────────────────────────────────
    // BAIXA MANUAL — producao x Efi (#55)
    // Cliente SEM carne Efi (carne_origem !== 'efi') e pedido SEM efi_parcela
    // roda o codigo de producao (origin/main) sem mudanca nenhuma: mesmas
    // escritas, mesma resposta, mesmo caixa do dia (legadoPagar/legadoReverter).
    // So cliente Efi, ou pedido que traz efi_parcela, passa pela funcao comum
    // (services/baixaManual -> services/baixaService).
    // ─────────────────────────────────────────────────────
    async function vaiPelaEfi(clienteId, corpo) {
        const ep = corpo ? corpo.efi_parcela : undefined;
        if (ep !== undefined && ep !== null) return true;
        const snap = await firebaseDb.collection('clientes').doc(clienteId).get();
        return snap.exists && snap.data().carne_origem === 'efi';
    }

    app.post('/api/clientes/:clienteId/historico/:ref/pagar', async (req, res) => {
        let pelaEfi;
        try { pelaEfi = await vaiPelaEfi(req.params.clienteId, req.body); } catch (e) { return falhou(res, e, 'clientes'); }
        return pelaEfi ? pagarPelaEfi(req, res) : legadoPagar(req, res);
    });

    // Codigo de producao (origin/main), sem mudanca. Cliente sem carne Efi.
    async function legadoPagar(req, res) {
        try {
            const { clienteId, ref } = req.params;
            const { forma_pagamento } = req.body;
            const referencia = decodeURIComponent(ref);
            const docId = referencia.replace(/\//g, '-');

            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cliente = clienteDoc.data();

            await firebaseDb.collection('clientes').doc(clienteId)
                .collection('historico_pagamentos').doc(docId)
                .set({ referencia, status: 'pago', forma_pagamento: forma_pagamento||null, pago_em: new Date().toISOString(), data_vencimento: cliente.dia_vencimento||10 }, { merge: true });

            // CAIXA DO DIA — grava SEMPRE que a baixa acontece.
            // Antes so gravava quando a referencia batia com o ciclo do
            // statusService, e entre os dias 1 e 15 o painel manda o mes corrente
            // ('09/2026') enquanto _ciclo10 ainda aponta o anterior ('08/2026'):
            // a baixa era registrada no historico e sumia do caixa de hoje.
            // Caixa de hoje e dinheiro que entrou hoje, nao ciclo de cobranca.
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            const hoje = agoraBR.toISOString().split('T')[0];
            const planoTxt = cliente.plano || '';
            const planoLower = planoTxt.toLowerCase();
            const casaPreco = planoTxt.match(/R\$\s*(\d+)/i);
            let valor_plano = casaPreco ? parseInt(casaPreco[1], 10) : null;
            if (valor_plano === null) {
                if (planoLower.includes('iptv')||planoLower.includes('70')) valor_plano = 70;
                else if (planoLower.includes('200')||planoLower.includes('fibra')) valor_plano = 60;
                else if (planoLower.includes('50')||planoLower.includes('cabo'))   valor_plano = 50;
            }
            // docId inclui o ciclo: duas faturas baixadas no mesmo dia sao duas
            // linhas no caixa, nao uma sobrescrevendo a outra.
            //
            // Todo campo sai com `?? null`: cliente antigo pode nao ter
            // `forma_pagamento`/`plano` no documento, e o Firestore recusa
            // `undefined` lancando de forma SINCRONA — antes de existir promise.
            // O `.catch()` que ficava aqui nunca via esse erro (ele estoura na
            // chamada do `.set()`, nao na promise), entao a excecao subia pro
            // catch da rota e o painel levava 500 numa baixa que ja tinha sido
            // gravada no historico. Foi o que aconteceu com um cliente sem
            // `forma_pagamento` em 10/09/2026. O try/catch cobre os dois casos.
            try {
                await firebaseDb.collection('pagamentos_hoje').doc(`${clienteId}_${hoje}_${docId}`).set({
                    data: hoje, cliente_id: clienteId, nome: cliente.nome || '—', plano: cliente.plano ?? null,
                    referencia, forma_pagamento: cliente.forma_pagamento ?? null, forma_baixa: forma_pagamento || 'Painel',
                    pago_em: new Date().toISOString(), valor_plano: valor_plano ?? null,
                });
            } catch (e) {
                console.error('⚠️ caixa do dia nao gravado:', e.message);
            }

            // Cancelado: o pagamento fica registrado (historico + caixa), mas o
            // cliente NAO sai de 'cancelado' — reativar e pela ficha ou pelo
            // "desistiu" do pedido (decisao de 08/12/2026). Bloqueado segue
            // voltando a 'pago', como sempre.
            const cicloAtual = getCicloAtual(parseInt(cliente.dia_vencimento));
            if (referencia === cicloAtual.chave && !estaCancelado(cliente)) {
                await firebaseDb.collection('clientes').doc(clienteId).update({ status: 'pago', atualizado_em: new Date().toISOString() });
            }

            if (sseService) sseService.notificar('clientes');
            // Responde AGORA. A baixa local ja esta gravada e e ela que vale.
            res.json({ ok: true, sgp: 'em_andamento' });

            // Sobe a baixa pro SGP FORA do request. liquidarNoSgp baixa a base
            // inteira de clientes do SGP, lista os titulos e liquida — passava
            // dos 10s de timeout do painel, que mostrava "o servidor demorou
            // demais" numa baixa que tinha dado certo. O resultado fica no
            // proprio ciclo (sgp_baixa_pendente) e a tela do SGP mostra o que
            // ficou pra reenviar. Nunca desfaz a baixa local: o dinheiro entrou,
            // falha aqui e problema de lancamento, nao de recebimento.
            setImmediate(async () => {
                try {
                    const sgpResultado = await liquidarNoSgp(clienteId, docId, forma_pagamento);
                    await firebaseDb.collection('clientes').doc(clienteId)
                        .collection('historico_pagamentos').doc(docId)
                        .set(sgpResultado.ok ? {
                            sgp_baixa_em: new Date().toISOString(),
                            sgp_baixa_titulo: sgpResultado.tituloId || null,
                            sgp_baixa_protocolo: sgpResultado.protocolo || null,
                            sgp_baixa_pendente: false,
                            sgp_baixa_motivo: sgpResultado.jaEstavaPago ? 'ja estava pago no SGP' : null,
                        } : {
                            sgp_baixa_pendente: true,
                            sgp_baixa_motivo: sgpResultado.motivo || 'falha desconhecida',
                            sgp_baixa_tentada_em: new Date().toISOString(),
                        }, { merge: true });
                    if (sseService) sseService.notificar('clientes');
                } catch (e) {
                    console.error('⚠️ baixa no SGP falhou:', e.message);
                    await firebaseDb.collection('clientes').doc(clienteId)
                        .collection('historico_pagamentos').doc(docId)
                        .set({
                            sgp_baixa_pendente: true,
                            sgp_baixa_motivo: e.message || 'erro inesperado',
                            sgp_baixa_tentada_em: new Date().toISOString(),
                        }, { merge: true }).catch(() => {});
                }
            });
        } catch (e) { falhou(res, e, 'clientes'); }
    }

    // Cliente Efi, ou pedido com efi_parcela: pela funcao comum.
    async function pagarPelaEfi(req, res) {
        try {
            const { clienteId, ref } = req.params;
            const { forma_pagamento, efi_parcela } = req.body || {};
            const referencia = decodeURIComponent(ref);
            const docId = referencia.replace(/\//g, '-');
            if (!baixaManual.RE_CICLO.test(docId)) return res.status(400).json({ erro: 'referencia invalida, esperado MM/AAAA' });

            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cliente = clienteDoc.data();

            // Parcela da Efi: so entra quando o painel manda. Conferida ANTES de
            // qualquer escrita: parcela de outro cliente/ciclo nao da baixa nenhuma.
            const efiPedida = efi_parcela !== undefined && efi_parcela !== null;
            const conf = efiPedida
                ? await baixaManual.conferirParcela(firebaseDb, { clienteId, cicloId: docId, efiParcela: efi_parcela })
                : null;

            // Baixa pela funcao comum (historico + status + caixa do dia + promessa,
            // no mesmo commit). O caixa grava SEMPRE que a baixa acontece: entre os
            // dias 1 e 15 o painel manda o mes corrente ('09/2026') enquanto
            // _ciclo10 ainda aponta o anterior ('08/2026'), e a baixa sumia do
            // caixa de hoje. Caixa de hoje e dinheiro que entrou hoje, nao ciclo.
            // O STATUS do cliente so vira 'pago' quando a referencia e o ciclo
            // atual dele (getCicloAtual), como sempre foi.
            const cicloAtual = getCicloAtual(parseInt(cliente.dia_vencimento));
            const valorReais = baixaManual.valorPlanoReais(cliente);
            const baixaRes = await baixaManual.aplicar(firebaseDb, {
                clienteId,
                cicloId: docId,
                forma: forma_pagamento || 'Painel',
                valorCentavos: conf?.valorCentavos ?? (valorReais !== null ? valorReais * 100 : null),
                referencia: `manual:${docId}`,
                ehCicloStatus: referencia === cicloAtual.chave,
                forcarStatus: true,   // ato do dono: bloqueado que pagou volta a 'pago'; cancelado NAO (baixaService)
                // A baixa de um mes nunca mexeu em promessa: fechar aqui deixava o
                // cliente em 'promessa' com a promessa ja 'paga' (pagar um mes antigo
                // de quem prometeu o atual) e a cobranca pulava ele pra sempre.
                fecharPromessas: false,
                // Baixa do dono em cima de registro que nao e da Efi nao e dobro.
                alertarDobro: conf ? true : 'so_contra_efi',
            });
            // Ciclo ja quitado: a funcao comum nao escreve, mas a rota sempre poe
            // 'pago' quando a referencia e o ciclo atual (como em origin/main).
            // O historico existente fica como esta.
            if (baixaRes.resultado !== 'aplicado' && referencia === cicloAtual.chave) {
                await baixaManual.marcarPagoSeQuitado(firebaseDb, { clienteId, cicloId: docId });
            }

            let efiResultado;
            if (conf) efiResultado = await baixaManual.liquidarParcelaNaEfi(firebaseDb, ctx.efi || efi, { clienteId, cicloId: docId, conf });

            // Status do cliente como ficou: o painel sincroniza o formulario com ele
            // mesmo quando a baixa nao escreveu (ja_aplicado/dobro).
            const depois = await firebaseDb.collection('clientes').doc(clienteId).get();
            const status_cliente = depois.exists ? (depois.data().status ?? null) : null;

            if (sseService) sseService.notificar('clientes');
            // Responde AGORA. A baixa local ja esta gravada e e ela que vale.
            res.json({ ok: true, sgp: 'em_andamento', resultado: baixaRes.resultado, status_cliente, ...(efiResultado ? { efi: efiResultado } : {}) });

            // Sobe a baixa pro SGP FORA do request. liquidarNoSgp baixa a base
            // inteira de clientes do SGP, lista os titulos e liquida — passava
            // dos 10s de timeout do painel, que mostrava "o servidor demorou
            // demais" numa baixa que tinha dado certo. O resultado fica no
            // proprio ciclo (sgp_baixa_pendente) e a tela do SGP mostra o que
            // ficou pra reenviar. Nunca desfaz a baixa local: o dinheiro entrou,
            // falha aqui e problema de lancamento, nao de recebimento.
            setImmediate(async () => {
                try {
                    const sgpResultado = await liquidarNoSgp(clienteId, docId, forma_pagamento);
                    await firebaseDb.collection('clientes').doc(clienteId)
                        .collection('historico_pagamentos').doc(docId)
                        .set(sgpResultado.ok ? {
                            sgp_baixa_em: new Date().toISOString(),
                            sgp_baixa_titulo: sgpResultado.tituloId || null,
                            sgp_baixa_protocolo: sgpResultado.protocolo || null,
                            sgp_baixa_pendente: false,
                            sgp_baixa_motivo: sgpResultado.jaEstavaPago ? 'ja estava pago no SGP' : null,
                        } : {
                            sgp_baixa_pendente: true,
                            sgp_baixa_motivo: sgpResultado.motivo || 'falha desconhecida',
                            sgp_baixa_tentada_em: new Date().toISOString(),
                        }, { merge: true });
                    if (sseService) sseService.notificar('clientes');
                } catch (e) {
                    console.error('⚠️ baixa no SGP falhou:', e.message);
                    await firebaseDb.collection('clientes').doc(clienteId)
                        .collection('historico_pagamentos').doc(docId)
                        .set({
                            sgp_baixa_pendente: true,
                            sgp_baixa_motivo: e.message || 'erro inesperado',
                            sgp_baixa_tentada_em: new Date().toISOString(),
                        }, { merge: true }).catch(() => {});
                }
            });
        } catch (e) {
            if (e instanceof baixaManual.ErroBaixaManual) return res.status(e.status).json(e.corpo);
            falhou(res, e, 'clientes');
        }
    }

    app.post('/api/clientes/:clienteId/historico/:ref/reverter', async (req, res) => {
        let pelaEfi;
        try { pelaEfi = await vaiPelaEfi(req.params.clienteId, null); } catch (e) { return falhou(res, e, 'clientes'); }
        return pelaEfi ? reverterPelaEfi(req, res) : legadoReverter(req, res);
    });

    // Codigo de producao (origin/main), sem mudanca. Cliente sem carne Efi.
    async function legadoReverter(req, res) {
        try {
            const { clienteId, ref } = req.params;
            const referencia = decodeURIComponent(ref);
            const docId = referencia.replace(/\//g, '-');

            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cliente = clienteDoc.data();

            await firebaseDb.collection('clientes').doc(clienteId)
                .collection('historico_pagamentos').doc(docId)
                .set({ referencia, status: 'pendente', pago_em: null, forma_pagamento: null }, { merge: true });

            // Fora do ciclo (cancelado/bloqueado) fica como esta: reverter um
            // pagamento nao devolve ninguem pra cobranca.
            const cicloAtual = getCicloAtual(parseInt(cliente.dia_vencimento));
            if (referencia === cicloAtual.chave && !foraDoCiclo(cliente)) {
                await firebaseDb.collection('clientes').doc(clienteId).update({ status: 'pendente', atualizado_em: new Date().toISOString() });
            }

            // Baixa revertida sai do caixa do dia: senao o dinheiro que voltou
            // atras continua somando no total de hoje. Apaga o id de hoje e o
            // formato antigo (sem o ciclo no id), que ainda existe no banco.
            const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
            await Promise.all([
                firebaseDb.collection('pagamentos_hoje').doc(`${clienteId}_${hoje}_${docId}`).delete().catch(() => {}),
                firebaseDb.collection('pagamentos_hoje').doc(`${clienteId}_${hoje}`).delete().catch(() => {}),
            ]);

            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'clientes'); }
    }

    // Cliente Efi: pagamento liquidado na Efi nao se reverte por aqui.
    async function reverterPelaEfi(req, res) {
        try {
            const { clienteId, ref } = req.params;
            const referencia = decodeURIComponent(ref);
            const docId = referencia.replace(/\//g, '-');

            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cliente = clienteDoc.data();

            // Parcela ja liquidada na Efi (por nos, ou paga pelo cliente la): o
            // dinheiro e a baixa existem do lado de la, reverter so aqui deixaria
            // o painel dizendo "pendente" para um boleto pago. Nao desfaz.
            const histAtual = await firebaseDb.collection('clientes').doc(clienteId)
                .collection('historico_pagamentos').doc(docId).get();
            const h = histAtual.exists ? histAtual.data() : null;
            // origem 'efi' cobre qualquer pagamento que veio da Efi, inclusive o
            // baixado direto no painel da Efi ('settled' sem baixa nossa).
            if (h && (h.liquidada_na_efi_em || h.origem === 'efi' || h.origem_pagamento === 'efi_paid')) {
                return res.status(409).json({
                    erro: 'liquidada_na_efi',
                    mensagem: 'Este pagamento ja foi liquidado na Efi e nao pode ser revertido por aqui. Cancele ou estorne na Efi e ajuste com o responsavel.',
                });
            }

            await firebaseDb.collection('clientes').doc(clienteId)
                .collection('historico_pagamentos').doc(docId)
                .set({ referencia, status: 'pendente', pago_em: null, forma_pagamento: null }, { merge: true });

            // Fora do ciclo (cancelado/bloqueado) fica como esta: reverter um
            // pagamento nao devolve ninguem pra cobranca.
            const cicloAtual = getCicloAtual(parseInt(cliente.dia_vencimento));
            if (referencia === cicloAtual.chave && !foraDoCiclo(cliente)) {
                await firebaseDb.collection('clientes').doc(clienteId).update({ status: 'pendente', atualizado_em: new Date().toISOString() });
            }

            // Baixa revertida sai do caixa do dia: senao o dinheiro que voltou
            // atras continua somando no total de hoje. Apaga o id de hoje e o
            // formato antigo (sem o ciclo no id), que ainda existe no banco.
            const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
            await Promise.all([
                firebaseDb.collection('pagamentos_hoje').doc(`${clienteId}_${hoje}_${docId}`).delete().catch(() => {}),
                firebaseDb.collection('pagamentos_hoje').doc(`${clienteId}_${hoje}`).delete().catch(() => {}),
            ]);

            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'clientes'); }
    }

    // ─────────────────────────────────────────────────────
    // CRUD CLIENTES
    // ─────────────────────────────────────────────────────
    app.post('/api/clientes', async (req, res) => {
        try {
            const { base_id, nome, cpf, telefone, endereco, numero, senha, plano, dia_vencimento, observacao, comodato, forma_pagamento } = req.body;
            if (!nome)    return res.status(400).json({ erro: 'Nome é obrigatório' });
            if (!base_id) return res.status(400).json({ erro: 'base_id é obrigatório' });
            const baseIdNum = parseInt(base_id);
            if (isNaN(baseIdNum)) return res.status(400).json({ erro: 'base_id inválido' });
            // Formato do doc novo: database/clienteCobranca.js (o mesmo do
            // cadastro proprio, fatia A2). Telefone nos tres campos e
            // `forma_pagamento` null explicito (a baixa quebrava com undefined).
            const ref = await firebaseDb.collection('clientes').add(docClienteCobranca({
                base_id: baseIdNum, nome, cpf, telefone, endereco, numero, senha, plano,
                dia_vencimento, observacao, comodato, forma_pagamento,
            }));
            if (sseService) sseService.notificar('clientes');
            res.json({ id: ref.id, ...(await ref.get()).data() });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.get('/api/bases/:baseId/clientes/:clienteId', async (req, res) => {
        try {
            const doc = await firebaseDb.collection('clientes').doc(req.params.clienteId).get();
            if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            res.json({ id: doc.id, ...doc.data() });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.put('/api/bases/:baseId/clientes/:clienteId', async (req, res) => {
        try {
            const ref = firebaseDb.collection('clientes').doc(req.params.clienteId);
            if (!(await ref.get()).exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const campos = ['nome','cpf','endereco','numero','telefone','senha','observacao','forma_pagamento','plano','status','comodato'];
            // `status` entra por esta lista, e ate hoje entrava SEM validacao —
            // a rota irmã (POST .../status, logo abaixo) exige o enum, esta
            // aceitava qualquer string. Status invalido nao quebra na hora: ele
            // atravessa o painel e o calculo de cobranca calados, e o cliente
            // simplesmente para de ser cobrado (calcularStatusCliente e
            // deveSerCobrado so reconhecem os valores da lista).
            const STATUS_VALIDOS = ['pago','pendente','isento','promessa','bloqueado','cancelado'];
            if (req.body.status !== undefined && !STATUS_VALIDOS.includes(req.body.status)) {
                return res.status(400).json({ erro: `Status inválido. Use um de: ${STATUS_VALIDOS.join(', ')}` });
            }
            const update = {};
            campos.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
            // Telefone editado recalcula os tres campos juntos. Sem isso o array
            // e o sufixo ficavam com o numero ANTIGO — e a busca continuaria
            // achando o cliente pelo telefone que ele nao tem mais.
            if (req.body.telefone !== undefined) Object.assign(update, camposTelefone(req.body.telefone));
            if (req.body.dia_vencimento !== undefined) update.dia_vencimento = parseInt(req.body.dia_vencimento);
            if (req.body.nome !== undefined) {
                update.nome_normalizado = (req.body.nome || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            }
            update.atualizado_em = new Date().toISOString();
            await ref.update(update);
            if (sseService) sseService.notificar('clientes');
            res.json({ id: req.params.clienteId, ...(await ref.get()).data() });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.post('/api/bases/:baseId/clientes/:clienteId/status', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const { status } = req.body;
            if (!['pago','pendente','bloqueado','cancelado','promessa'].includes(status))
                return res.status(400).json({ erro: 'Status inválido' });
            await firebaseDb.collection('clientes').doc(clienteId).update({ status, atualizado_em: new Date().toISOString() });
            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true, status });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // ─────────────────────────────────────────────────────
    // BLOQUEIO — o meio-termo entre cobrar e cancelar
    //
    // Cliente que parou de pagar e teve o servico cortado, mas que ainda pode
    // voltar. Enquanto bloqueado ele nao recebe cobranca, nao conta como
    // pendente e nao entra nas estatisticas do dia — fica numa lista propria.
    // Cancelar continua sendo um ato separado e manual (rota de cancelamentos).
    //
    // Desbloquear devolve o status que ele tinha antes (guardado em
    // status_antes_bloqueio); sem esse registro, volta como 'pendente'.
    // ─────────────────────────────────────────────────────
    app.post('/api/bases/:baseId/clientes/:clienteId/bloqueio', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const bloquear = req.body?.bloquear !== false;   // default: bloquear
            const ref = firebaseDb.collection('clientes').doc(clienteId);
            const doc = await ref.get();
            if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });

            const atual = doc.data();
            const agora = new Date().toISOString();

            if (bloquear) {
                if (atual.status === 'cancelado')
                    return res.status(400).json({ erro: 'Cliente cancelado não pode ser bloqueado' });
                if (atual.status === 'bloqueado')
                    return res.json({ ok: true, status: 'bloqueado' });

                await ref.update({
                    status: 'bloqueado',
                    status_antes_bloqueio: atual.status || 'pendente',
                    bloqueado_em: agora,
                    motivo_bloqueio: (req.body?.motivo || '').trim() || null,
                    atualizado_em: agora,
                });
                if (sseService) sseService.notificar('clientes');
                return res.json({ ok: true, status: 'bloqueado' });
            }

            if (atual.status !== 'bloqueado')
                return res.status(400).json({ erro: 'Cliente não está bloqueado' });

            const statusVolta = atual.status_antes_bloqueio || 'pendente';
            await ref.update({
                status: statusVolta,
                status_antes_bloqueio: null,
                bloqueado_em: null,
                motivo_bloqueio: null,
                desbloqueado_em: agora,
                atualizado_em: agora,
            });
            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true, status: statusVolta });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // ─────────────────────────────────────────────────────
    // COBRANÇA CONFIGURÁVEL POR CLIENTE (config_cobranca)
    // Cliente sem essa config continua 100% no comportamento legado
    // (dia_vencimento 10/20/30 + calendário fixo do adminService.js)
    // ─────────────────────────────────────────────────────
    app.put('/api/bases/:baseId/clientes/:clienteId/config-cobranca', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const ref = firebaseDb.collection('clientes').doc(clienteId);
            if (!(await ref.get()).exists) return res.status(404).json({ erro: 'Cliente não encontrado' });

            const { dia_vencimento_customizado, offsets } = req.body || {};

            // body vazio/null limpa a config -> volta a ser cliente legado
            if (!offsets && !dia_vencimento_customizado) {
                await ref.update({ config_cobranca: null, tem_config_customizada: false, atualizado_em: new Date().toISOString() });
                if (sseService) sseService.notificar('clientes');
                return res.json({ ok: true, config_cobranca: null });
            }

            if (!Array.isArray(offsets) || offsets.length === 0 || !offsets.every(o => Number.isInteger(o)))
                return res.status(400).json({ erro: 'offsets deve ser uma lista de números inteiros' });

            const diaCustom = dia_vencimento_customizado != null ? parseInt(dia_vencimento_customizado) : null;
            if (diaCustom != null && (isNaN(diaCustom) || diaCustom < 1 || diaCustom > 31))
                return res.status(400).json({ erro: 'dia_vencimento_customizado inválido' });

            const config_cobranca = { dia_vencimento_customizado: diaCustom, offsets: [...offsets].sort((a, b) => a - b) };
            await ref.update({ config_cobranca, tem_config_customizada: true, atualizado_em: new Date().toISOString() });
            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true, config_cobranca });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // Dispara cobrança real (WhatsApp) pra UM cliente especifico agora.
    // Necessario pra clientes com dia de vencimento customizado, que nao
    // cabem em nenhum dos botoes fixos "Data 10/20/30" do painel manual.
    app.post('/api/clientes/:clienteId/cobrar-individual', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const clienteDoc = await firebaseDb.collection('clientes').doc(clienteId).get();
            if (!clienteDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cliente = { id: clienteDoc.id, ...clienteDoc.data() };
            // Texto montado pela MESMA funcao que a acao `cobrarAgora` da IA usa
            // para mostrar no resumo (issue #25). Fora do ciclo = 409, sem telefone = 400.
            const offset = req.body?.offset ?? 0;
            const m = await montarCobrancaIndividual(firebaseDb, cliente, offset);
            if (m.erro) return res.status(m.erro.status).json(m.erro.corpo);
            const { telLimpo, diaVenc, mensagemCompleta, segundaMensagem, temTitulo, tituloSgp } = m;
            // Opcional (a IA manda; o painel nao): o texto mudou desde que a pessoa viu? Nada sai.
            if (req.body?.texto_hash !== undefined && req.body.texto_hash !== m.textoHash) {
                return res.status(409).json({ erro: 'O texto da cobrança mudou desde que foi mostrado (título do SGP atualizou). Nada foi enviado: peça de novo.', codigo: 'texto_mudou' });
            }

            // Opcional (a IA manda `chave`; o botao nao): a tentativa e reservada em
            // log_cobrancas ANTES de enviar, numa transacao. Mesma chave de novo = 409,
            // nada sai (resposta perdida + repeticao nunca vira cobranca dupla).
            let reserva = null;
            if (req.body?.chave !== undefined) {
                const chave = req.body.chave;
                if (typeof chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(chave)) return res.status(400).json({ erro: 'chave invalida', codigo: 'chave_invalida' });
                reserva = firebaseDb.collection('log_cobrancas').doc(`individual-${chave}`);
                const nova = await firebaseDb.runTransaction(async (tx) => {
                    if ((await tx.get(reserva)).exists) return false;
                    tx.set(reserva, {
                        chave, cliente_id: clienteId, numero: telLimpo, nome: cliente.nome, data_vencimento: String(diaVenc),
                        data_envio: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0],
                        tipo: 'individual', origem: 'ia', status: 'enviando', criado_em: new Date().toISOString(),
                    });
                    return true;
                });
                if (!nova) return res.status(409).json({ erro: 'Esta cobrança já foi tentada (mesma chave): nada foi enviado de novo. Confira no histórico de cobranças.', codigo: 'ja_tentada' });
            }

            const resultado = await enviarMensagemSegura(ctx.client, telLimpo, mensagemCompleta);
            if (!resultado.sucesso) {
                if (reserva) await reserva.update({ status: 'falha', erro: String(resultado.erro || '').slice(0, 200) }).catch(e => console.error('⚠️ Erro ao fechar log_cobrancas (individual):', e.message));
                return res.status(502).json({ erro: resultado.erro || 'Falha ao enviar mensagem' });
            }


            let chavesEnviadas = false;
            if (segundaMensagem) {
                await new Promise(r => setTimeout(r, 3000));
                chavesEnviadas = Boolean((await enviarMensagemSegura(ctx.client, telLimpo, segundaMensagem)).sucesso);
            }

            const registro = {
                numero: resultado.numero, nome: cliente.nome, data_vencimento: String(diaVenc),
                data_envio: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0],
                tipo: 'individual', origem: reserva ? 'ia' : 'manual', mensagem: mensagemCompleta, enviado_em: new Date().toISOString(), status: 'enviado',
                com_titulo_sgp: Boolean(temTitulo), sgp_titulo_id: tituloSgp?.maisAntigo?.id || null, chaves_pix_enviadas: chavesEnviadas,
            };
            await (reserva ? reserva.update(registro) : firebaseDb.collection('log_cobrancas').add(registro))
                .catch(e => console.error('⚠️ Erro ao gravar log_cobrancas (individual):', e.message));

            res.json({ ok: true, comTituloSgp: Boolean(temTitulo), chavesEnviadas });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.delete('/api/bases/:baseId/clientes/:clienteId', async (req, res) => {
        try {
            const { clienteId } = req.params;
            const histSnap = await firebaseDb.collection('clientes').doc(clienteId).collection('historico_pagamentos').get();
            const batch = firebaseDb.batch();
            histSnap.docs.forEach(d => batch.delete(d.ref));
            batch.delete(firebaseDb.collection('clientes').doc(clienteId));
            await batch.commit();
            if (sseService) sseService.notificar('clientes');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    // ─────────────────────────────────────────────────────
    // CLIENTES RECENTES
    // ─────────────────────────────────────────────────────
    app.get('/api/clientes/recentes', async (req, res) => {
        // Teto no limite pedido: `?limite=100000` transformava um endpoint de
        // tela em leitura da colecao inteira, por requisicao.
        const limite = Math.min(Math.max(parseInt(req.query.limite) || 50, 1), 200);
        try {
            // Aqui havia `collection('clientes').get()` — a colecao INTEIRA lida
            // e ordenada em memoria a cada abertura da tela de boas-vindas, so
            // pra ficar com os 25 primeiros. Contra a regra numero 1 do projeto,
            // e o custo cresce com a base. `criado_em` e string ISO, entao a
            // ordem lexicografica e a cronologica, e orderBy de campo unico ja
            // vem indexado no Firestore (nao precisa de indice composto).
            // Efeito conhecido: documento SEM `criado_em` some da lista, porque
            // o Firestore nao devolve quem nao tem o campo do orderBy. Na
            // ordenacao antiga esses caiam no fim com string vazia e nunca
            // apareciam nos 25 primeiros — a tela mostra o mesmo de antes.
            const snap = await firebaseDb.collection('clientes')
                .orderBy('criado_em', 'desc')
                .limit(limite)
                .get();
            const basesSnap = await firebaseDb.collection('bases').get();
            const baseMap = {}; basesSnap.docs.forEach(d=>{baseMap[d.id]=d.data().nome;});
            const top = snap.docs.map(d=>({ id:d.id,...d.data(), base_nome:baseMap[String(d.data().base_id)]||null }));

            const comStatus = await Promise.all(top.map(async c => {
                const ciclo = getCicloAtual(parseInt(c.dia_vencimento)||10);
                let hist = {};
                try {
                    const hDoc = await firebaseDb.collection('clientes').doc(c.id)
                        .collection('historico_pagamentos').doc(ciclo.docId).get().catch(()=>null);
                    if (hDoc?.exists) hist[ciclo.docId] = hDoc.data();
                } catch(_) {}
                return {
                    ...c,
                    status_calculado: calcularStatusCliente(c, hist),
                    mes_referencia: ciclo.chave,
                };
            }));
            res.json(comStatus);
        } catch(e) { falhou(res, e, 'clientes'); }
    });
};