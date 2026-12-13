// config/httpApp.js
// Montagem HTTP do app: proxy, CORS, rate limit, body parser, porta de auth e
// tratador de erro final. Mora fora do index.js para o teste de seguranca
// montar o MESMO pipeline sem subir WhatsApp nem Firestore.
const express = require('express');
const cors = require('cors');
const requireAuth = require('../middleware/auth');
const rateLimiter = require('../middleware/rateLimiter');
const permissao = require('../middleware/permissao');
const ticketSse = require('../services/ticketSse');

// /api/auth/login PRECISA ser publica: e a rota que entrega o token.
const PUBLIC_PATHS = ['/api/status', '/api/status-stream', '/api/health', '/api/auth/login'];
// Mesmo casamento do Express (barra final opcional, maiuscula indiferente).
// Upload em base64 (documento da A5, foto da OS na E3): teto de corpo proprio.
const ROTA_UPLOAD = /^\/api\/(cadastro\/clientes\/[^/]+\/documentos|atendimento\/os\/[^/]+\/fotos)\/?$/i;

function configurarHttp(app, opcoes = {}) {
    // Em producao o Express fica atras do Caddy, entao o IP do socket e sempre o do
    // proxy. Sem isto os dois rate limiters (o global e o do login) viravam UM
    // balde compartilhado pelo mundo inteiro. O valor e o numero de proxies
    // confiaveis a frente: 1 (Caddy). Fora do Docker, TRUST_PROXY=0 volta ao
    // comportamento antigo — nunca deixar alto sem proxy na frente, senao o
    // X-Forwarded-For do proprio atacante passa a valer.
    app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

    const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    // localhost so vale em ambiente declarado como local (lista de permissao,
    // nunca `!== 'production'`: a imagem pode subir sem NODE_ENV nenhum).
    const AMBIENTE_LOCAL = ['development', 'test'].includes(process.env.NODE_ENV);

    const origemPermitida = (origin) => {
        if (!origin) return true;
        if (AMBIENTE_LOCAL && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
        return ALLOWED_ORIGINS.includes(origin);
    };

    // Origem fora da lista e recusada aqui, com 403 e corpo fixo. Antes o `cors`
    // chamava callback(new Error(...)), e o tratador padrao do Express respondia
    // 500 com o STACK TRACE no corpo (ele so esconde o stack com NODE_ENV=production,
    // que a imagem do bot nao define).
    app.use((req, res, next) => {
        if (origemPermitida(req.headers.origin)) return next();
        return res.status(403).json({ erro: 'Origem não permitida' });
    });
    app.use(cors({ origin: (origin, cb) => cb(null, origemPermitida(origin)), credentials: true }));

    app.use(rateLimiter);
    app.use((req, res, next) => {
        if (req.path === '/api/status-stream') return portaSse(req, res, next);
        if (PUBLIC_PATHS.includes(req.path)) return next();
        requireAuth(req, res, next);
    });
    // Issue #27: o corpo so e lido DEPOIS da porta de auth (que olha so cabecalhos),
    // entao anonimo em rota protegida toma 401 sem o servidor parsear 7-10 MB.
    // Rotas publicas (login etc.) passam pela porta e seguem com o limite de sempre.
    // Revisao 2 do PR #83, item 1: o upload de documento (base64 de ate 5 MB = ~6,7 MB)
    // tem teto proprio de 7 MB; o resto segue com 10 MB. Passou = 413.
    const jsonUpload = express.json({ limit: '7mb' });
    const jsonPadrao = express.json({ limit: '10mb' });
    app.use((req, res, next) => (ROTA_UPLOAD.test(req.path) ? jsonUpload : jsonPadrao)(req, res, next));
    const formUpload = express.urlencoded({ extended: true, limit: '7mb' });
    const formPadrao = express.urlencoded({ extended: true, limit: '10mb' });
    app.use((req, res, next) => (ROTA_UPLOAD.test(req.path) ? formUpload : formPadrao)(req, res, next));

    // Logado: teto por pessoa (o anonimo ja passou pelo teto por IP acima).
    app.use(rateLimiter.limitePorPessoa);

    // Fatia E2 (OS): flag OS_ENABLED desligada = 404 em toda rota de OS, ANTES da
    // porta de permissao e da auditoria: nao le usuario e nao grava nada. Depois
    // do requireAuth de proposito (sem credencial continua 401, como toda rota).
    const OS = require('../services/atendimento/os');
    app.use((req, res, next) => {
        if (!OS.ehRotaDeOs(req.path) || OS.ligado()) return next();
        return res.status(404).json({ ok: false, erro: 'Ordens de servico desligadas (OS_ENABLED)', codigo: 'os_desligada' });
    });

    // Fatia E5 (issue #39): flag ATENDIMENTO_LEGADO_DESLIGADO (padrao desligada).
    // Ligada (true), escrita nas rotas antigas de instalacao e chamados responde
    // 410 Gone antes da porta de permissao e da auditoria. Leitura (GET/HEAD/OPTIONS) segue 200.
    const GRUPOS = require('../services/atendimento/grupos');
    app.use((req, res, next) => {
        if (!GRUPOS.legadoDesligado()) return next();
        if (['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || '').toUpperCase())) return next();
        const bloqueio = GRUPOS.rotaLegadoBloqueada(req.method, req.path);
        if (!bloqueio) return next();
        return res.status(410).json({ ok: false, erro: bloqueio.erro, codigo: 'rota_desativada', substituta: bloqueio.substituta });
    });

    // Porta de permissao (plano acesso-e-auditoria): pessoa -> permissao -> auditoria.
    // O banco vem do index.js; o teste instala o Firestore falso no config/firebase.
    const obterDb = () => opcoes.db || require('./firebase').db;
    app.use(permissao.criarCarregarUsuario(obterDb));
    app.use(permissao.criarAuditarNegado(obterDb));
    app.use(permissao.criarExigirPermissao(obterDb));
    app.use(permissao.criarAuditarEscrita(obterDb));
}

// SSE: com ticket (?t=, de POST /api/auth/ticket-sse) a conexao fica amarrada a
// pessoa e cai quando ela for revogada. Sem ticket, so enquanto SSE_PUBLICO nao
// for 'false' (o painel de hoje ainda nao pede ticket; a C3 fecha).
function portaSse(req, res, next) {
    const t = req.query?.t;
    if (t !== undefined) {
        const dono = ticketSse.consumir(typeof t === 'string' ? t : null);
        if (!dono) return res.status(401).json({ erro: 'Não autorizado' });
        req.usuarioSse = dono;
        return next();
    }
    if (process.env.SSE_PUBLICO === 'false') return res.status(401).json({ erro: 'Não autorizado' });
    return next();
}

// Registrar DEPOIS das rotas. Sem isto, erro que nao e tratado numa rota (JSON
// malformado no body, por exemplo) cai no tratador padrao do Express, que
// devolve o stack trace — com caminhos do servidor — quando NODE_ENV nao e
// 'production'.
function tratarErros(app) {
    app.use((err, req, res, next) => {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
        if (status === 500) console.error('❌ Erro nao tratado:', err?.stack || err);
        if (res.headersSent) return;
        res.status(status).json({ erro: status === 500 ? 'Erro interno no servidor' : 'Requisição inválida' });
    });
}

module.exports = { configurarHttp, tratarErros, PUBLIC_PATHS };
