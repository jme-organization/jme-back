// routes/atendimento.js
// =====================================================
// Fatia E1 (plano .specs/planos/ocorrencias-e-os.md): ocorrencias com protocolo
// e os cadastros do atendimento. Rota fina: a regra mora em services/atendimento/*.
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
const { resolverAcesso } = require('../config/papeis');
const CFG = require('../services/atendimento/config');
const OC = require('../services/atendimento/ocorrencias');

module.exports = function setupAtendimentoRoutes(app, ctx) {
    const servico = () => OC.criarOcorrencias({ db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId });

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
     * POPs da copia do SGP (sao poucos: um por cidade). Revisao do PR #85, item 5:
     * o nome/id pedido casa com a MESMA comparacao do `popPermitido` (sem acento,
     * sem maiuscula, por nome, id ou docId), para lista e porta nunca divergirem.
     */
    async function popsDaCopia() {
        const snap = await ctx.db.collection('sgp_pops').limit(200).get();
        return snap.docs.map((d) => ({ id: String(d.id), docId: d.id, nome: d.data()?.pop ?? d.data()?.nome ?? null }));
    }
    const casa = (valor, pop) => escopo.popPermitido({ acesso: { pops: [String(valor)] } }, pop);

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
                cliente_id: q.cliente_id, contrato_id: q.contrato_id, atrasadas: q.atrasadas, cursor: q.cursor,
                limite: q.limite === undefined ? undefined : Number(q.limite),
            };
            for (const [k, v] of Object.entries(filtros)) if (Array.isArray(v) || (v !== undefined && typeof v === 'object')) return res.status(400).json({ ok: false, erro: `${k} invalido`, codigo: 'filtro_invalido' });
            if (Array.isArray(q.pop) || (q.pop !== undefined && typeof q.pop === 'object')) return res.status(400).json({ ok: false, erro: 'pop invalido', codigo: 'filtro_invalido' });
            const precisaPops = (q.pop !== undefined && q.pop !== '') || escopo.filtroDePop(req) !== null;
            const pops = precisaPops ? await popsDaCopia() : [];
            if (q.pop !== undefined && q.pop !== '') {
                const achados = pops.filter((p) => casa(q.pop, p));
                if (achados.length !== 1) return res.status(400).json({ ok: false, erro: 'POP desconhecido', codigo: 'pop_desconhecido' });
                if (!escopo.popPermitido(req, achados[0])) return res.status(403).json({ ok: false, erro: 'POP fora do seu acesso', codigo: 'pop_negado' });
                filtros.pop_id = achados[0].id;
            }
            // Escopo de quem pede: null = todos; lista = os pop_id dos POPs dele.
            const popIds = escopo.filtroDePop(req) === null ? null : pops.filter((p) => escopo.popPermitido(req, p)).map((p) => p.id);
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

    app.post('/api/atendimento/ocorrencias/:id/responsavel', async (req, res) => {
        try {
            const r = await servico().atribuir(req.params.id, req.body || {}, req.ator, {
                acessoDe: resolverAcesso,
                popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop),
            });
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
};
