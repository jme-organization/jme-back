// routes/cobranca.js
const { getCicloAtual, estaCancelado } = require('../services/statusService');
const { TIPOS_VALIDOS, TIPO_LABEL } = require('../services/tipoCobranca');
const { comTimeout, enviarMensagemSegura } = require('../services/whatsappService');
const { gerarMensagemPromessaQuebrada } = require('../services/mensagemService');
const { resolverClienteDaPromessa, normalizarDataPromessa } = require('../services/promessaService');
const { tituloParaCobranca } = require('../services/sgpSyncService');

const { falhou } = require('../helpers/erroHttp');
const pagina = require('../helpers/paginaCursor');
const baixaManual = require('../services/baixaManual');
const efi = require('../services/efi');
const bloqueio = require('../services/bloqueioService');
module.exports = function setupCobrancaRoutes(app, ctx) {
    const {
        db: firebaseDb, banco, ADMINISTRADORES,
        dispararCobrancaReal,
        verificarPromessasVencidas, sseService
    } = ctx;
    // Avisa o painel (SSE) depois que a escrita ja commitou. Nunca lanca: a
    // resposta da rota nao pode falhar por causa do aviso.
    function avisarPainel(...recursos) {
        try { if (sseService) recursos.forEach(r => sseService.notificar(r)); } catch (_) { /* aviso e best-effort */ }
    }
    // client e botIniciadoEm sao getters em ctx (mudam quando o WhatsApp
    // reconecta) — nunca desestruturar, sempre acessar via ctx.client /
    // ctx.botIniciadoEm, senao fica congelado no valor de quando as rotas
    // foram registradas (undefined, ja que isso roda antes do WhatsApp conectar)

    // ─────────────────────────────────────────────────────
    // COBRANÇA MANUAL
    // ─────────────────────────────────────────────────────
    // Trava em memória contra disparo duplicado (duplo-clique, duas abas)
    const disparosEmAndamento = new Set();

    app.post('/api/cobrar/manual', async (req, res) => {
        const { data, tipo } = req.body || {};
        if (!['10','20','30'].includes(data)) return res.status(400).json({ erro: 'data inválida' });
        if (tipo && !TIPOS_VALIDOS.includes(tipo))
            return res.status(400).json({ erro: 'tipo inválido' });

        const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
        const tipoVerif = tipo || 'auto';
        const { forcar } = req.body || {};

        // Recusa antes de responder ok:true. O gate real esta no wrapper do
        // index.js, mas ali o disparo ja roda em setTimeout depois da resposta —
        // sem esta checagem o painel diria "Disparo iniciado" e o erro morreria
        // no log_bot, onde ninguem olha.
        if (!ctx.botAtivo) {
            return res.status(409).json({ ok: false, botDesligado: true, aviso: 'Bot está desligado no painel. Ligue o bot para disparar cobrança em lote.' });
        }

        const chaveDisparo = `${data}_${tipoVerif}`;
        if (disparosEmAndamento.has(chaveDisparo)) {
            return res.json({ ok: false, jaDisparado: true, aviso: `Cobrança ${tipoVerif} da data ${data} já está em andamento.` });
        }

        if (!forcar) {
            const jaFeitoSnap = await firebaseDb.collection('log_cobrancas')
                .where('data_vencimento','==',data).where('data_envio','==',hoje).where('tipo','==',tipoVerif).limit(1).get();
            if (!jaFeitoSnap.empty) return res.json({ ok: false, jaDisparado: true, aviso: `Cobrança ${tipoVerif} da data ${data} já foi disparada hoje.` });
        }

        disparosEmAndamento.add(chaveDisparo);
        const logRef = await firebaseDb.collection('log_bot').add({ numero: 'sistema', direcao: 'decisao', tipo: 'disparo_manual', conteudo: JSON.stringify({ data, tipo: tipoVerif, iniciadoPor: 'painel' }), criado_em: new Date().toISOString() });
        res.json({ ok: true, mensagem: 'Disparo iniciado', logId: logRef.id });

        setTimeout(async () => {
            try {
                const total = await ctx.dispararCobrancaReal(data, tipo || null, !!forcar);
                await logRef.update({ conteudo: JSON.stringify({ data, tipo: tipoVerif, total, status: 'concluido' }) });
                for (const adm of ADMINISTRADORES) await comTimeout(ctx.client.sendMessage(adm, `🖥️ *DISPARO MANUAL*\n📋 Data ${data} — ${TIPO_LABEL[tipo]||'automático'}\n📨 ${total} mensagens`), 30000, 'aviso-disparo-manual').catch(() => {});
            } catch (e) { await logRef.update({ conteudo: JSON.stringify({ erro: e.message, status: 'erro' }) }); }
            finally { disparosEmAndamento.delete(chaveDisparo); }
        }, 100);
    });

    app.get('/api/cobrar/agenda', async (req, res) => {
        try {
            const agora = new Date();
            const mes = agora.getMonth() + 1, ano = agora.getFullYear(), dia = agora.getDate();
            const inicioMes = `${ano}-${String(mes).padStart(2,'0')}-01`;
            const fimMes    = `${ano}-${String(mes).padStart(2,'0')}-31`;
            const logsSnap  = await firebaseDb.collection('log_cobrancas').where('data_envio','>=',inicioMes).where('data_envio','<=',fimMes).get();
            const agenda = {};
            logsSnap.docs.forEach(doc => {
                const c = doc.data();
                const diaLog = parseInt(c.data_envio.split('-')[2]);
                if (!agenda[diaLog]) agenda[diaLog] = [];
                const ex = agenda[diaLog].find(e => e.data === c.data_vencimento && e.tipo === (c.tipo||'auto'));
                if (ex) ex.clientes++; else agenda[diaLog].push({ data: c.data_vencimento, tipo: c.tipo||'auto', clientes: 1, status: 'realizado' });
            });
            const pendDoc = await firebaseDb.collection('config').doc('cobranca_adiada').get();
            const pendencia = pendDoc.exists ? pendDoc.data().valor : null;
            if (pendencia?.dia && pendencia.mes === mes && pendencia.ano === ano) {
                if (!agenda[pendencia.dia]) agenda[pendencia.dia] = [];
                pendencia.entradas?.forEach(e => {
                    if (!agenda[pendencia.dia].some(x => x.data===e.data && x.tipo===e.tipo && x.status==='realizado'))
                        agenda[pendencia.dia].push({ data: e.data, tipo: e.tipo, clientes: e.clientes||0, status: 'pendente', motivo: pendencia.motivoBloqueio });
                });
            }
            res.json({ agenda, diaAtual: dia, mes, ano, pendencia });
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    // ─────────────────────────────────────────────────────
    // PROMESSAS
    // ─────────────────────────────────────────────────────
    app.get('/api/promessas', async (req, res) => {
        try {
            const { status } = req.query;
            let q = firebaseDb.collection('promessas');
            if (status && status !== 'todos') q = q.where('status','==',status);
            const snap = await q.orderBy('criado_em','desc').limit(200).get();

            // Cache por requisicao. A resolucao do cliente agora passa por
            // telefone E nome, e as bases se repetem muito entre promessas —
            // sem isso sao ate 200 idas ao Firestore por cliente e outras 200
            // por base, na abertura de uma tela.
            const cacheBase = new Map();

            const promessas = await Promise.all(snap.docs.map(async doc => {
                const p = { id: doc.id, ...doc.data() };

                // O painel precisa saber DE QUEM e a promessa antes de deixar o
                // dono clicar em avisar: nome que casa com varios clientes nao
                // resolve, e a tela tem que dizer isso em vez de cobrar o errado.
                const resolucao = await resolverClienteDaPromessa(firebaseDb, p).catch(() => null);
                const cli = resolucao?.cliente || null;

                p.cliente = cli
                    ? { id: cli.id, nome: cli.nome, status: cli.status || 'pendente', via: resolucao.via }
                    : null;
                p.cliente_erro = resolucao?.erro || null;

                if (cli) {
                    p.dia_vencimento = cli.dia_vencimento;
                    if (cli.base_id && typeof cli.base_id === 'string') {
                        if (!cacheBase.has(cli.base_id)) {
                            const baseDoc = await firebaseDb.collection('bases').doc(cli.base_id).get().catch(() => null);
                            cacheBase.set(cli.base_id, baseDoc?.exists ? baseDoc.data().nome : null);
                        }
                        p.base_nome = cacheBase.get(cli.base_id);
                    }
                }
                return p;
            }));
            const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate() - 7);
            const filtradas = (!status || status === 'todos')
                ? promessas.filter(p => p.status === 'pendente' || new Date(p.criado_em) >= seteDiasAtras)
                : promessas;
            res.json(filtradas);
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    // Promessa paga — producao x Efi (#55). Cliente SEM carne Efi e pedido SEM
    // efi_parcela roda o codigo de producao (origin/main) sem mudanca nenhuma.
    // So cliente Efi, ou pedido com efi_parcela, passa pela funcao comum.
    async function promessaVaiPelaEfi(id, corpo) {
        const ep = corpo ? corpo.efi_parcela : undefined;
        if (ep !== undefined && ep !== null) return true;
        const pDoc = await firebaseDb.collection('promessas').doc(id).get();
        if (!pDoc.exists) return false;   // o codigo de producao responde o 404
        const { cliente } = await resolverClienteDaPromessa(firebaseDb, { id: pDoc.id, ...pDoc.data() });
        return Boolean(cliente) && cliente.carne_origem === 'efi';
    }

    app.post('/api/promessas/:id/pago', async (req, res) => {
        let pelaEfi;
        try { pelaEfi = await promessaVaiPelaEfi(req.params.id, req.body); } catch (e) { return falhou(res, e, 'cobranca'); }
        return pelaEfi ? promessaPagaPelaEfi(req, res) : legadoPromessaPaga(req, res);
    });

    // Codigo de producao (origin/main), sem mudanca. Cliente sem carne Efi.
    async function legadoPromessaPaga(req, res) {
        try {
            const { id } = req.params;
            const pRef = firebaseDb.collection('promessas').doc(id);
            const pDoc = await pRef.get();
            if (!pDoc.exists) return res.status(404).json({ erro: 'Promessa não encontrada' });
            const promessa = { id: pDoc.id, ...pDoc.data() };
            await pRef.update({ status: 'pago', pago_em: new Date().toISOString(), cobranca_em_voo_em: null });
            {
                // Era `buscarClientePorNome(nome)[0]` — busca por PREFIXO, entao
                // um nome ambiguo dava baixa no cliente errado. A resolucao
                // segura tenta cliente_id, depois telefone, e so aceita nome que
                // casa em um cliente so.
                const { cliente: cli } = await resolverClienteDaPromessa(firebaseDb, promessa);
                if (cli) {
                    // Cancelado: registra o pagamento, mas nao sai de 'cancelado'.
                    if (!estaCancelado(cli)) await firebaseDb.collection('clientes').doc(cli.id).update({ status: 'pago', atualizado_em: new Date().toISOString() });
                    const ciclo = getCicloAtual(parseInt(cli.dia_vencimento));
                    await firebaseDb.collection('clientes').doc(cli.id).collection('historico_pagamentos').doc(ciclo.docId)
                        .set({ referencia: ciclo.chave, status: 'pago', forma_pagamento: 'Promessa', pago_em: new Date().toISOString(), data_vencimento: cli.dia_vencimento||10 }, { merge: true });
                }
            }
            avisarPainel('promessas', 'clientes');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'cobranca'); }
    }

    // Cliente Efi, ou pedido com efi_parcela: pela funcao comum.
    async function promessaPagaPelaEfi(req, res) {
        try {
            const { id } = req.params;
            const { efi_parcela } = req.body || {};
            const pRef = firebaseDb.collection('promessas').doc(id);
            const pDoc = await pRef.get();
            if (!pDoc.exists) return res.status(404).json({ erro: 'Promessa não encontrada' });
            const promessa = { id: pDoc.id, ...pDoc.data() };

            // Era `buscarClientePorNome(nome)[0]` — busca por PREFIXO, entao
            // um nome ambiguo dava baixa no cliente errado. A resolucao
            // segura tenta cliente_id, depois telefone, e so aceita nome que
            // casa em um cliente so.
            const { cliente: cli } = await resolverClienteDaPromessa(firebaseDb, promessa);
            const efiPedida = efi_parcela !== undefined && efi_parcela !== null;
            const ciclo = cli ? getCicloAtual(parseInt(cli.dia_vencimento)) : null;
            // Parcela da Efi so quando o painel manda, e conferida antes de escrever.
            const conf = efiPedida
                ? await baixaManual.conferirParcela(firebaseDb, { clienteId: cli?.id, cicloId: ciclo?.docId, efiParcela: efi_parcela })
                : null;

            await pRef.update({ status: 'pago', pago_em: new Date().toISOString(), cobranca_em_voo_em: null });
            let baixaRes = null;
            let efiResultado;
            if (cli) {
                // Pelo ciclo atual do cliente (o que a rota sempre pagou), pela funcao comum.
                const valorReais = baixaManual.valorPlanoReais(cli);
                baixaRes = await baixaManual.aplicar(firebaseDb, {
                    clienteId: cli.id,
                    cicloId: ciclo.docId,
                    forma: 'Promessa',
                    valorCentavos: conf?.valorCentavos ?? (valorReais !== null ? valorReais * 100 : null),
                    referencia: `manual:promessa:${promessa.id}`,
                    ehCicloStatus: true,
                    forcarStatus: true,
                    // Comportamento de antes (origin/main): a promessa paga nao entrava
                    // no caixa do dia e so fechava ESTA promessa (ja feito acima).
                    gravarCaixa: false,
                    fecharPromessas: false,
                    // Baixa do dono em cima de registro que nao e da Efi nao e dobro.
                    alertarDobro: conf ? true : 'so_contra_efi',
                });
                // Ciclo ja quitado (pago/isento): a funcao comum nao escreve, mas a
                // rota sempre tirou o cliente de 'promessa'. Sem isso ele ficava
                // preso em 'promessa' e a cobranca pulava ele pra sempre.
                if (baixaRes.resultado !== 'aplicado') {
                    await baixaManual.tirarDePromessaSeQuitado(firebaseDb, { clienteId: cli.id, cicloId: ciclo.docId });
                }
                if (conf) efiResultado = await baixaManual.liquidarParcelaNaEfi(firebaseDb, ctx.efi || efi, { clienteId: cli.id, cicloId: ciclo.docId, conf });
            }
            // Status do cliente como ficou: o painel sincroniza o formulario com ele.
            let statusCliente;
            if (cli) {
                const depois = await firebaseDb.collection('clientes').doc(cli.id).get();
                statusCliente = depois.exists ? (depois.data().status ?? null) : null;
            }
            avisarPainel('promessas', 'clientes');
            res.json({
                ok: true,
                ...(baixaRes ? { resultado: baixaRes.resultado, status_cliente: statusCliente } : {}),
                ...(efiResultado ? { efi: efiResultado } : {}),
            });
        } catch (e) {
            if (e instanceof baixaManual.ErroBaixaManual) return res.status(e.status).json(e.corpo);
            falhou(res, e, 'cobranca');
        }
    }

    app.post('/api/promessas/:id/cancelar', async (req, res) => {
        try {
            const { id } = req.params;
            const pRef = firebaseDb.collection('promessas').doc(id);
            const pDoc = await pRef.get();
            if (!pDoc.exists) return res.status(404).json({ erro: 'Promessa não encontrada' });
            const promessa = { id: pDoc.id, ...pDoc.data() };
            await pRef.update({ status: 'cancelada', cancelada_em: new Date().toISOString(), cobranca_em_voo_em: null });
            {
                const { cliente: cli } = await resolverClienteDaPromessa(firebaseDb, promessa);
                if (cli) {
                    const cDoc = await firebaseDb.collection('clientes').doc(cli.id).get();
                    if (cDoc.exists && cDoc.data().status === 'promessa')
                        await firebaseDb.collection('clientes').doc(cli.id).update({ status: 'pendente', atualizado_em: new Date().toISOString() });
                }
            }
            avisarPainel('promessas', 'clientes');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    // Avisa o cliente que a promessa dele passou da data combinada.
    //
    // Nunca dispara sozinho: o dono confere se o cliente pagou (dar baixa no SGP
    // nao prova pagamento — as vezes ele da baixa so pra tirar a suspensao de
    // quem nao pagou) e so entao clica. Pode avisar de novo quantas vezes quiser.
    app.post('/api/promessas/:id/cobrar', async (req, res) => {
        const { id } = req.params;
        const pRef = firebaseDb.collection('promessas').doc(id);
        let reservado = false;

        try {
            // O freio do painel vale aqui tambem. `cobrar-individual` e livre de
            // proposito (clique deliberado num cliente), mas ali o dono esta na
            // ficha do cliente; aqui ele esta numa lista e pode disparar varios
            // seguidos, entao o bot desligado precisa dizer nao.
            if (!ctx.botAtivo) {
                return res.status(409).json({ erro: 'Bot está desligado no painel. Ligue o bot para avisar.' });
            }

            // ── Reserva atomica ─────────────────────────────────────────────
            // Avisar, Pagou e Cancelar leem e escrevem a mesma promessa. Sem
            // transacao, dois cliques (duplo-clique, duas abas) mandam duas
            // mensagens, e um aviso pode sair DEPOIS de alguem ter marcado a
            // promessa como paga. A transacao resolve as duas coisas: confere o
            // status e crava a reserva na mesma operacao.
            const AVISO_EM_VOO_MS = 60 * 1000;
            const promessa = await firebaseDb.runTransaction(async (tx) => {
                const doc = await tx.get(pRef);
                if (!doc.exists) { const e = new Error('Promessa não encontrada'); e.http = 404; throw e; }
                const p = doc.data();

                if (p.status !== 'vencida') {
                    const e = new Error(`Só dá pra avisar promessa vencida (esta está "${p.status || 'pendente'}").`);
                    e.http = 409; throw e;
                }
                const emVoo = p.cobranca_em_voo_em ? Date.now() - new Date(p.cobranca_em_voo_em).getTime() : Infinity;
                if (emVoo < AVISO_EM_VOO_MS) {
                    const e = new Error('Já existe um aviso sendo enviado para esta promessa agora. Espere um instante.');
                    e.http = 409; throw e;
                }

                tx.update(pRef, { cobranca_em_voo_em: new Date().toISOString() });
                return { id: doc.id, ...p };
            });
            reservado = true;

            // ── Quem e o cliente ────────────────────────────────────────────
            const { cliente, via, erro, candidatos } = await resolverClienteDaPromessa(firebaseDb, promessa);
            if (!cliente) return res.status(409).json({ erro, candidatos: candidatos || null });

            // O painel manda de volta o cliente que MOSTROU na confirmacao. Se
            // nao for o mesmo que o servidor resolve agora, alguem mexeu na base
            // entre a listagem e o clique — recusa em vez de cobrar outro.
            const confirmado = req.body?.cliente_id;
            if (confirmado && confirmado !== cliente.id) {
                return res.status(409).json({
                    erro: 'O cliente desta promessa mudou desde que a tela carregou. Recarregue a lista e tente de novo.',
                    cliente: { id: cliente.id, nome: cliente.nome },
                });
            }

            const tel = (Array.isArray(cliente.telefones) ? cliente.telefones[0] : cliente.telefone)
                || (promessa.numero ? promessa.numero.replace('@c.us', '') : null);
            if (!tel) return res.status(400).json({ erro: `${cliente.nome} não tem telefone cadastrado.` });
            let telLimpo = String(tel).replace(/\D/g, '');
            if (!telLimpo.startsWith('55')) telLimpo = '55' + telLimpo;

            // ── Registra a TENTATIVA antes de enviar ────────────────────────
            // Se o WhatsApp entregar e a gravacao seguinte falhar, sem este
            // registro o painel mostra "nunca avisado" e o proximo clique
            // duplica o contato com o cliente. A linha nasce 'enviando' e vira
            // 'enviado' ou 'falha' depois.
            const dataPromessaNorm = normalizarDataPromessa(promessa.data_promessa);
            const logRef = await firebaseDb.collection('log_cobrancas').add({
                numero: telLimpo, nome: cliente.nome,
                data_vencimento: String(cliente.dia_vencimento || 10),
                data_envio: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0],
                tipo: 'promessa_quebrada', origem: 'manual',
                promessa_id: promessa.id, cliente_id: cliente.id, cliente_via: via,
                data_promessa: dataPromessaNorm,
                status: 'enviando', criado_em: new Date().toISOString(),
            });

            const tituloSgp = await tituloParaCobranca(firebaseDb, cliente.id).catch(() => null);
            const { mensagemCompleta, segundaMensagem, temTitulo } =
                gerarMensagemPromessaQuebrada(cliente.nome, dataPromessaNorm, tituloSgp);

            const resultado = await enviarMensagemSegura(ctx.client, telLimpo, mensagemCompleta);
            if (!resultado.sucesso) {
                await logRef.update({ status: 'falha', erro: resultado.erro || 'desconhecido', enviado_em: new Date().toISOString() }).catch(() => {});
                return res.status(502).json({ erro: resultado.erro || 'Falha ao enviar mensagem' });
            }

            let chavesEnviadas = false, erroSegunda = null;
            if (segundaMensagem) {
                await new Promise(r => setTimeout(r, 3000));
                const r2 = await enviarMensagemSegura(ctx.client, telLimpo, segundaMensagem);
                chavesEnviadas = Boolean(r2.sucesso);
                if (!r2.sucesso) erroSegunda = r2.erro || 'falha na segunda mensagem';
            }

            // ── Depois do envio ─────────────────────────────────────────────
            // A promessa continua 'vencida': ela so sai da lista do dono quando
            // ele clicar em Pagou ou Cancelar. `cobrado_em` e o campo que ja
            // existia no documento e nunca tinha sido usado (vazio em 56 de 56).
            await pRef.update({
                cobrado_em: new Date().toISOString(),
                cobrado_por: 'painel',
                cobrado_vezes: (promessa.cobrado_vezes || 0) + 1,
                cliente_id: cliente.id,
                cobranca_em_voo_em: null,
            }).catch(e => console.error('⚠️ Erro ao gravar cobrado_em na promessa:', e.message));
            reservado = false;

            // O cliente volta pro fluxo normal do robo — mas so ele, e so se
            // ainda estiver segurado pela promessa.
            if (cliente.status === 'promessa') {
                await firebaseDb.collection('clientes').doc(cliente.id)
                    .update({ status: 'pendente', atualizado_em: new Date().toISOString() })
                    .catch(e => console.error('⚠️ Erro ao devolver cliente pra pendente:', e.message));
            }

            await logRef.update({
                status: 'enviado', enviado_em: new Date().toISOString(),
                mensagem: mensagemCompleta, com_titulo_sgp: Boolean(temTitulo),
                sgp_titulo_id: tituloSgp?.maisAntigo?.id || null,
                chaves_pix_enviadas: chavesEnviadas, erro_segunda_mensagem: erroSegunda,
            }).catch(e => console.error('⚠️ Erro ao fechar log_cobrancas (promessa):', e.message));

            if (sseService) { sseService.notificar('promessas'); sseService.notificar('clientes'); }
            res.json({ ok: true, cliente: { id: cliente.id, nome: cliente.nome, via }, comTituloSgp: Boolean(temTitulo), chavesEnviadas });

        } catch (e) {
            if (e.http) return res.status(e.http).json({ erro: e.message });
            falhou(res, e, 'cobranca');
        } finally {
            // Solta a reserva quando a rota saiu no meio (cliente nao resolvido,
            // sem telefone, falha no envio). Sem isso a promessa ficaria travada
            // por 60s a cada tentativa frustrada.
            if (reservado) await pRef.update({ cobranca_em_voo_em: null }).catch(() => {});
        }
    });

    app.post('/api/promessas', async (req, res) => {
        try {
            const { nome, numero, data_promessa, cliente_id } = req.body;
            if (!data_promessa) return res.status(400).json({ erro: 'data_promessa obrigatória' });
            // Cliente com a conexao bloqueada: a promessa vai liberar a internet ate a
            // data, entao a data tem que ser real e perto (hoje ate hoje + N dias).
            let bloqueados = [];
            let dataBloqueio = null;
            if (typeof cliente_id === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(cliente_id)) {
                try { bloqueados = await bloqueio.ativosDaCobranca(firebaseDb, cliente_id); }
                catch (e) {
                    console.error('⚠️ promessa: nao consegui conferir o bloqueio do cliente:', e?.message || e);
                    return res.status(503).json({ ok: false, codigo: 'bloqueio_indisponivel', erro: 'Não consegui conferir se este cliente está com a conexão bloqueada. Nada foi gravado — tente de novo.' });
                }
                if (bloqueados.length) {
                    dataBloqueio = bloqueio.dataPromessaValida(data_promessa);
                    if (!dataBloqueio) {
                        return res.status(400).json({ ok: false, codigo: 'data_promessa_invalida', erro: `Este cliente está com a conexão bloqueada: a data da promessa tem que ser de hoje até ${process.env.BLOQUEIO_PROMESSA_MAX_DIAS || 30} dias. Nada foi gravado.` });
                    }
                    // Retry do mesmo pedido (rede caiu na resposta): devolve a promessa de antes.
                    const ja = await firebaseDb.collection('promessas').where('cliente_id', '==', cliente_id).where('status', '==', 'pendente').limit(20).get().catch(() => null);
                    const recente = ja?.docs.find((d) => {
                        const p = d.data() || {};
                        return normalizarDataPromessa(p.data_promessa) === dataBloqueio && Date.now() - Date.parse(p.criado_em || 0) < 10 * 60 * 1000;
                    });
                    if (recente) {
                        bloqueio.promessaEmSegundoPlano(firebaseDb, { clienteId: cliente_id, dataPromessa: dataBloqueio, quem: { id: req.ator?.id ?? null, nome: req.ator?.nome || null } });
                        return res.json({ ok: true, id: recente.id, repetida: true, desbloqueio: 'pendente' });
                    }
                }
            }
            const numWpp = numero ? (numero.replace(/\D/g,'').replace(/^0/,'55') + '@c.us') : null;
            // `cliente_id` era lido do body e DESCARTADO: as 56 promessas do
            // banco nao tem o campo, e toda rota de promessa re-descobria o
            // cliente por nome — busca por prefixo, onde "Marine de Andrade"
            // casa com "Marine de Andrade Costa" e "Maria" casaria com varias.
            const clienteVinculado = cliente_id || (nome ? (await banco.buscarClientePorNome(nome))?.[0]?.id : null) || null;
            const pRef = await firebaseDb.collection('promessas').add({ numero: numWpp||null, nome: nome||null, data_promessa, cliente_id: clienteVinculado, status: 'pendente', criado_em: new Date().toISOString() });
            const cliId = cliente_id || (nome ? (await banco.buscarClientePorNome(nome))?.[0]?.id : null);
            if (cliId) {
                const cDoc = await firebaseDb.collection('clientes').doc(cliId).get();
                if (cDoc.exists && cDoc.data().status === 'pendente')
                    await firebaseDb.collection('clientes').doc(cliId).update({ status: 'promessa', atualizado_em: new Date().toISOString() });
            }
            // Bloqueio de verdade (fatia 1): so com `cliente_id` EXPLICITO (nunca pelo
            // nome, que casa por prefixo). Roda em segundo plano; a rota responde ja.
            if (bloqueados.length) {
                bloqueio.promessaEmSegundoPlano(firebaseDb, {
                    clienteId: String(cliente_id), dataPromessa: dataBloqueio, quem: { id: req.ator?.id ?? null, nome: req.ator?.nome || null },
                });
            }
            avisarPainel('promessas', 'clientes');
            res.json(bloqueados.length ? { ok: true, id: pRef.id, desbloqueio: 'pendente' } : { ok: true, id: pRef.id });
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    // Respondia ok:true sem await: a funcao podia estourar depois da resposta e
    // o painel nunca ficava sabendo. Agora espera e devolve quantas venceram.
    app.post('/api/promessas/verificar', async (req, res) => {
        try {
            const vencidas = await verificarPromessasVencidas?.();
            res.json({ ok: true, vencidas: vencidas || 0 });
        }
        catch (e) { falhou(res, e, 'cobranca'); }
    });

    app.delete('/api/promessas/:id', async (req, res) => {
        try { await firebaseDb.collection('promessas').doc(req.params.id).delete(); avisarPainel('promessas'); res.json({ ok: true }); }
        catch (e) { falhou(res, e, 'cobranca'); }
    });

    // ─────────────────────────────────────────────────────
    // CARNÊ
    // ─────────────────────────────────────────────────────
    app.get('/api/carne', async (req, res) => {
        try {
            let q = firebaseDb.collection('carne_solicitacoes');
            if (req.query.status) q = q.where('status','==',req.query.status);
            // Teto de 200 + cursor (helpers/paginaCursor.js). Hoje sao ~23 docs.
            const { docs, proximoCursor } = await pagina.lerPagina(firebaseDb, 'carne_solicitacoes', q.orderBy('solicitado_em','desc'), req, '/api/carne');
            const sols = await Promise.all(docs.map(async d => {
                const s = { id:d.id,...d.data() };
                if (s.cliente_id) { const c=await firebaseDb.collection('clientes').doc(s.cliente_id).get(); if(c.exists){const cd=c.data();s.dia_vencimento=cd.dia_vencimento;s.plano=cd.plano;s.telefone_cadastro=Array.isArray(cd.telefones) ? cd.telefones[0] : cd.telefone;} }
                return s;
            }));
            pagina.responder(req, res, sols, proximoCursor);
        } catch (e) {
            if (e instanceof pagina.CursorInvalido) return res.status(400).json({ erro: e.message });
            falhou(res, e, 'cobranca');
        }
    });

    app.post('/api/carne', async (req, res) => {
        const { cliente_id, nome, numero, endereco, observacao } = req.body;
        if (!nome && !cliente_id) return res.status(400).json({ erro: 'nome ou cliente_id obrigatório' });
        try {
            let dc = {};
            if (cliente_id) { const d=await firebaseDb.collection('clientes').doc(cliente_id).get(); if(d.exists) dc=d.data(); const ant=await firebaseDb.collection('carne_solicitacoes').where('cliente_id','==',cliente_id).where('status','==','solicitado').get(); const batch=firebaseDb.batch(); ant.docs.forEach(d=>batch.delete(d.ref)); await batch.commit(); }
            const solRef = await firebaseDb.collection('carne_solicitacoes').add({ cliente_id:cliente_id||null, numero:numero||dc.telefone||null, nome:nome||dc.nome, endereco:endereco||dc.endereco||null, observacao:observacao||null, origem:'painel', status:'solicitado', solicitado_em:new Date().toISOString() });
            for (const adm of ADMINISTRADORES) await comTimeout(ctx.client.sendMessage(adm,`📋 *CARNÊ (painel)*\n👤 ${nome||dc.nome||'?'}\n📍 ${endereco||dc.endereco||'?'}`), 30000, 'aviso-carne').catch(()=>{});
            res.json({ ok: true, id: solRef.id });
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    app.post('/api/carne/:id/imprimir', async (req, res) => {
        try { await firebaseDb.collection('carne_solicitacoes').doc(req.params.id).update({ status:'impresso', impresso_em:new Date().toISOString() }); res.json({ ok: true }); }
        catch (e) { falhou(res, e, 'cobranca'); }
    });

    app.post('/api/carne/:id/entregar', async (req, res) => {
        try {
            const sRef = firebaseDb.collection('carne_solicitacoes').doc(req.params.id);
            const sDoc = await sRef.get();
            if (!sDoc.exists) return res.status(404).json({ erro: 'Não encontrado' });
            const sol = sDoc.data();
            await sRef.update({ status:'entregue', entregue_em:new Date().toISOString() });
            if (ctx.sseService) ctx.sseService.notificar('carne');
            if (ctx.botIniciadoEm && sol.numero) await comTimeout(ctx.client.sendMessage(sol.numero,`🤖 *Assistente JMENET*\n\nSeu carnê físico está pronto! 📋`), 30000, 'carne-pronto').catch(()=>{});
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'cobranca'); }
    });

    app.delete('/api/carne/:id', async (req, res) => {
        try { await firebaseDb.collection('carne_solicitacoes').doc(req.params.id).delete(); res.json({ ok: true }); }
        catch (e) { falhou(res, e, 'cobranca'); }
    });
};