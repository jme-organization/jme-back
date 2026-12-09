// middleware/rateLimiter.js
const rateLimit = require('express-rate-limit');

const JANELA_MS = 15 * 60 * 1000;

// Limite de quem NAO mandou token (anonimo, varredura, forca bruta): 200 por IP
// a cada 15 min. O `trust proxy` (config/httpApp.js) faz o IP ser o do cliente,
// nao o do Caddy.
//
// 08/12/2026: este era o UNICO limite, e valia tambem pro painel logado. A casa
// toda do dono sai pelo mesmo IP, cada evento ao vivo do painel dispara releitura,
// e resolver ~300 conversas em sequencia estourou as 200 — o painel "morreu" com
// 429. Quem manda `Authorization: Bearer` pula este limite e cai no
// `limitePorPessoa`, que roda DEPOIS do login (precisa saber quem e). Token falso
// nao ganha nada: o requireAuth responde 401 antes de qualquer rota.
const limiter = rateLimit({
    windowMs: JANELA_MS,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas requisições. Tente novamente em alguns minutos.' },
    skip: (req) => {
        // Nao limita SSE (conexao longa) nem health check
        if (req.path === '/api/status-stream' || req.path === '/api/health') return true;
        const auth = req.headers?.authorization;
        return typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length > 20;
    },
});

// Limite de quem esta logado, por PESSOA (nao por IP): alto o bastante pra
// trabalho em lote no painel, e ainda um teto se um token vazar ou uma aba
// entrar em laco. Ajustavel por RATE_LIMIT_LOGADO.
const limitePorPessoa = rateLimit({
    windowMs: JANELA_MS,
    max: () => Math.max(100, parseInt(process.env.RATE_LIMIT_LOGADO, 10) || 3000),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitas requisições desta conta. Espere alguns minutos.' },
    keyGenerator: (req) => `pessoa:${req.usuario?.sub || req.usuario?.tipo || 'sem-id'}`,
    skip: (req) => !req.usuario,
    validate: { keyGeneratorIpFallback: false },
});

module.exports = limiter;
module.exports.limitePorPessoa = limitePorPessoa;
