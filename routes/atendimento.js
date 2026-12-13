// routes/atendimento.js
// =====================================================
// Fatia E1 (plano .specs/planos/ocorrencias-e-os.md): ocorrencias com protocolo
// e os cadastros do atendimento. Fatia E2: ordens de servico (gerar da
// ocorrencia, despacho, agenda, Minhas OS do dia), atras de `OS_ENABLED`
// (desligada = 404 em config/httpApp.js, antes da porta). Fatia E3: checklist
// e fotos da OS (fotos pelo armazenamento da A5). Rota fina: a regra
// mora em services/atendimento/*. O aviso ao cliente (unico envio de WhatsApp
// da fase E) mora em routes/atendimentoAviso.js.
//
// Desligado por padrao: `ATENDIMENTO_V2_ENABLED` diferente de 'true' = 503 em
// todo /api/atendimento. Permissao, POP e auditoria ficam na porta
// (config/permissoesRotas.js + middleware/permissao.js); o POP de quem abre e
// conferido aqui, porque ele sai do contrato lido no servico.
//
// O /api/chamados antigo (routes/chamados.js) continua igual durante a E1: o
// painel de hoje usa. Ele so vira 410 na E5, depois do front trocar.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const escopo = require('../middleware/permissao');
const popRede = require('../services/popRede');
const popNome = require('../services/popNome');
const { resolverAcesso } = require('../config/papeis');
const CFG = require('../services/atendimento/config');
const OC = require('../services/atendimento/ocorrencias');
const GRUPOS = require('../services/atendimento/grupos');
const OS = require('../services/atendimento/os');
const redeLeitura = require('../services/gestao/rede');
// Fatia E4: retrato da ONU na abertura da OS de reparo (so leitura, com prazo no servico da OS).
const { criarDiagnosticoOs } = require('../services/osDiagnostico');

module.exports = function setupAtendimentoRoutes(app, ctx) {
    const servico = () => OC.criarOcorrencias({ db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId });
    const grupos = () => GRUPOS.criarGrupos({
        db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId, listarQuedas: redeLeitura.listarQuedas,
    });

    app.use('/api/atendimento', (req, res, next) => {
        if (OC.ligado()) return next();
        return res.status(503).json({ ok: false, erro: 'Atendimento novo desligado (ATENDIMENTO_V2_ENABLED)', codigo: 'atendimento_desligado' });
    });

    const tratar = (res, e, contexto) => {
        if (e instanceof OC.ErroAtendimento || e instanceof CFG.ErroConfig) return res.status(e.status).json(e.corpo);
        return falhou(res, e, contexto);
    };

    // Alvo da auditoria com o contrato e o cliente (a aba Historico da ficha le por eles).
    const alvoDe = (oc) => (oc ? {
        ocorrencia: oc.id, protocolo: oc.protocolo ?? null, contrato_id: oc.contrato_id ?? null, cad_cliente: oc.cliente_id ?? null,
    } : undefined);

    /**
     * POPs da copia do SGP (sao poucos: um por cidade), pela regra unica de nome
     * de POP (services/popNome.js, issue #11): `?pop=` aceita nome completo, id ou
     * nome curto ("JME") se ele for unico; a porta usa a mesma lista e a mesma
     * regra, para lista e porta nunca divergirem. Lista ilegivel/truncada = [].
     */
    const popsDaCopia = async (req) => (await escopo.carregarPopsConhecidos(ctx.db, req)) || [];
    /** `?pop=` -> { pop_id } | { status, corpo }. */
    function popDaQuery(req, pops, valor) {
        const achado = popNome.resolverPop(valor, pops);
        if (!achado) return { status: 400, corpo: { ok: false, erro: 'POP desconhecido', codigo: 'pop_desconhecido' } };
        if (!escopo.popPermitido(req, achado, pops)) return { status: 403, corpo: { ok: false, erro: 'POP fora do seu acesso', codigo: 'pop_negado' } };
        return { pop_id: achado.docId };
    }
    // Escopo de quem pede: null = todos; lista = os pop_id (docId) dos POPs dele.
    const popIdsDe = (req, pops) => (escopo.filtroDePop(req) === null ? null : pops.filter((p) => escopo.popPermitido(req, p, pops)).map((p) => p.docId));
    // Outra pessoa (responsavel/equipe): o acesso DELA contra a mesma lista de POPs.
    const conferirPessoasDe = async (req) => {
        const pops = await escopo.carregarPopsConhecidos(ctx.db, req);
        return { acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop, pops) };
    };

    // ── cadastros (setores, tipos, tags, origens, prazos) ──
    app.get('/api/atendimento/config', async (req, res) => {
        try { res.json({ ok: true, ...(await CFG.lerTudo(ctx.db)) }); }
        catch (e) { tratar(res, e, 'atendimento-config'); }
    });
    app.put('/api/atendimento/config/:tipo', async (req, res) => {
        try { res.json(await CFG.atualizar(ctx.db, String(req.params.tipo), req.body || {}, req.ator)); }
        catch (e) { tratar(res, e, 'atendimento-config-put'); }
    });

    // ── fila ──
    app.get('/api/atendimento/ocorrencias', async (req, res) => {
        try {
            const q = req.query || {};
            const filtros = {
                status: q.status, setor: q.setor, prioridade: q.prioridade, responsavel_id: q.responsavel_id,
                cliente_id: q.cliente_id, contrato_id: q.contrato_id, grupo_id: q.grupo_id, atrasadas: q.atrasadas, cursor: q.cursor,
                limite: q.limite === undefined ? undefined : Number(q.limite),
            };
            for (const [k, v] of Object.entries(filtros)) if (Array.isArray(v) || (v !== undefined && typeof v === 'object')) return res.status(400).json({ ok: false, erro: `${k} invalido`, codigo: 'filtro_invalido' });
            if (Array.isArray(q.pop) || (q.pop !== undefined && typeof q.pop === 'object')) return res.status(400).json({ ok: false, erro: 'pop invalido', codigo: 'filtro_invalido' });
            const precisaPops = (q.pop !== undefined && q.pop !== '') || escopo.filtroDePop(req) !== null;
            const pops = precisaPops ? await popsDaCopia(req) : [];
            if (q.pop !== undefined && q.pop !== '') {
                const r = popDaQuery(req, pops, q.pop);
                if (r.status) return res.status(r.status).json(r.corpo);
                filtros.pop_id = r.pop_id;
            }
            const popIds = popIdsDe(req, pops);
            res.json(await servico().listar(filtros, { popIds }));
        } catch (e) { tratar(res, e, 'atendimento-listar'); }
    });

    app.post('/api/atendimento/ocorrencias', async (req, res) => {
        try {
            const restrito = escopo.filtroDePop(req) !== null;
            const podePop = (pop) => !restrito || (pop !== null && escopo.popPermitido(req, pop));
            const r = await servico().abrir(req.body || {}, req.ator, { podePop, restrito });
            req.alvoAuditoria = alvoDe(r.ocorrencia);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'atendimento-abrir'); }
    });

    // Fatia E5 (issue #39): ocorrencia de grupo (mae + filhas em lote) a partir de queda aberta na Rede.
    // Registrada antes de /ocorrencias/:id para nao colidir com o parametro.
    app.post('/api/atendimento/ocorrencias/grupo', async (req, res) => {
        try {
            const restrito = escopo.filtroDePop(req) !== null;
            const pops = restrito ? await popsDaCopia(req) : null;
            const podePop = (pop) => !restrito || (pop !== null && escopo.popPermitido(req, pop, pops));
            const r = await grupos().abrirGrupo(req.body || {}, req.ator, { podePop, restrito });
            req.alvoAuditoria = {
                ocorrencia: r.ocorrencia?.id ?? null,
                protocolo: r.ocorrencia?.protocolo ?? null,
                pop: r.ocorrencia?.pop ?? null,
                grupo_por: r.ocorrencia?.grupo?.por ?? null,
                grupo_alvo: r.ocorrencia?.grupo?.alvo ?? null,
            };
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'atendimento-grupo-abrir'); }
    });

    app.get('/api/atendimento/ocorrencias/:id', async (req, res) => {
        try { res.json(await servico().ver(req.params.id)); }
        catch (e) { tratar(res, e, 'atendimento-ver'); }
    });

    app.post('/api/atendimento/ocorrencias/:id/status', async (req, res) => {
        try {
            const r = await servico().mudarStatus(req.params.id, req.body || {}, req.ator);
            req.alvoAuditoria = alvoDe(r.ocorrencia);
            res.json(r);
        } catch (e) { tratar(res, e, 'atendimento-status'); }
    });

    app.post('/api/atendimento/ocorrencias/:id/encerrar-lote', async (req, res) => {
        try {
            const restrito = escopo.filtroDePop(req) !== null;
            const pops = restrito ? await popsDaCopia(req) : null;
            const podePop = (pop) => !restrito || (pop !== null && escopo.popPermitido(req, pop, pops));
            const r = await grupos().encerrarEmLote(req.params.id, req.body || {}, req.ator, { podePop, restrito });
            req.alvoAuditoria = {
                ...alvoDe(r.ocorrencia),
                encerradas: r.encerradas,
                puladas: r.puladas,
                fora_do_escopo: r.fora_do_escopo,
            };
            res.json(r);
        } catch (e) { tratar(res, e, 'atendimento-encerrar-lote'); }
    });

    app.post('/api/atendimento/ocorrencias/:id/responsavel', async (req, res) => {
        try {
            const r = await servico().atribuir(req.params.id, req.body || {}, req.ator, await conferirPessoasDe(req));
            req.alvoAuditoria = alvoDe(r.ocorrencia);
            res.json(r);
        } catch (e) { tratar(res, e, 'atendimento-responsavel'); }
    });

    app.post('/api/atendimento/ocorrencias/:id/comentarios', async (req, res) => {
        try {
            const r = await servico().comentar(req.params.id, req.body || {}, req.ator);
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'atendimento-comentar'); }
    });

    app.patch('/api/atendimento/ocorrencias/:id', async (req, res) => {
        try {
            const r = await servico().classificar(req.params.id, req.body || {}, req.ator);
            req.alvoAuditoria = alvoDe(r.ocorrencia);
            res.json(r);
        } catch (e) { tratar(res, e, 'atendimento-classificar'); }
    });

    // ── ordens de servico (fatia E2) ──
    // Nada aqui escreve na rede, manda WhatsApp ou fala com o SGP: so registra.
    const os = () => OS.criarOs({ db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId, diagnosticar: criarDiagnosticoOs({ db: ctx.db }) });
    const restritoDe = (req) => escopo.filtroDePop(req) !== null;
    const podePopDe = (req) => (pop) => !restritoDe(req) || (pop !== null && escopo.popPermitido(req, pop));
    // Despacho (os.despachar) ou acesso total mexe em qualquer OS do POP; quem so
    // executa, so nas OS em que esta (tecnico ou auxiliar).
    const despacha = (req) => escopo.temPermissao(req.acesso, 'os.despachar');
    const alvoOs = (o) => (o ? {
        os_id: o.id, os_numero: o.numero ?? null, ocorrencia: o.ocorrencia_id ?? null, protocolo: o.protocolo ?? null,
        contrato_id: o.contrato_id ?? null, cad_cliente: o.cliente_id ?? null,
    } : undefined);
    const responder = (req, res, r, status = 200) => { req.alvoAuditoria = alvoOs(r.os); res.status(status).json(r); };

    app.post('/api/atendimento/ocorrencias/:id/os', async (req, res) => {
        try {
            const r = await os().gerar(req.params.id, req.body || {}, req.ator, { podePop: podePopDe(req), ...(await conferirPessoasDe(req)) });
            responder(req, res, r, r.repetido ? 200 : 201);
        } catch (e) { tratar(res, e, 'os-gerar'); }
    });

    // ── fatia E4: atalhos que criam ocorrencia + OS numa transacao ──
    // OS de instalacao do contrato (o wizard A2 usa o mesmo servico; aqui e o "gerar depois").
    app.post('/api/atendimento/contratos/:id/instalacao', async (req, res) => {
        try {
            const r = await os().gerarInstalacao(req.params.id, req.body || {}, req.ator, { podePop: podePopDe(req), ...(await conferirPessoasDe(req)) });
            responder(req, res, r, r.repetido ? 200 : 201);
        } catch (e) { tratar(res, e, 'os-instalacao'); }
    });
    // OS de retirada a partir do recolhimento da A1 (POP do contrato do recolhimento, no servico).
    app.post('/api/atendimento/recolhimentos/:id/os', async (req, res) => {
        try {
            const r = await os().gerarRecolhimento(req.params.id, req.body || {}, req.ator, { podePop: podePopDe(req), ...(await conferirPessoasDe(req)) });
            req.alvoAuditoria = { ...alvoOs(r.os), recolhimento: String(req.params.id) };
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'os-recolhimento'); }
    });

    app.get('/api/atendimento/os', async (req, res) => {
        try {
            const q = req.query || {};
            const filtros = {
                status: q.status, motivo: q.motivo, tecnico_id: q.tecnico_id, ocorrencia_id: q.ocorrencia_id, contrato_id: q.contrato_id,
                data: q.data, de: q.de, ate: q.ate, cursor: q.cursor, limite: q.limite === undefined ? undefined : Number(q.limite),
            };
            for (const [k, v] of Object.entries(filtros)) if (Array.isArray(v) || (v !== undefined && typeof v === 'object')) return res.status(400).json({ ok: false, erro: `${k} invalido`, codigo: 'filtro_invalido' });
            if (Array.isArray(q.pop) || (q.pop !== undefined && typeof q.pop === 'object')) return res.status(400).json({ ok: false, erro: 'pop invalido', codigo: 'filtro_invalido' });
            const precisaPops = (q.pop !== undefined && q.pop !== '') || restritoDe(req);
            const pops = precisaPops ? await popsDaCopia(req) : [];
            if (q.pop !== undefined && q.pop !== '') {
                const r = popDaQuery(req, pops, q.pop);
                if (r.status) return res.status(r.status).json(r.corpo);
                filtros.pop_id = r.pop_id;
            }
            const popIds = popIdsDe(req, pops);
            res.json(await os().listar(filtros, { popIds }));
        } catch (e) { tratar(res, e, 'os-listar'); }
    });

    // Antes de /os/:id (o Express casa na ordem de registro).
    app.get('/api/atendimento/os/minhas', async (req, res) => {
        try { res.json(await os().minhas(req.ator, { podePop: podePopDe(req) })); }
        catch (e) { tratar(res, e, 'os-minhas'); }
    });

    // Despachante escolhe equipe sem precisar de usuarios.gerenciar (issue #17).
    // Antes de /os/:id tambem: senao "tecnicos" seria lido como id de OS.
    app.get('/api/atendimento/os/tecnicos', async (req, res) => {
        try {
            const q = req.query || {};
            if (Array.isArray(q.pop) || (q.pop !== undefined && typeof q.pop === 'object')) return res.status(400).json({ ok: false, erro: 'pop invalido', codigo: 'filtro_invalido' });
            const pops = await popsDaCopia(req);
            const { acessoDe, popPermitidoPara } = await conferirPessoasDe(req);
            let popAlvo = null;
            let popsDoPedido = [];
            if (q.pop !== undefined && q.pop !== '') {
                const r = popDaQuery(req, pops, q.pop);
                if (r.status) return res.status(r.status).json(r.corpo);
                popAlvo = popNome.resolverPop(q.pop, pops);
            } else {
                popsDoPedido = pops.filter((p) => escopo.popPermitido(req, p, pops));
            }
            res.json(await os().tecnicos({ popAlvo, popsDoPedido, acessoDe, popPermitidoPara }));
        } catch (e) { tratar(res, e, 'os-tecnicos'); }
    });

    app.get('/api/atendimento/os/:id', async (req, res) => {
        try {
            const exigirMembro = !escopo.temPermissao(req.acesso, 'os.ver');
            res.json(await os().ver(req.params.id, { ator: req.ator, exigirMembro }));
        } catch (e) { tratar(res, e, 'os-ver'); }
    });

    app.post('/api/atendimento/os/:id/atribuir', async (req, res) => {
        try { responder(req, res, await os().atribuir(req.params.id, req.body || {}, req.ator, { ...(await conferirPessoasDe(req)), podePop: podePopDe(req) })); }
        catch (e) { tratar(res, e, 'os-atribuir'); }
    });
    app.post('/api/atendimento/os/:id/agendar', async (req, res) => {
        try { responder(req, res, await os().agendar(req.params.id, req.body || {}, req.ator, { ...(await conferirPessoasDe(req)), podePop: podePopDe(req) })); }
        catch (e) { tratar(res, e, 'os-agendar'); }
    });
    app.post('/api/atendimento/os/:id/cancelar', async (req, res) => {
        try { responder(req, res, await os().cancelar(req.params.id, req.body || {}, req.ator)); }
        catch (e) { tratar(res, e, 'os-cancelar'); }
    });
    for (const [caminho, acao] of [['a-caminho', 'aCaminho'], ['checkin', 'checkin'], ['pendente', 'pendente'], ['concluir', 'concluir']]) {
        app.post(`/api/atendimento/os/:id/${caminho}`, async (req, res) => {
            try { responder(req, res, await os()[acao](req.params.id, req.body || {}, req.ator, { podeQualquer: despacha(req) })); }
            catch (e) { tratar(res, e, `os-${caminho}`); }
        });
    }
    // ── checklist e fotos (fatia E3) ──
    app.post('/api/atendimento/os/:id/checklist', async (req, res) => {
        try { responder(req, res, await os().marcarChecklist(req.params.id, req.body || {}, req.ator, { podeQualquer: despacha(req) })); }
        catch (e) { tratar(res, e, 'os-checklist'); }
    });
    app.post('/api/atendimento/os/:id/fotos', async (req, res) => {
        try {
            const r = await os().enviarFoto(req.params.id, req.body || {}, req.ator, { podeQualquer: despacha(req) });
            req.alvoAuditoria = { ...alvoOs(r.os), foto: r.foto?.id ?? null };
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'os-foto'); }
    });
    app.get('/api/atendimento/os/:id/fotos', async (req, res) => {
        try {
            // Quem ve (os.ver) ou despacha (os.despachar) ve qualquer OS do POP; quem so executa, so as dele.
            const exigirMembro = !escopo.temPermissao(req.acesso, 'os.ver') && !despacha(req);
            res.json(await os().fotos(req.params.id, { ator: req.ator, exigirMembro }));
        } catch (e) { tratar(res, e, 'os-fotos'); }
    });
    app.post('/api/atendimento/os/:id/fotos/revisao', async (req, res) => {
        try { responder(req, res, await os().revisarFotos(req.params.id, req.body || {}, req.ator)); }
        catch (e) { tratar(res, e, 'os-foto-revisao'); }
    });
    app.post('/api/atendimento/os/:id/fotos/:foto/remover', async (req, res) => {
        try {
            const r = await os().removerFoto(req.params.id, req.params.foto, req.body || {}, req.ator);
            req.alvoAuditoria = { ...alvoOs(r.os), foto: r.foto?.id ?? null };
            res.json(r);
        } catch (e) { tratar(res, e, 'os-foto-remover'); }
    });

    app.post('/api/atendimento/os/:id/comentarios', async (req, res) => {
        try {
            const r = await os().comentar(req.params.id, req.body || {}, req.ator, { podeQualquer: despacha(req) });
            responder(req, res, r, r.repetido ? 200 : 201);
        } catch (e) { tratar(res, e, 'os-comentar'); }
    });
};
