// routes/efi-conciliacao.js
// =====================================================
// Conciliacao dos carnes Efi: estado da ultima rodada e disparo manual.
// Autenticacao: a mesma de todo `/api/*` (index.js). Logica em
// services/efi/conciliacao.js; a baixa em si em services/baixaService.js.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const conciliacao = require('../services/efi/conciliacao');

module.exports = function setupRotasEfiConciliacao(app, ctx) {
    const { db: firebaseDb, sseService } = ctx;

    app.get('/api/efi/conciliacao/status', async (req, res) => {
        try {
            res.json({ ...(await conciliacao.lerStatus(firebaseDb)), rodando: conciliacao.estaRodando() });
        } catch (e) { falhou(res, e, 'efi-conciliacao'); }
    });

    // Roda uma vez e responde com o resultado (com ~70 carnes e a pausa entre
    // chamadas, fica na casa das dezenas de segundos).
    app.post('/api/efi/conciliacao/rodar', async (req, res) => {
        try {
            const r = await conciliacao.conciliar(firebaseDb);
            if (r?.pulada) return res.status(503).json({ erro: r.pulada });
            if (r?.aplicadas > 0 && sseService) sseService.notificar('clientes');
            res.json(r);
        } catch (e) { falhou(res, e, 'efi-conciliacao'); }
    });
};
