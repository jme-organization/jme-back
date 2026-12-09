// routes/chamados.js

const { falhou } = require('../helpers/erroHttp');
module.exports = function setupChamadosRoutes(app, ctx) {
    const { db: firebaseDb, banco, sseService } = ctx;

    // ─────────────────────────────────────────────────────
    // CHAMADOS
    // ─────────────────────────────────────────────────────
    app.get('/api/chamados', async (req, res) => {
        try { res.json(await banco.dbListarChamados(req.query.status||null)); }
        catch (e) { falhou(res, e, 'chamados'); }
    });
    app.post('/api/chamados/:id/assumir', async (req, res) => {
        try {
            await banco.dbAtualizarChamado(req.params.id,'em_atendimento');
            // As outras abas (e a conversa) precisam ver que alguem assumiu.
            if (ctx.sseService) ctx.sseService.notificar('chamados');
            res.json({ sucesso: true });
        }
        catch (e) { falhou(res, e, 'chamados'); }
    });
    app.post('/api/chamados/:id/fechar', async (req, res) => {
        try {
            await banco.dbAtualizarChamado(req.params.id,'fechado');
            if (ctx.sseService) ctx.sseService.notificar('chamados');
            const doc = await firebaseDb.collection('chamados').doc(req.params.id).get();
            if (doc.exists) await banco.dbRemoverAtendimentoHumano(doc.data().numero);
            res.json({ sucesso: true });
        } catch (e) { falhou(res, e, 'chamados'); }
    });
};