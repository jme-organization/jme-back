// middleware/auth.js
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// ── O segredo que assina o token ──────────────────────
// Antes daqui saia `JWT_SECRET || ADMIN_API_KEY || ADMIN_SENHA`, e o ultimo
// termo dessa lista era o problema: no caminho recomendado pelo proprio
// .env.example (so ADMIN_SENHA definida) o token do painel passava a ser
// assinado com a SENHA QUE UMA PESSOA DIGITA NUM FORMULARIO. Senha humana tem
// pouca entropia, e todo token emitido e um oraculo offline: quem pegasse um
// JWT valido podia quebrar a senha no proprio computador, sem tocar no servidor
// e sem estourar o rate limit do login — e a partir dai forjar tokens sozinho.
//
// Agora ha duas fontes, as duas com entropia de verdade:
//   1. JWT_SECRET do .env, se existir (continua sendo o jeito de invalidar
//      todas as sessoes de uma vez: troca a variavel, reinicia).
//   2. Um segredo de 256 bits sorteado no primeiro boot e guardado em
//      `config/jwt_secret` no Firestore. Sobrevive a restart do container (o
//      bot reinicia sozinho pelo watchdog; sortear em memoria derrubaria o
//      painel a cada reconexao) e nunca passa pela cabeca de ninguem.
//
// A senha do painel (ADMIN_SENHA) volta a ter um papel so: ser conferida no
// login. Ela nao assina mais nada.
const DOC_SEGREDO = { colecao: 'config', doc: 'jwt_secret' };

let segredoCarregado = null;   // string, quando ja resolvido
let carregando = null;         // Promise em andamento, pra nao sortear dois

const segredoJwt = () => process.env.JWT_SECRET || segredoCarregado;
// So a ADMIN_SENHA conta. A ADMIN_API_KEY saiu do projeto em 04/09/2026 (ver o
// bloco do x-api-key removido mais abaixo): enquanto ela existia, havia um
// segredo unico que abria a API inteira sem login e viajava em query string.
const temAlgumSegredo = () => !!process.env.ADMIN_SENHA;

// Le (ou cria) o segredo persistido. Chamado uma vez no boot pelo index.js.
// Falha aqui nao pode derrubar o processo — sem segredo o requireAuth responde
// 503, que e o mesmo comportamento de "sem autenticacao configurada": fecha.
async function carregarSegredo(db) {
    if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
    if (segredoCarregado) return segredoCarregado;
    if (carregando) return carregando;

    carregando = (async () => {
        const ref = db.collection(DOC_SEGREDO.colecao).doc(DOC_SEGREDO.doc);
        const doc = await ref.get();
        if (doc.exists && typeof doc.data().valor === 'string' && doc.data().valor.length >= 32) {
            segredoCarregado = doc.data().valor;
            console.log('🔐 Segredo do JWT carregado do Firestore.');
            return segredoCarregado;
        }
        const novo = crypto.randomBytes(32).toString('hex');
        await ref.set({ valor: novo, criado_em: new Date().toISOString() });
        segredoCarregado = novo;
        console.log('🔐 Segredo do JWT sorteado e gravado em config/jwt_secret (256 bits).');
        return segredoCarregado;
    })().catch(e => {
        console.error('🚨 Falha ao carregar o segredo do JWT:', e.message,
            '— o login fica indisponivel (503) ate isto resolver. Defina JWT_SECRET no .env para nao depender do Firestore.');
        carregando = null;
        return null;
    });

    return carregando;
}

// Comparacao de segredo em tempo constante. `a !== b` do JavaScript para no
// primeiro byte diferente, e a diferenca de tempo, medida muitas vezes, conta
// quantos caracteres do inicio ja estao certos.
function iguaisEmTempoConstante(a, b) {
    const bufA = Buffer.from(String(a ?? ''), 'utf8');
    const bufB = Buffer.from(String(b ?? ''), 'utf8');
    // timingSafeEqual exige mesmo tamanho; o hash iguala o comprimento sem
    // vazar o tamanho do segredo verdadeiro.
    const hashA = crypto.createHash('sha256').update(bufA).digest();
    const hashB = crypto.createHash('sha256').update(bufB).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

let jaAvisou = false;

module.exports = function requireAuth(req, res, next) {
    // Sem segredo configurado, a porta FECHA. A versao anterior deixava passar
    // com um aviso no log, e aviso no log nao protege nada: um .env que nao
    // carregou, uma variavel apagada por engano no deploy, e a base inteira de
    // clientes ficava legivel pela internet — em silencio, respondendo 200.
    // Abrir de proposito exige dizer isso em voz alta, com PERMITIR_API_ABERTA.
    if (!temAlgumSegredo()) {
        // A valvula de escape so existe em ambiente declarado como local. Notar
        // que a checagem e por lista de permissao, e nao `NODE_ENV !== 'production'`:
        // a imagem do bot nao define NODE_ENV nenhum, entao a forma negativa
        // daria "nao e producao" justamente na VPS — que e onde a valvula nao
        // pode funcionar. Assim, um .env copiado da maquina do dev pro servidor
        // nao abre nada: sem NODE_ENV=development, a flag e ignorada.
        const ambienteLocal = ['development', 'test'].includes(process.env.NODE_ENV);
        if (ambienteLocal && process.env.PERMITIR_API_ABERTA === 'true') {
            if (!jaAvisou) {
                jaAvisou = true;
                console.warn('🚨 API ABERTA por PERMITIR_API_ABERTA=true — sem autenticacao nenhuma. Isto nunca deve estar ligado em producao.');
            }
            return next();
        }
        if (!jaAvisou) {
            jaAvisou = true;
            console.error('🚨 API TRANCADA: ADMIN_SENHA nao esta definida no .env (a valvula PERMITIR_API_ABERTA=true so vale com NODE_ENV=development ou test).');
        }
        return res.status(503).json({ erro: 'Servidor sem autenticação configurada' });
    }

    // Aqui existia o atalho `x-api-key: <ADMIN_API_KEY>`, que valia em TODA a
    // API sem passar por login. Saiu em 04/09/2026, com a rota /qr, porque era
    // um segredo unico, eterno (nao expira, nao se revoga sem trocar o .env) e
    // que circulava em query string na rota do QR — quem lesse um log de proxy
    // ganhava a base inteira. O painel nunca precisou dele: usa o token do
    // login. Se alguma ferramenta externa aparecer precisando de acesso, o
    // caminho e emitir um token pelo /api/auth/login, nao ressuscitar a chave.

    // JWT do login do painel — unico caminho de autenticacao.
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7);
        const segredo = segredoJwt();
        // Sem segredo resolvido (Firestore fora do ar no boot) nao ha como
        // conferir token nenhum — responder 401 aqui faria o painel jogar o
        // token bom fora e mandar o dono relogar sem motivo.
        if (!segredo) return res.status(503).json({ erro: 'Servidor ainda inicializando a autenticação' });
        try {
            // `algorithms` explicito: sem ele a lib aceita qualquer HS*, e
            // amarrar o algoritmo e o que impede um token de trocar a regra do
            // jogo por conta propria.
            // O payload segue na requisicao (req.usuario); quem e a pessoa, o que
            // ela pode e se a sessao foi revogada e decidido no middleware/permissao.js.
            const sessao = classificarToken(jwt.verify(token, segredo, { algorithms: ['HS256'] }));
            if (sessao && tokenIaAceito(req, sessao)) {
                req.usuario = sessao;
                return next();
            }
        } catch (_) {}
    }

    return res.status(401).json({ erro: 'Não autorizado' });
};

// Tres formatos de token (plano acesso-e-auditoria, decisoes 3 e 5):
//   pessoa     { tipo:'pessoa', sub:<login>, nome, papeis, pops, v, jti } —
//              permissoes NAO vem do token: o middleware/permissao.js le o usuario.
//   emergencia { sub:'emergencia', emergencia:true, papeis:['emergencia'], jti } —
//              so emitido pela ADMIN_SENHA no /api/auth/login.
//   legado     { role:'admin', jti? } sem `sub` — o painel de hoje. Vale como dono
//              enquanto ACEITAR_TOKEN_LEGADO nao for 'false' (C3 desliga).
// Qualquer outro formato = 401.
const aceitarLegado = () => process.env.ACEITAR_TOKEN_LEGADO !== 'false';

function classificarToken(p) {
    if (!p || typeof p !== 'object') return null;
    if (p.tipo === 'pessoa' && typeof p.sub === 'string' && p.sub && p.sub !== 'emergencia') {
        return { ...p, tipo: 'pessoa' };
    }
    if (p.sub === 'emergencia' && p.emergencia === true) {
        return { ...p, tipo: 'emergencia', emergencia: true, papeis: ['emergencia'] };
    }
    if (p.sub === undefined && p.role === 'admin') {
        return aceitarLegado() ? { ...p, tipo: 'legado', legado: true, papeis: ['dono'] } : null;
    }
    return null;
}

// Token de execucao de acao da IA (issue #20, services/iaWhatsapp/executorAcoes.js):
// pessoa comum + `ia_acao`/`ia_rota`. So vale se TUDO bater:
//   - conexao direta de loopback (o Caddy fala com `app:3001` pela rede do
//     Docker, nunca de 127.0.0.1) e sem cabecalho de proxy;
//   - exatamente o metodo + caminho em que foi emitido;
//   - validade de no maximo 60 s;
//   - uma vez so (jti guardado em memoria ate expirar; o executor roda no
//     mesmo processo, entao a memoria do processo basta).
// Token sem nenhum dos dois campos = login normal, segue como sempre.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const VALIDADE_MAX_IA_S = 60;
const jtisIaUsados = new Map();   // jti -> expira (ms)

function tokenIaAceito(req, sessao) {
    if (sessao.ia_acao === undefined && sessao.ia_rota === undefined) return true;
    if (sessao.tipo !== 'pessoa' || typeof sessao.ia_acao !== 'string' || typeof sessao.ia_rota !== 'string') return false;
    if (typeof sessao.jti !== 'string' || !Number.isFinite(sessao.exp) || !Number.isFinite(sessao.iat)) return false;
    if (sessao.exp - sessao.iat > VALIDADE_MAX_IA_S) return false;
    if (!LOOPBACK.has(String(req.socket?.remoteAddress || ''))) return false;
    const h = req.headers || {};
    if (h['x-forwarded-for'] !== undefined || h.forwarded !== undefined || h['x-real-ip'] !== undefined) return false;
    if (`${req.method} ${req.path}` !== sessao.ia_rota) return false;
    const agora = Date.now();
    for (const [j, ate] of jtisIaUsados) if (ate <= agora) jtisIaUsados.delete(j);
    if (jtisIaUsados.has(sessao.jti)) return false;
    jtisIaUsados.set(sessao.jti, sessao.exp * 1000);
    return true;
}

module.exports.classificarToken = classificarToken;
module.exports.tokenIaAceito = tokenIaAceito;

module.exports.segredoJwt = segredoJwt;
module.exports.temAlgumSegredo = temAlgumSegredo;
module.exports.carregarSegredo = carregarSegredo;
module.exports.iguaisEmTempoConstante = iguaisEmTempoConstante;
