// routes/cadastro.js
// =====================================================
// Cadastro proprio, fatia A1 (plano .specs/planos/cliente-e-contrato.md):
// ficha pelo nosso banco (`cad_*`), status do contrato com motivo e historico,
// cancelamento com as opcoes do dono, ponte minima com o SGP, divergencias,
// "Aplicar no SGP" e recolhimentos.
//
// Desligado por padrao: `CADASTRO_PROPRIO_ENABLED` diferente de 'true' = 503 em
// todo /api/cadastro. A ponte tem flag propria (`PONTE_SGP_STATUS`).
// Permissao, POP do contrato e auditoria (intencao antes) ficam na porta:
// config/permissoesRotas.js + middleware/permissao.js. Rota fina: a regra mora
// em services/cadastro/*.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const M = require('../services/cadastro/modelo');
const { criarCadastro, ErroCadastro } = require('../services/cadastro/contratos');
const { criarNovoCliente } = require('../services/cadastro/novoCliente');
const divergencias = require('../services/cadastro/divergencias');
const aplicarSgp = require('../services/cadastro/aplicarSgp');
const redeJobs = require('../services/redeJobs');
const disjuntor = require('../services/disjuntorRede');
const escopo = require('../middleware/permissao');
const popRede = require('../services/popRede');
const OS = require('../services/atendimento/os');
const OC = require('../services/atendimento/ocorrencias');

module.exports = function setupCadastroRoutes(app, ctx) {
    const db = () => ctx.db;
    const subst = () => {
        const efi = require('../services/efi');
        const { criarFluxo } = require('../services/efi/carneFluxo');
        const { criarSubstituicao } = require('../services/efi/substituicao');
        const fluxo = criarFluxo({ db: ctx.db, efi, agora: () => Date.now() });
        return criarSubstituicao({ db: ctx.db, efi, fluxo, agora: () => Date.now() });
    };
    const cadastro = () => criarCadastro({ db: ctx.db, ponte: redeJobs, subst, disjuntor, sse: ctx.sseService });
    // Fatia A2: wizard de cliente/contrato novo. Efi e o fluxo do carne so sao
    // usados se o pedido trouxer `carne` (e o EFI_ENABLED estiver ligado).
    const novo = () => criarNovoCliente({
        db: ctx.db, efi: require('../services/efi'), criarFluxo: require('../services/efi/carneFluxo').criarFluxo, sse: ctx.sseService,
    });
    // Fatia A3: edicao por bloco (Dados, Contrato, dinheiro do contrato, Servico) e anotacoes.
    const edicao = () => require('../services/cadastro/edicao').criarEdicao({ db: ctx.db, sse: ctx.sseService });
    // Fatia A4: reajuste em lote (so dono/administrador; cada contrato pela edicao do bloco de dinheiro).
    const reajuste = () => require('../services/cadastro/reajuste').criarReajuste({ db: ctx.db, sse: ctx.sseService });
    // Sem `financeiro.ver`, o contrato sai sem valor nenhum (decisao do dono, rodada 2, item 17).
    const comDinheiro = (req, x) => (escopo.podeVerDinheiro(req) ? x : escopo.semDinheiro(x));
    const extra = (req) => ({ chave: req.body?.chave ?? null, ip: req.ip || null, acessoTotal: Boolean(req.acesso?.acessoTotal) });

    // Flag: tudo em /api/cadastro responde 503 enquanto o dono nao liga.
    app.use('/api/cadastro', (req, res, next) => {
        if (M.cadastroLigado()) return next();
        return res.status(503).json({ ok: false, erro: 'Cadastro proprio desligado (CADASTRO_PROPRIO_ENABLED)', codigo: 'cadastro_desligado' });
    });

    // Quem tem POP restrito so ve contrato/item dos POPs dele (pop_id no doc).
    async function recortar(req, itens) {
        if (escopo.filtroDePop(req) === null) return itens;
        const memo = new Map();
        const saida = [];
        for (const it of itens) {
            const k = String(it?.pop_id ?? '');
            if (!memo.has(k)) memo.set(k, k ? await popRede.popPorId(ctx.db, k) : null);
            if (escopo.popPermitido(req, memo.get(k))) saida.push(it);
        }
        return saida;
    }

    // Item de fila (pendencias_sgp, cad_recolhimentos) de outro POP = 404.
    async function itemForaDoPop(req, colecao, id) {
        if (escopo.filtroDePop(req) === null || !M.ID_SEGURO.test(String(id))) return false;
        const d = await ctx.db.collection(colecao).doc(String(id)).get();
        return d.exists && !(await recortar(req, [d.data()])).length;
    }

    const tratar = (res, e, contexto) => {
        if (e instanceof ErroCadastro) return res.status(e.status).json(e.corpo);
        return falhou(res, e, contexto);
    };

    /**
     * Revisao do PR #76, item 5: quem tem POP restrito so ve nome/id de cadastro
     * existente que tenha contrato num POP dele. O resto vira so `existe: true`.
     */
    async function recortarExistentes(req, lista = []) {
        // Revisao 2 do PR #76, item 3: `bloqueado` so dos cadastros visiveis.
        if (escopo.filtroDePop(req) === null) return { existe: lista.length > 0, existentes: lista, bloqueado: lista.some((e) => e.bloqueado_cadastro) };
        const visiveis = [];
        for (const e of lista) {
            if (!e.cliente_id || !M.ID_SEGURO.test(String(e.cliente_id))) continue;
            const snap = await ctx.db.collection(M.COLECOES.contratos).where('cliente_id', '==', String(e.cliente_id)).limit(20).get();
            if ((await recortar(req, snap.docs.map((d) => d.data()))).length) visiveis.push(e);
        }
        return { existe: lista.length > 0, existentes: visiveis, ocultos: lista.length - visiveis.length, bloqueado: visiveis.some((e) => e.bloqueado_cadastro) };
    }
    // Revisao do PR #81, item 6: o 409 `versao` devolve o registro atual; sem
    // `financeiro.ver` ele sai sem valor nenhum (como a ficha).
    const tratarEdicao = (req, res, e, contexto) => {
        if (e instanceof ErroCadastro && e.corpo?.atual && typeof e.corpo.atual === 'object' && !escopo.podeVerDinheiro(req)) {
            e.corpo.atual = escopo.semDinheiro(e.corpo.atual);
        }
        return tratarNovo(req, res, e, contexto);
    };
    // Revisao do PR #81, item 10: itens "Aplicar no SGP" de dinheiro (valor,
    // excecoes) sem `financeiro.ver`: sem campos e com a descricao mascarada.
    const ITENS_DE_DINHEIRO = ['valor', 'excecoes'];
    const itemVisivel = (req, item) => (item && ITENS_DE_DINHEIRO.includes(item.tipo) && !escopo.podeVerDinheiro(req)
        ? { ...item, campos: null, descricao: 'Mudanca de valor/excecao do contrato: detalhes so para quem ve o financeiro.', oculto: true }
        : item);
    // 409 de documento duplicado tambem recortado pelo POP.
    const tratarNovo = async (req, res, e, contexto) => {
        if (e instanceof ErroCadastro && Array.isArray(e.corpo?.existentes)) {
            try { Object.assign(e.corpo, await recortarExistentes(req, e.corpo.existentes)); } catch (_) { e.corpo.existentes = []; }
        }
        return tratar(res, e, contexto);
    };

    /**
     * Fatia E4: "agendar instalacao" no wizard (`instalacao`: true ou { prioridade?,
     * descricao?, tecnico_id?, auxiliares?, data?, janela?, hora? }). Com OS_ENABLED
     * desligada o campo e IGNORADO (o wizard responde como sempre). Ligada, o pedido
     * e conferido ANTES de criar o contrato (formato, permissao `os.despachar`,
     * atendimento ligado): recusa aqui = nada nasce.
     * Devolve null (sem pedido), { corpo } ou { status, corpo } (recusa).
     */
    function pedidoDeInstalacao(req) {
        const v = req.body?.instalacao;
        if (v === undefined || v === null || v === false || !OS.ligado()) return null;
        const corpo = v === true ? {} : v;
        const msg = OS.validarPedidoInstalacao(corpo);
        if (msg) return { status: 400, corpo: { ok: false, erro: msg, codigo: 'instalacao_invalida' } };
        if (!OC.ligado()) return { status: 503, corpo: { ok: false, erro: 'Atendimento novo desligado (ATENDIMENTO_V2_ENABLED): a OS de instalacao nao tem onde nascer', codigo: 'atendimento_desligado' } };
        if (!escopo.temPermissao(req.acesso, 'os.despachar')) return { status: 403, corpo: { ok: false, erro: 'Gerar OS de instalacao pede os.despachar: cadastre sem agendar e peca a quem despacha', codigo: 'instalacao_sem_permissao' } };
        return { corpo };
    }
    /**
     * Depois de o wizard criar (ou repetir) o contrato: ocorrencia + OS de
     * instalacao, com chave TIRADA da chave do wizard — reenviar o wizard devolve
     * a MESMA OS. Falha aqui nao desfaz o cadastro: a resposta diz o motivo e o
     * painel gera depois (POST /api/atendimento/contratos/:id/instalacao).
     */
    async function instalacaoDoWizard(req, r, corpo) {
        try {
            const { resolverAcesso } = require('../config/papeis');
            const pops = await escopo.carregarPopsConhecidos(ctx.db, req);
            const restrito = escopo.filtroDePop(req) !== null;
            const s = OS.criarOs({ db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId });
            const x = await s.gerarInstalacao(r.contrato_id, { ...corpo, chave: `w:${String(req.body.chave)}`.slice(0, 100) }, req.ator, {
                podePop: (pop) => !restrito || (pop !== null && escopo.popPermitido(req, pop)),
                acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop, pops),
            });
            return { ok: true, repetido: x.repetido, os: { id: x.os.id, numero: x.os.numero, status: x.os.status }, ocorrencia: x.ocorrencia, sobreposicao: x.sobreposicao };
        } catch (e) {
            if (e instanceof OC.ErroAtendimento) return { ok: false, status: e.status, codigo: e.corpo?.codigo ?? null, erro: e.corpo?.erro ?? null };
            console.error('⚠️ wizard (OS de instalacao):', e?.message);
            return { ok: false, status: 500, codigo: 'falhou', erro: 'Nao consegui gerar a OS de instalacao agora: gere pela ficha do contrato' };
        }
    }

    app.get('/api/cadastro/estado', (req, res) => {
        res.json({
            ok: true, ligado: M.cadastroLigado(), ponte_sgp_status: M.ponteLigada(),
            pops_registro_nosso: [...M.popsRegistroNosso()], status: M.STATUS, transicoes: M.TRANSICOES, ponte_status: M.PONTE_STATUS,
        });
    });

    // ── cliente/contrato novo (fatia A2) ──
    // Antes de /clientes/:id: rota estatica primeiro.
    app.get('/api/cadastro/clientes/verificar', async (req, res) => {
        try {
            const r = await novo().verificarDocumento(typeof req.query.doc === 'string' ? req.query.doc : '');
            const rec = await recortarExistentes(req, r.existentes);
            // Fatia A5: a lista negra barra pelo documento (o motivo nao sai daqui).
            res.json({ ok: true, ...r, ...rec, bloqueado: Boolean(rec.bloqueado || r.lista_negra) });
        } catch (e) { tratar(res, e, 'cadastro-verificar'); }
    });
    app.get('/api/cadastro/sugerir-login', async (req, res) => {
        try {
            const nome = typeof req.query.nome === 'string' ? req.query.nome.slice(0, 120) : '';
            const login = typeof req.query.login === 'string' ? req.query.login.trim().toLowerCase().slice(0, 64) : '';
            const n = novo();
            const r = await n.sugerirLogin(nome);
            const conferido = login ? { login, disponivel: !(await n.loginsOcupados((q) => q.get(), [login])).has(login) } : null;
            res.json({ ok: true, ...r, conferido });
        } catch (e) { tratar(res, e, 'cadastro-sugerir-login'); }
    });
    app.post('/api/cadastro/clientes/simular', async (req, res) => {
        try {
            const r = await novo().simular(req.body || {}, { acessoTotal: Boolean(req.acesso?.acessoTotal) });
            const { existentes } = await recortarExistentes(req, r.duplicados);
            res.json({ ...r, duplicados: existentes });
        } catch (e) { tratarNovo(req, res, e, 'cadastro-novo-simular'); }
    });
    app.post('/api/cadastro/clientes', async (req, res) => {
        try {
            const inst = pedidoDeInstalacao(req);
            if (inst?.status) return res.status(inst.status).json(inst.corpo);
            const r = await novo().criar(req.body || {}, req.ator, { podeEmitirCarne: escopo.temPermissao(req.acesso, 'carne.emitir'), acessoTotal: Boolean(req.acesso?.acessoTotal) });
            req.alvoAuditoria = { contrato_id: r.contrato_id, cad_cliente_id: r.cliente_id, cliente_id: r.cobranca?.cliente_id ?? null };
            if (inst) r.instalacao = await instalacaoDoWizard(req, r, inst.corpo);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratarNovo(req, res, e, 'cadastro-novo'); }
    });
    app.post('/api/cadastro/clientes/:id/contratos/simular', async (req, res) => {
        try { res.json(await novo().simular(req.body || {}, { clienteExistenteId: String(req.params.id), acessoTotal: Boolean(req.acesso?.acessoTotal) })); } catch (e) { tratarNovo(req, res, e, 'cadastro-novo-contrato-simular'); }
    });
    app.post('/api/cadastro/clientes/:id/contratos', async (req, res) => {
        try {
            const inst = pedidoDeInstalacao(req);
            if (inst?.status) return res.status(inst.status).json(inst.corpo);
            const r = await novo().criar(req.body || {}, req.ator, { clienteExistenteId: String(req.params.id), podeEmitirCarne: escopo.temPermissao(req.acesso, 'carne.emitir'), acessoTotal: Boolean(req.acesso?.acessoTotal) });
            req.alvoAuditoria = { contrato_id: r.contrato_id, cad_cliente_id: r.cliente_id, cliente_id: r.cobranca?.cliente_id ?? null };
            if (inst) r.instalacao = await instalacaoDoWizard(req, r, inst.corpo);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratarNovo(req, res, e, 'cadastro-novo-contrato'); }
    });

    // ── ficha ──
    app.get('/api/cadastro/clientes/:id', async (req, res) => {
        try {
            const f = await cadastro().ficha(String(req.params.id));
            if (!f) return res.status(404).json({ ok: false, erro: 'Cliente nao encontrado' });
            const contratos = await recortar(req, f.contratos);
            if (escopo.filtroDePop(req) !== null && !contratos.length) return res.status(404).json({ ok: false, erro: 'Cliente nao encontrado' });
            res.json({ ok: true, cliente: f.cliente, contratos: contratos.map((c) => comDinheiro(req, c)) });
        } catch (e) { tratar(res, e, 'cadastro-ficha'); }
    });
    app.get('/api/cadastro/contratos/:id', async (req, res) => {
        try {
            const c = await cadastro().lerContrato(String(req.params.id));
            if (!c) return res.status(404).json({ ok: false, erro: 'Contrato nao encontrado' });
            res.json({ ok: true, contrato: comDinheiro(req, c) });
        } catch (e) { tratar(res, e, 'cadastro-contrato'); }
    });
    app.get('/api/cadastro/contratos/:id/status', async (req, res) => {
        try {
            const h = await cadastro().historico(String(req.params.id), req.query.limite);
            if (!h) return res.status(404).json({ ok: false, erro: 'Contrato nao encontrado' });
            res.json({ ok: true, historico: h });
        } catch (e) { tratar(res, e, 'cadastro-historico'); }
    });

    // ── edicao por bloco (fatia A3): `versao` (409 com o atual) + `chave` ──
    app.patch('/api/cadastro/clientes/:id', async (req, res) => {
        try { res.json(await edicao().editarCliente(String(req.params.id), req.body || {}, req.ator, { acessoTotal: Boolean(req.acesso?.acessoTotal) })); } catch (e) { tratarEdicao(req, res, e, 'cadastro-editar-cliente'); }
    });
    app.get('/api/cadastro/clientes/:id/anotacoes', async (req, res) => {
        try {
            const r = await edicao().anotacoes(String(req.params.id), { limite: req.query.limite });
            if (!r) return res.status(404).json({ ok: false, erro: 'Cliente nao encontrado' });
            res.json({ ok: true, ...r });
        } catch (e) { tratar(res, e, 'cadastro-anotacoes'); }
    });
    app.post('/api/cadastro/clientes/:id/anotacoes', async (req, res) => {
        try {
            const r = await edicao().anotar(String(req.params.id), req.body || {}, req.ator);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'cadastro-anotar'); }
    });
    app.patch('/api/cadastro/contratos/:id', async (req, res) => {
        try { res.json(await edicao().editarContrato(String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratarEdicao(req, res, e, 'cadastro-editar-contrato'); }
    });
    app.post('/api/cadastro/contratos/:id/financeiro/simular', async (req, res) => {
        try { res.json(await edicao().simularFinanceiro(String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratarEdicao(req, res, e, 'cadastro-financeiro-simular'); }
    });
    app.patch('/api/cadastro/contratos/:id/financeiro', async (req, res) => {
        try { res.json(await edicao().editarFinanceiro(String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratarEdicao(req, res, e, 'cadastro-financeiro'); }
    });
    // ── reajuste em lote (fatia A4): previa, aplicar so os selecionados, relatorio ──
    app.post('/api/cadastro/reajustes/simular', async (req, res) => {
        try { res.json(await reajuste().simular(req.body || {}, { acessoTotal: Boolean(req.acesso?.acessoTotal) })); } catch (e) { tratar(res, e, 'cadastro-reajuste-simular'); }
    });
    app.post('/api/cadastro/reajustes/aplicar', async (req, res) => {
        try {
            // Revisao do PR #81, item 7: reserva o lote e responde 202; cada contrato roda
            // em segundo plano. O andamento sai em GET /api/cadastro/reajustes/:id.
            const r = await reajuste().aplicar(req.body || {}, req.ator, { acessoTotal: Boolean(req.acesso?.acessoTotal) });
            req.alvoAuditoria = { reajuste: r.lote_id, contratos: (req.body?.itens || []).map((a) => String(a?.contrato_id ?? '')).slice(0, 300) };
            res.status(r.estado === 'concluido' ? 200 : 202).json(r);
        } catch (e) { tratar(res, e, 'cadastro-reajuste-aplicar'); }
    });
    // Revisao 2 do PR #81, item 10: retomar lote parado so pelo id (quem criou ou acesso total).
    app.post('/api/cadastro/reajustes/:id/retomar', async (req, res) => {
        try {
            const r = await reajuste().retomar(String(req.params.id), req.ator, { acessoTotal: Boolean(req.acesso?.acessoTotal) });
            req.alvoAuditoria = { reajuste: String(req.params.id) };
            res.status(r.estado === 'concluido' ? 200 : 202).json(r);
        } catch (e) { tratar(res, e, 'cadastro-reajuste-retomar'); }
    });
    app.get('/api/cadastro/reajustes/:id', async (req, res) => {
        try {
            const r = await reajuste().ler(String(req.params.id), { acessoTotal: Boolean(req.acesso?.acessoTotal) });
            if (!r) return res.status(404).json({ ok: false, erro: 'Reajuste nao encontrado' });
            res.json({ ok: true, reajuste: r });
        } catch (e) { tratar(res, e, 'cadastro-reajuste'); }
    });
    app.patch('/api/cadastro/servicos/:id', async (req, res) => {
        try { res.json(await edicao().editarServico(String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratarEdicao(req, res, e, 'cadastro-editar-servico'); }
    });

    // ── motivos ──
    app.get('/api/cadastro/motivos', async (req, res) => {
        try { res.json({ ok: true, motivos: await cadastro().motivos() }); } catch (e) { tratar(res, e, 'cadastro-motivos'); }
    });
    app.put('/api/cadastro/motivos/:id', async (req, res) => {
        try { res.json({ ok: true, motivo: await cadastro().editarMotivo(String(req.params.id), req.body || {}) }); } catch (e) { tratar(res, e, 'cadastro-motivo'); }
    });

    // ── status e cancelamento ──
    app.post('/api/cadastro/contratos/:id/status', async (req, res) => {
        try { res.json(await cadastro().mudarStatus(String(req.params.id), req.body || {}, req.ator, extra(req))); } catch (e) { tratar(res, e, 'cadastro-status'); }
    });
    app.post('/api/cadastro/contratos/:id/cancelar/simular', async (req, res) => {
        try {
            const r = await cadastro().simularCancelamento(String(req.params.id));
            // Revisao do PR #83, item 2: o valor de reposicao do comodato so com financeiro.ver.
            if (Array.isArray(r.comodato) && !escopo.podeVerDinheiro(req)) r.comodato = escopo.semValores(r.comodato);
            res.json({ ok: true, ...r });
        } catch (e) { tratar(res, e, 'cadastro-cancelar-simular'); }
    });
    app.post('/api/cadastro/contratos/:id/cancelar', async (req, res) => {
        try { res.json(await cadastro().cancelar(String(req.params.id), req.body || {}, req.ator, extra(req))); } catch (e) { tratar(res, e, 'cadastro-cancelar'); }
    });

    // ── divergencias (contratos com registro nosso) ──
    app.get('/api/cadastro/divergencias', async (req, res) => {
        try {
            const r = await divergencias.listar(db(), { limite: req.query.limite, cursor: req.query.cursor });
            // Revisao 2, item 8: os cumpridos tambem pelo POP de quem pede.
            res.json({ ok: true, ...r, itens: await recortar(req, r.itens), aplicar_no_sgp_cumpridos: await recortar(req, r.aplicar_no_sgp_cumpridos) });
        } catch (e) { tratar(res, e, 'cadastro-divergencias'); }
    });
    app.post('/api/cadastro/divergencias/:id/aceitar', async (req, res) => {
        try {
            // Cancelado do SGP nao se aceita aqui (409 usar_cancelamento): vai pelo /cancelar.
            res.json(await divergencias.aceitar(db(), cadastro(), String(req.params.id), req.body || {}, req.ator, new Date().toISOString()));
        } catch (e) { tratar(res, e, 'cadastro-divergencia-aceitar'); }
    });
    app.post('/api/cadastro/divergencias/:id/ignorar', async (req, res) => {
        try { res.json(await divergencias.ignorar(db(), String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratar(res, e, 'cadastro-divergencia-ignorar'); }
    });

    // ── Aplicar no SGP (tarefa manual) ──
    app.get('/api/cadastro/aplicar-sgp', async (req, res) => {
        try {
            const estado = ['aberta', 'feita', 'ignorada', 'fechada_auto'].includes(req.query.estado) ? req.query.estado : 'aberta';
            res.json({ ok: true, itens: (await recortar(req, await aplicarSgp.listar(db(), { estado, limite: req.query.limite }))).map((i) => itemVisivel(req, i)) });
        } catch (e) { tratar(res, e, 'cadastro-aplicar-sgp'); }
    });
    // Fecha os itens que a copia ja mostra feitos (o GET de divergencias so aponta).
    // Recortado pelo POP de quem chama.
    app.post('/api/cadastro/aplicar-sgp/fechar-cumpridos', async (req, res) => {
        try {
            const fechados = await divergencias.fecharCumpridos(db(), { permitido: async (i) => (await recortar(req, [i])).length > 0 });
            res.json({ ok: true, fechados });
        } catch (e) { tratar(res, e, 'cadastro-aplicar-sgp-fechar'); }
    });
    app.post('/api/cadastro/aplicar-sgp/:id/concluir', async (req, res) => {
        try {
            if (await itemForaDoPop(req, aplicarSgp.COLECAO, req.params.id)) return res.status(404).json({ ok: false, erro: 'Item nao encontrado' });
            const r = await aplicarSgp.concluir(db(), String(req.params.id), { estado: req.body?.estado || 'feita', nota: req.body?.nota, ator: req.ator });
            if (r.erro === 'nao_encontrado') return res.status(404).json({ ok: false, erro: 'Item nao encontrado' });
            if (r.erro === 'estado_invalido') return res.status(400).json({ ok: false, erro: 'estado deve ser feita|ignorada' });
            if (r.erro === 'ja_concluida') return res.status(409).json({ ok: false, erro: 'Item ja concluido', codigo: 'ja_concluida', item: itemVisivel(req, r.item) });
            res.json({ ok: true, item: itemVisivel(req, r.item), ...(r.cobranca_projetada ? { cobranca_projetada: r.cobranca_projetada } : {}) });
        } catch (e) { tratar(res, e, 'cadastro-aplicar-sgp-concluir'); }
    });

    // ── recolhimento de equipamento ──
    app.get('/api/cadastro/recolhimentos', async (req, res) => {
        try {
            const estado = req.query.estado === 'concluido' ? 'concluido' : 'aberto';
            res.json({ ok: true, itens: await recortar(req, await cadastro().recolhimentos({ estado, limite: req.query.limite })) });
        } catch (e) { tratar(res, e, 'cadastro-recolhimentos'); }
    });
    app.post('/api/cadastro/recolhimentos/:id/concluir', async (req, res) => {
        try {
            if (await itemForaDoPop(req, M.COLECOES.recolhimentos, req.params.id)) return res.status(404).json({ ok: false, erro: 'Recolhimento nao encontrado' });
            res.json({ ok: true, item: await cadastro().concluirRecolhimento(String(req.params.id), req.body || {}, req.ator) });
        } catch (e) { tratar(res, e, 'cadastro-recolhimento-concluir'); }
    });

    // ══ Fatia A5 ══
    const documentos = () => require('../services/cadastro/documentos').criarDocumentos({ db: ctx.db });
    const listaNegra = () => require('../services/cadastro/listaNegra').criarListaNegra({ db: ctx.db });
    const comodato = () => require('../services/cadastro/comodato').criarComodato({ db: ctx.db });
    const titular = () => require('../services/cadastro/titular').criarTitular({ db: ctx.db });
    const remocao = () => require('../services/cadastro/remover').criarRemocao({ db: ctx.db });
    const ofertados = () => require('../services/cadastro/ofertados').criarOfertados({ db: ctx.db });
    const avisarClientes = () => { try { ctx.sseService?.notificar?.('clientes'); } catch (_) { /* aviso nunca derruba */ } };

    // Cliente que a pessoa com POP restrito pode ver: algum contrato num POP dela.
    async function clienteVisivel(req, id) {
        if (escopo.filtroDePop(req) === null) return true;
        if (!M.ID_SEGURO.test(String(id ?? ''))) return false;
        const snap = await ctx.db.collection(M.COLECOES.contratos).where('cliente_id', '==', String(id)).limit(20).get();
        return (await recortar(req, snap.docs.map((d) => d.data()))).length > 0;
    }

    // ── documentos do cliente (Firebase Storage; download so por POST auditado) ──
    app.get('/api/cadastro/clientes/:id/documentos', async (req, res) => {
        try {
            const r = await documentos().listar(String(req.params.id), { removidos: req.query.removidos === '1', limite: req.query.limite });
            if (!r) return res.status(404).json({ ok: false, erro: 'Cliente nao encontrado' });
            res.json({ ok: true, ...r });
        } catch (e) { tratar(res, e, 'cadastro-documentos'); }
    });
    app.post('/api/cadastro/clientes/:id/documentos', async (req, res) => {
        try {
            const r = await documentos().enviar(String(req.params.id), req.body || {}, req.ator);
            req.alvoAuditoria = { cad_cliente: String(req.params.id), documento: r.documento?.id ?? null };
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'cadastro-documento-enviar'); }
    });
    app.post('/api/cadastro/clientes/:id/documentos/:doc/baixar', async (req, res) => {
        try { res.json(await documentos().baixar(String(req.params.id), String(req.params.doc), req.ator)); } catch (e) { tratar(res, e, 'cadastro-documento-baixar'); }
    });
    app.post('/api/cadastro/clientes/:id/documentos/:doc/remover', async (req, res) => {
        try { res.json(await documentos().remover(String(req.params.id), String(req.params.doc), req.body || {}, req.ator)); } catch (e) { tratar(res, e, 'cadastro-documento-remover'); }
    });

    // ── lista negra (so dono/administrador) ──
    // Revisao do PR #83, item 4: alem da permissao (que um extra poderia conceder),
    // o handler exige acesso total.
    const soAcessoTotal = (req, res) => {
        if (req.acesso?.acessoTotal) return false;
        res.status(403).json({ ok: false, erro: 'Lista negra e so para dono/administrador.', codigo: 'lista_negra_requer_acesso_total' });
        return true;
    };
    app.get('/api/cadastro/lista-negra', async (req, res) => {
        if (soAcessoTotal(req, res)) return;
        try { res.json({ ok: true, itens: await listaNegra().listar({ ativos: req.query.ativos !== '0', limite: req.query.limite }) }); } catch (e) { tratar(res, e, 'cadastro-lista-negra'); }
    });
    app.post('/api/cadastro/lista-negra', async (req, res) => {
        if (soAcessoTotal(req, res)) return;
        try {
            const r = await listaNegra().adicionar(req.body || {}, req.ator);
            avisarClientes();
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'cadastro-lista-negra-adicionar'); }
    });
    app.post('/api/cadastro/lista-negra/:doc/retirar', async (req, res) => {
        if (soAcessoTotal(req, res)) return;
        try {
            const r = await listaNegra().retirar(String(req.params.doc), req.body || {}, req.ator);
            avisarClientes();
            res.json(r);
        } catch (e) { tratar(res, e, 'cadastro-lista-negra-retirar'); }
    });

    // ── troca de titular (dinheiro: so quem tem contrato.financeiro) ──
    async function destinoForaDoPop(req) {
        const id = req.body?.novo_titular?.cliente_id;
        return id !== undefined && !(await clienteVisivel(req, id));
    }
    // Revisao 2 do PR #83, item 7 (decisao): titular PESSOA NOVA cria cadastro — pede
    // tambem `cliente.cadastrar` (alem de contrato.financeiro, que a porta ja conferiu).
    const semCadastrar = (req, res) => {
        if (req.body?.novo_titular?.quem === undefined || escopo.temPermissao(req.acesso, 'cliente.cadastrar')) return false;
        res.locals.negado = 'sem_permissao';
        res.status(403).json({ ok: false, erro: 'Titular novo e um cadastro novo: precisa tambem de cliente.cadastrar.', codigo: 'sem_permissao', permissao: 'cliente.cadastrar' });
        return true;
    };
    app.post('/api/cadastro/contratos/:id/titular/simular', async (req, res) => {
        try {
            if (semCadastrar(req, res)) return;
            if (await destinoForaDoPop(req)) return res.status(404).json({ ok: false, erro: 'Novo titular nao encontrado', codigo: 'titular_nao_encontrado' });
            const r = await titular().simular(String(req.params.id), req.body || {}, req.ator);
            res.json(escopo.podeVerDinheiro(req) ? r : escopo.semValores(r));
        } catch (e) { tratarNovo(req, res, e, 'cadastro-titular-simular'); }
    });
    app.post('/api/cadastro/contratos/:id/titular', async (req, res) => {
        try {
            if (semCadastrar(req, res)) return;
            if (await destinoForaDoPop(req)) return res.status(404).json({ ok: false, erro: 'Novo titular nao encontrado', codigo: 'titular_nao_encontrado' });
            const r = await titular().trocar(String(req.params.id), req.body || {}, req.ator);
            req.alvoAuditoria = { contrato_id: String(req.params.id), cad_cliente_de: r.de?.cliente_id ?? null, cad_cliente_para: r.para?.cliente_id ?? null, cliente_id: r.cobranca?.cliente_id ?? null };
            avisarClientes();
            res.json(r);
        } catch (e) { tratarEdicao(req, res, e, 'cadastro-titular'); }
    });

    // ── comodato (equipamento emprestado; nao e estoque) ──
    app.get('/api/cadastro/contratos/:id/comodato', async (req, res) => {
        try {
            const r = await comodato().listar(String(req.params.id));
            if (!r) return res.status(404).json({ ok: false, erro: 'Contrato nao encontrado' });
            res.json(comDinheiro(req, { ok: true, ...r }));
        } catch (e) { tratar(res, e, 'cadastro-comodato'); }
    });
    app.post('/api/cadastro/contratos/:id/comodato', async (req, res) => {
        try {
            const r = await comodato().registrar(String(req.params.id), req.body || {}, req.ator);
            res.status(r.repetido ? 200 : 201).json(comDinheiro(req, r));
        } catch (e) { tratarEdicao(req, res, e, 'cadastro-comodato-registrar'); }
    });
    app.post('/api/cadastro/contratos/:id/comodato/:item/recolher', async (req, res) => {
        try { res.json(comDinheiro(req, await comodato().recolher(String(req.params.id), String(req.params.item), req.body || {}, req.ator))); } catch (e) { tratarEdicao(req, res, e, 'cadastro-comodato-recolher'); }
    });
    app.post('/api/cadastro/contratos/:id/comodato/:item/devolver', async (req, res) => {
        try { res.json(comDinheiro(req, await comodato().devolver(String(req.params.id), String(req.params.item), req.body || {}, req.ator))); } catch (e) { tratarEdicao(req, res, e, 'cadastro-comodato-devolver'); }
    });

    // ── remover cliente (soft delete; so acesso total) ──
    app.post('/api/cadastro/clientes/:id/remover/simular', async (req, res) => {
        try { res.json(await remocao().simular(String(req.params.id))); } catch (e) { tratar(res, e, 'cadastro-remover-simular'); }
    });
    app.post('/api/cadastro/clientes/:id/remover', async (req, res) => {
        try {
            const r = await remocao().remover(String(req.params.id), req.body || {}, req.ator, { acessoTotal: Boolean(req.acesso?.acessoTotal) });
            avisarClientes();
            res.json(r);
        } catch (e) { tratar(res, e, 'cadastro-remover'); }
    });

    // ── vencimentos e fidelidades oferecidos (cadastros de apoio do wizard) ──
    app.get('/api/cadastro/vencimentos', async (req, res) => {
        try { res.json({ ok: true, ...(await ofertados().vencimentos()) }); } catch (e) { tratar(res, e, 'cadastro-vencimentos'); }
    });
    app.put('/api/cadastro/vencimentos', async (req, res) => {
        try { res.json(await ofertados().definirVencimentos(req.body || {}, req.ator)); } catch (e) { tratar(res, e, 'cadastro-vencimentos-definir'); }
    });
    app.get('/api/cadastro/fidelidades', async (req, res) => {
        try { res.json(comDinheiro(req, { ok: true, itens: await ofertados().fidelidades({ todas: req.query.todas === '1' }) })); } catch (e) { tratar(res, e, 'cadastro-fidelidades'); }
    });
    app.post('/api/cadastro/fidelidades', async (req, res) => {
        try {
            const r = await ofertados().criarFidelidade(req.body || {}, req.ator);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'cadastro-fidelidade-criar'); }
    });
    app.put('/api/cadastro/fidelidades/:id', async (req, res) => {
        try { res.json(await ofertados().editarFidelidade(String(req.params.id), req.body || {}, req.ator)); } catch (e) { tratar(res, e, 'cadastro-fidelidade-editar'); }
    });
};
