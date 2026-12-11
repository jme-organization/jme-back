// routes/auditoria.js — leitura da auditoria (so leitura; ninguem escreve por aqui).
// `auditoria.ver` = so os POPs do usuario; `auditoria.ver_tudo` = sem filtro.
'use strict';

const auditoria = require('../services/auditoria');
const { falhou } = require('../helpers/erroHttp');
const escopo = require('../middleware/permissao');

const texto = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : undefined);

module.exports = function setupRotasAuditoria(app, ctx) {
    const db = () => ctx.db;
    const verTudo = (req) => Boolean(req.acesso?.acessoTotal || req.acesso?.permissoes?.has('auditoria.ver_tudo'));
    // POPs do usuario como o registro os grava (nome completo/id), alem do valor
    // guardado nele: usuario salvo com o nome curto ("JME") ve os registros de
    // "JME-PE" (issue #11; regra unica em services/popNome.js).
    const popsDe = (req) => (verTudo(req) ? null : escopo.popsDoFiltro(req));

    const responder = async (req, res, filtro) => {
        try {
            const r = await auditoria.listar(db(), {
                filtro, limite: req.query.limite, cursor: texto(req.query.cursor), pops: popsDe(req),
            });
            if (r.erro) return res.status(400).json({ erro: 'Use um filtro por vez', codigo: r.erro });
            return res.json(r);
        } catch (e) { return falhou(res, e, 'auditoria'); }
    };

    app.get('/api/auditoria', (req, res) => responder(req, res, {
        usuario_id: texto(req.query.usuario_id), pop: texto(req.query.pop), acao: texto(req.query.acao),
    }));

    app.get('/api/auditoria/cliente/:id', (req, res) => responder(req, res, { cliente_id: texto(req.params.id) }));

    // Um dia inteiro em JSONL (download). Sem filtro de POP, entao so com ver_tudo.
    app.get('/api/auditoria/exportar', async (req, res) => {
        if (!verTudo(req)) return res.status(403).json({ erro: 'Sem permissão', codigo: 'sem_permissao', permissao: 'auditoria.ver_tudo', pedido_possivel: false });
        const dia = texto(req.query.dia);
        if (!dia || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) return res.status(400).json({ erro: 'dia=AAAA-MM-DD obrigatorio', codigo: 'dia_invalido' });
        try {
            const registros = await auditoria.registrosDoDia(db(), dia);
            res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="auditoria-${dia}.jsonl"`);
            res.send(registros.map((r) => JSON.stringify(r)).join('\n') + (registros.length ? '\n' : ''));
        } catch (e) { return falhou(res, e, 'auditoria/exportar'); }
    });
};
