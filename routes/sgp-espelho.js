// routes/sgp-espelho.js
// =====================================================
// Espelho diario do SGP: estado da ultima rodada e disparo manual.
// So leitura no SGP. Autenticacao: a mesma de todo `/api/*` (index.js).
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const sgp = require('../services/sgpService');
const espelho = require('../services/sgpEspelho');

module.exports = function setupRotasSgpEspelho(app, ctx) {
    const { db: firebaseDb, dataPath } = ctx;

    app.get('/api/sgp/espelho/status', async (req, res) => {
        try {
            res.json({
                ativo: sgp.sgpAtivo(),
                ligado: await espelho.espelhoLigado(firebaseDb),
                rodando: espelho.estaRodando(),
                ultima: await espelho.lerUltimaRodada(firebaseDb),
            });
        } catch (e) { falhou(res, e, 'sgp-espelho'); }
    });

    // Dispara agora e responde na hora (202): a rodada leva minutos e o resultado
    // sai no /status. Nao reserva o dia — a das 03:30 continua valendo.
    app.post('/api/sgp/espelho/rodar', async (req, res) => {
        try {
            if (!sgp.sgpAtivo()) return res.status(503).json({ erro: 'SGP desligado (sem SGP_APP/SGP_TOKEN)' });
            if (espelho.estaRodando()) return res.status(409).json({ erro: 'ja_em_execucao' });

            espelho.rodarEspelho(firebaseDb, { dataPath, origem: 'manual' })
                .catch(e => console.error('⚠️ espelho SGP (manual):', e.message));
            res.status(202).json({ iniciada: true });
        } catch (e) { falhou(res, e, 'sgp-espelho'); }
    });
};
