// routes/auth.js
// Login por pessoa ({ login, senha }) e entrada de emergencia ({ senha } = ADMIN_SENHA).
// Plano: .specs/planos/acesso-e-auditoria.md (decisoes 2, 3, 4, 7, 15, 16).
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');

// A senha de emergencia e a ADMIN_SENHA, e so ela. A ADMIN_API_KEY saiu do
// projeto inteiro em 04/09/2026 junto com o atalho x-api-key e a rota /qr.
const senhaDoPainel = () => process.env.ADMIN_SENHA;
// Mesmo segredo que o requireAuth usa pra validar — importado de la, porque
// duas listas de fallback em arquivos diferentes e como token assinado com uma
// chave e conferido com outra: todo login vira 401 e ninguem entende por que.
// O segredo de assinatura NAO e a senha do painel: ver middleware/auth.js.
const { segredoJwt, iguaisEmTempoConstante } = require('../middleware/auth');
const usuarios = require('../services/usuarios');
const auditoria = require('../services/auditoria');
const avisoDono = require('../services/avisoDono');
const ticketSse = require('../services/ticketSse');
const { duracaoToken } = require('../config/papeis');
const { falhou } = require('../helpers/erroHttp');

const flag = (nome) => process.env[nome] !== 'false';

// Forca bruta no login (revisao de seguranca, itens 8-10, e rodada 2, 12-14).
// Em memoria: ha um processo so.
//   - 5 erros no mesmo login A PARTIR DO MESMO IP em 15 min -> 429 para esse par.
//   - Erros no login vindos de qualquer IP marcam a "proxima tentativa" daquele
//     login (250 ms dobrando a partir do 5o erro, teto 30 s): antes dela, 429
//     `login_aguarde` com Retry-After, sem conferir senha e sem segurar conexao.
//     Nunca trava o login de vez: o dono espera segundos, nao 15 minutos.
//   - Mapas com teto de chaves e poda periodica: login invalido nem entra.
//   - Entrada de emergencia (ADMIN_SENHA): trava POR IP (5 erros/hora) e por
//     sub-rede /24 (20 erros/hora), nunca para o mundo; aviso no WhatsApp do
//     dono no 5o erro da hora (de qualquer origem) e a cada 20.
//   - LOGIN_EMERGENCIA=false responde igual a senha errada, mesma frase.
const JANELA_MS = 15 * 60 * 1000;
const MAX_ERROS_LOGIN = 5;
const MAX_CHAVES = 5000;
const ESPERA_BASE_MS = 250;
const ESPERA_MAX_MS = 30 * 1000;
const JANELA_EMERGENCIA_MS = 60 * 60 * 1000;
const MAX_ERROS_EMERGENCIA_IP = 5;
const MAX_ERROS_EMERGENCIA_REDE = 20;
const AVISO_ERROS_EMERGENCIA = 5;
const AVISO_A_CADA = 20;
const MAX_SENHA = 1024;

const errosPorParLoginIp = new Map();   // `${login}|${ip}` -> [ms]
const errosPorLogin = new Map();        // login -> [ms], de qualquer IP
const proximaTentativa = new Map();     // login -> ms
const errosEmergenciaIp = new Map();    // ip -> [ms]
const errosEmergenciaRede = new Map();  // sub-rede -> [ms]
let errosEmergencia = [];               // [ms], todas as origens (so para o aviso)
let relogio = () => Date.now();

function recentes(mapa, chave, janela = JANELA_MS) {
    const agora = relogio();
    const lista = (mapa.get(chave) || []).filter((t) => agora - t < janela);
    if (lista.length) mapa.set(chave, lista); else mapa.delete(chave);
    return lista;
}

function limitar(mapa) {
    while (mapa.size > MAX_CHAVES) mapa.delete(mapa.keys().next().value);
}

function anotar(mapa, chave, janela = JANELA_MS) {
    const lista = recentes(mapa, chave, janela);
    lista.push(relogio());
    mapa.delete(chave);              // reinsere no fim: a ordem do Map e a idade
    mapa.set(chave, lista);
    limitar(mapa);
}

function podarErros() {
    for (const mapa of [errosPorParLoginIp, errosPorLogin]) for (const k of [...mapa.keys()]) recentes(mapa, k);
    for (const mapa of [errosEmergenciaIp, errosEmergenciaRede]) for (const k of [...mapa.keys()]) recentes(mapa, k, JANELA_EMERGENCIA_MS);
    const agora = relogio();
    for (const [k, ate] of proximaTentativa) if (ate <= agora) proximaTentativa.delete(k);
    errosEmergencia = errosEmergencia.filter((t) => agora - t < JANELA_EMERGENCIA_MS);
}
setInterval(podarErros, 5 * 60 * 1000).unref();

const esperaDoLogin = (erros) => (erros < MAX_ERROS_LOGIN ? 0 : Math.min(ESPERA_BASE_MS * 2 ** (erros - MAX_ERROS_LOGIN), ESPERA_MAX_MS));

/** Sub-rede de um IP: /24 no IPv4, /64 no IPv6. */
function subRede(ip) {
    const s = String(ip || '').replace(/^::ffff:/i, '');
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return s.split('.').slice(0, 3).join('.');
    return s.split(':').slice(0, 4).join(':');
}

function assinar(payload, expiresIn) {
    return jwt.sign({ ...payload, jti: crypto.randomUUID() }, segredoJwt(), { expiresIn, algorithm: 'HS256' });
}

function tokenDaPessoa(u) {
    const expiraEm = duracaoToken(u.papeis);
    const token = assinar({
        tipo: 'pessoa', sub: u.id, nome: u.nome, papeis: u.papeis || [], pops: u.pops || [], v: Number(u.versao_token) || 1,
    }, expiraEm);
    return { token, expiraEm };
}

/** O que o painel precisa saber de quem entrou. */
function eu(req) {
    const a = req.acesso;
    const ator = req.ator || {};
    return {
        id: ator.id,
        nome: ator.nome,
        papeis: ator.papeis || [],
        acesso_total: Boolean(a?.acessoTotal),
        dono: Boolean(a?.ehDono),
        permissoes: a?.acessoTotal ? ['*'] : [...(a?.permissoes || [])].sort(),
        limites: a?.acessoTotal ? null : (a?.limites || {}),
        pops: a?.pops === null || a?.pops === undefined ? ['*'] : a.pops,
        trocar_senha: Boolean(ator.trocar_senha),
        emergencia: Boolean(ator.emergencia),
        legado: Boolean(ator.legado),
        flags: {
            permissoes_ativas: flag('PERMISSOES_ATIVAS'),
            sse_publico: flag('SSE_PUBLICO'),
            aceitar_token_legado: flag('ACEITAR_TOKEN_LEGADO'),
        },
    };
}

module.exports = function(app, ctx = {}) {
    const obterDb = () => ctx.db || require('../config/firebase').db;
    const registrar = (dados) => auditoria.registrar(obterDb(), dados)
        .catch((e) => console.error('⚠️ auditoria (login):', e.message));

    // Sem isso, a senha e um alvo de forca bruta a velocidade de rede.
    const limitePorIp = rateLimit({
        windowMs: JANELA_MS,
        limit: 10,
        standardHeaders: true,
        legacyHeaders: false,
        message: { erro: 'Muitas tentativas. Espere 15 minutos.' },
    });

    app.post('/api/auth/login', limitePorIp, async (req, res) => {
        const { login, senha } = req.body || {};
        if (!senhaDoPainel()) {
            // Sem ADMIN_SENHA o requireAuth fecha a API inteira (503).
            return res.status(500).json({ erro: 'Servidor sem senha configurada' });
        }
        if (!segredoJwt()) {
            // Segredo persistido ainda nao carregou (Firestore fora do ar no boot).
            return res.status(503).json({ erro: 'Servidor ainda inicializando a autenticação' });
        }

        // ── login por pessoa ──
        if (login !== undefined && login !== null && login !== '') {
            // Formato antes de contar ou auditar: login fora do padrao nao vira
            // chave de mapa nem registro (so o motivo).
            const id = typeof login === 'string' && login.length <= 64 ? usuarios.normalizarLogin(login) : '';
            if (!usuarios.loginValido(id) || typeof senha !== 'string' || !senha || senha.length > MAX_SENHA) {
                registrar({ usuario_id: null, ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'recusado', motivo: 'formato_invalido', status_http: 401 });
                return res.status(401).json({ erro: 'Usuário ou senha inválidos' });
            }
            const par = `${id}|${req.ip}`;
            if (recentes(errosPorParLoginIp, par).length >= MAX_ERROS_LOGIN) {
                registrar({ usuario_id: id, ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'bloqueado', status_http: 429 });
                return res.status(429).json({ erro: 'Muitas tentativas neste usuário. Espere 15 minutos.' });
            }
            const ate = proximaTentativa.get(id) || 0;
            if (ate > relogio()) {
                const ms = ate - relogio();
                registrar({ usuario_id: id, ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'aguarde', status_http: 429 });
                res.set('Retry-After', String(Math.ceil(ms / 1000)));
                return res.status(429).json({ erro: 'Muitas tentativas neste usuário. Espere alguns segundos.', codigo: 'login_aguarde', espere_ms: ms });
            }
            let u;
            try {
                u = await usuarios.autenticar(obterDb(), id, senha);
            } catch (e) {
                return falhou(res, e, 'auth/login');
            }
            if (!u) {
                anotar(errosPorParLoginIp, par);
                anotar(errosPorLogin, id);
                const espera = esperaDoLogin(recentes(errosPorLogin, id).length);
                if (espera) { proximaTentativa.delete(id); proximaTentativa.set(id, relogio() + espera); limitar(proximaTentativa); }
                console.warn(`🔒 Login recusado (ip ${req.ip})`);
                registrar({ usuario_id: id, ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'recusado', status_http: 401 });
                return res.status(401).json({ erro: 'Usuário ou senha inválidos' });
            }
            errosPorParLoginIp.delete(par);
            const { token, expiraEm } = tokenDaPessoa(u);
            registrar({ usuario_id: u.id, nome: u.nome, papeis: u.papeis, ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'ok', status_http: 200 });
            return res.json({ token, expiraEm, usuario: usuarios.publico(u), trocar_senha: u.trocar_senha === true });
        }

        // ── entrada de emergencia (ADMIN_SENHA) ──
        // Desligada: mesma frase e mesmo custo da senha errada (a comparacao roda
        // e e descartada), sem contar erro — nao vira oraculo de "esta ligada?".
        if (!flag('LOGIN_EMERGENCIA')) {
            iguaisEmTempoConstante(typeof senha === 'string' ? senha.slice(0, MAX_SENHA) : '', senhaDoPainel());
            registrar({ usuario_id: 'emergencia', ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'desligado', status_http: 401, emergencia: true });
            return res.status(401).json({ erro: 'Senha inválida' });
        }
        const ip = String(req.ip || '');
        const rede = subRede(ip);
        if (recentes(errosEmergenciaIp, ip, JANELA_EMERGENCIA_MS).length >= MAX_ERROS_EMERGENCIA_IP
            || recentes(errosEmergenciaRede, rede, JANELA_EMERGENCIA_MS).length >= MAX_ERROS_EMERGENCIA_REDE) {
            // Trava a emergencia SO para esta origem; nem confere a senha.
            registrar({ usuario_id: 'emergencia', ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'bloqueado', status_http: 429, emergencia: true });
            return res.status(429).json({ erro: 'Muitas tentativas a partir desta rede. Tente mais tarde ou entre com seu usuário.', codigo: 'emergencia_travada' });
        }
        // Comparacao em tempo constante: `senha !== esperada` para no primeiro
        // byte diferente, e medir esse tempo revela o comeco da senha.
        if (typeof senha !== 'string' || !senha || senha.length > MAX_SENHA || !iguaisEmTempoConstante(senha, senhaDoPainel())) {
            console.warn(`🔒 Login recusado (ip ${req.ip})`);
            const agoraMs = relogio();
            anotar(errosEmergenciaIp, ip, JANELA_EMERGENCIA_MS);
            anotar(errosEmergenciaRede, rede, JANELA_EMERGENCIA_MS);
            errosEmergencia = errosEmergencia.filter((t) => agoraMs - t < JANELA_EMERGENCIA_MS);
            errosEmergencia.push(agoraMs);
            registrar({ usuario_id: 'emergencia', ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'recusado', status_http: 401, emergencia: true });
            const n = errosEmergencia.length;
            if (n === AVISO_ERROS_EMERGENCIA || n % AVISO_A_CADA === 0) {
                // avisoDono usa comTimeout e nunca lanca; o .catch e so cinto.
                avisoDono.avisar('emergencia_forca_bruta',
                    `⚠️ ${n} senhas erradas na entrada de emergência do painel JME na última hora (último IP ${req.ip}). `
                    + `Cada IP trava com ${MAX_ERROS_EMERGENCIA_IP} erros e cada rede /24 com ${MAX_ERROS_EMERGENCIA_REDE}; seu usuário continua entrando. `
                    + 'Se não foi você, troque a ADMIN_SENHA.')
                    .catch(() => {});
            }
            return res.status(401).json({ erro: 'Senha inválida' });
        }
        // Enquanto o painel antigo (que so manda { senha }) estiver no ar, a
        // emergencia dura 7 d como o token de hoje; com o legado desligado (C3), 12 h.
        const expiraEm = flag('ACEITAR_TOKEN_LEGADO') ? '7d' : '12h';
        const token = assinar({ sub: 'emergencia', emergencia: true, papeis: ['emergencia'], nome: 'Entrada de emergencia' }, expiraEm);
        registrar({ usuario_id: 'emergencia', nome: 'Entrada de emergencia', papeis: ['emergencia'], ip: req.ip, metodo: 'POST', rota: '/api/auth/login', acao: 'login', resultado: 'ok', status_http: 200, emergencia: true });
        const quando = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 16);
        avisoDono.avisar('login_emergencia', `🔐 Entrada de emergência usada no painel JME (${quando} BRT, IP ${req.ip}). Se não foi você, troque a ADMIN_SENHA e o JWT_SECRET.`)
            .catch(() => {});
        return res.json({ token, expiraEm, emergencia: true });
    });

    // Passa pelo requireAuth global, entao responder 200 aqui ja prova que o
    // token que veio no Authorization vale.
    app.get('/api/auth/verificar', (req, res) => res.json({ ok: true }));

    app.get('/api/auth/eu', (req, res) => res.json(eu(req)));

    app.post('/api/auth/trocar-senha', async (req, res) => {
        if (req.usuario?.tipo !== 'pessoa') return res.status(400).json({ erro: 'Só para usuário com login', codigo: 'nao_e_pessoa' });
        const { senha_atual, senha_nova } = req.body || {};
        try {
            const u = await usuarios.trocarSenha(obterDb(), req.ator.id, senha_atual, senha_nova);
            const { token, expiraEm } = tokenDaPessoa(u);
            return res.json({ ok: true, token, expiraEm });
        } catch (e) {
            if (e instanceof usuarios.ErroUsuario) return res.status(e.status).json({ erro: e.message, codigo: e.codigo });
            return falhou(res, e, 'auth/trocar-senha');
        }
    });

    app.post('/api/auth/ticket-sse', (req, res) => {
        const ator = req.ator || {};
        res.json(ticketSse.emitir({ uid: ator.id, v: req.usuario?.v ?? null, nome: ator.nome }));
    });

    app.post('/api/auth/sair-de-todos', async (req, res) => {
        if (req.usuario?.tipo !== 'pessoa') {
            return res.status(400).json({ erro: 'Token de emergência/antigo não se revoga por aqui: troque o JWT_SECRET', codigo: 'nao_e_pessoa' });
        }
        try {
            // As PROPRIAS sessoes: qualquer pessoa pode, inclusive administrador
            // (que nao pode mexer em conta de acesso total de outro).
            await usuarios.revogarProprias(obterDb(), req.ator.id);
            return res.json({ ok: true });
        } catch (e) {
            if (e instanceof usuarios.ErroUsuario) return res.status(e.status).json({ erro: e.message, codigo: e.codigo });
            return falhou(res, e, 'auth/sair-de-todos');
        }
    });
};

module.exports._limparErrosLogin = () => {
    for (const m of [errosPorLogin, errosPorParLoginIp, proximaTentativa, errosEmergenciaIp, errosEmergenciaRede]) m.clear();
    errosEmergencia = [];
};
module.exports._definirRelogio = (fn) => { relogio = fn || (() => Date.now()); };
module.exports._podarErros = podarErros;
module.exports._anotarErroLogin = (login, ip) => { anotar(errosPorParLoginIp, `${login}|${ip}`); anotar(errosPorLogin, login); };
module.exports._tamanhoErros = () => ({
    pares: errosPorParLoginIp.size, logins: errosPorLogin.size, aguarde: proximaTentativa.size,
    emergencia: errosEmergencia.length, emergencia_ips: errosEmergenciaIp.size, emergencia_redes: errosEmergenciaRede.size,
});
module.exports._subRede = subRede;
module.exports.MAX_CHAVES_ERROS = MAX_CHAVES;
