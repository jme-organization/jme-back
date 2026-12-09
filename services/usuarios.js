// services/usuarios.js
// Pessoas do painel: login unico (id do documento = login), senha em scrypt,
// papeis + extras/negadas + pops + limites. Unico modulo que escreve em `usuarios`.
//
// Travas (respostas do dono, 06/12/2026):
//   - ninguem concede permissao, POP ou limite que nao tem;
//   - so o dono (ou a emergencia/token legado, que sao o dono) cria ou altera
//     conta de ACESSO TOTAL;
//   - ninguem mexe no dono, a nao ser o proprio dono/emergencia; e nem eles
//     tiram o papel de dono ou desativam o dono pela API (dono trancado e o
//     pior caso, e a ADMIN_SENHA e a saida).
'use strict';

const crypto = require('node:crypto');
const senhas = require('./senha');
const { PAPEIS, PERMISSOES, LIMITES_ZERO, papelValido, permissaoValida, resolverAcesso, limiteDe } = require('../config/papeis');

const COLECAO = 'usuarios';
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,39}$/;
const CACHE_MS = 60 * 1000;

let relogio = () => Date.now();
const cache = new Map(); // id -> { dados, ate }

class ErroUsuario extends Error {
    constructor(status, codigo, mensagem) {
        super(mensagem);
        this.status = status;
        this.codigo = codigo;
    }
}
const erro = (status, codigo, mensagem) => new ErroUsuario(status, codigo, mensagem);

const normalizarLogin = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const loginValido = (id) => typeof id === 'string' && LOGIN_RE.test(id);
const textoCurto = (v, max = 80) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const listaTexto = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))] : null);

/** O que pode sair na API: nunca o hash. */
function publico(u) {
    if (!u) return null;
    const { senha_hash, ...resto } = u;
    const acesso = resolverAcesso(u);
    return {
        ...resto,
        acesso_total: acesso.acessoTotal,
        permissoes_efetivas: acesso.acessoTotal ? ['*'] : [...acesso.permissoes].sort(),
        limites_efetivos: acesso.acessoTotal ? null : acesso.limites,
    };
}

async function obter(db, id, { semCache = false } = {}) {
    const chave = normalizarLogin(id);
    if (!chave) return null;
    const agora = relogio();
    const guardado = cache.get(chave);
    if (!semCache && guardado && guardado.ate > agora) return guardado.dados;
    const doc = await db.collection(COLECAO).doc(chave).get();
    const dados = doc.exists ? { id: doc.id, ...doc.data() } : null;
    cache.set(chave, { dados, ate: agora + CACHE_MS });
    return dados;
}

function limparCache(id) {
    if (id === undefined) cache.clear();
    else cache.delete(normalizarLogin(id));
}

async function listar(db) {
    const snap = await db.collection(COLECAO).orderBy('login').limit(200).get();
    return snap.docs.map((d) => publico({ id: d.id, ...d.data() }));
}

// ── validacao do que o painel manda ──

/** Monta o "acesso" de um formulario: acesso_total OU papel limitado + ajustes. */
function lerAcesso(corpo, atual = null) {
    const saida = {};
    if (corpo.acesso_total === true) {
        saida.papeis = ['administrador'];
    } else if (corpo.papel !== undefined || corpo.papeis !== undefined || corpo.acesso_total === false) {
        const papeis = corpo.papeis !== undefined ? listaTexto(corpo.papeis) : (corpo.papel ? [String(corpo.papel)] : []);
        if (!papeis || !papeis.length) throw erro(400, 'papel_obrigatorio', 'Escolha acesso total ou um papel');
        for (const p of papeis) {
            if (!papelValido(p) || !PAPEIS[p].atribuivel) throw erro(400, 'papel_invalido', `Papel invalido: ${p}`);
        }
        if (corpo.acesso_total === false && papeis.some((p) => PAPEIS[p].acessoTotal)) {
            throw erro(400, 'papel_invalido', 'acesso_total:false com papel de acesso total');
        }
        saida.papeis = papeis;
    }
    for (const campo of ['extras', 'negadas']) {
        if (corpo[campo] === undefined) continue;
        const l = listaTexto(corpo[campo]);
        if (!l) throw erro(400, `${campo}_invalido`, `${campo} precisa ser lista`);
        const ruim = l.find((p) => !permissaoValida(p));
        if (ruim) throw erro(400, 'permissao_invalida', `Permissao desconhecida: ${ruim}`);
        const soTotal = campo === 'extras' && l.find((p) => PERMISSOES[p].soAcessoTotal);
        if (soTotal) throw erro(400, 'permissao_so_acesso_total', `Permissao so de acesso total, nao vale avulsa: ${soTotal}`);
        saida[campo] = l;
    }
    if (corpo.pops !== undefined) {
        const l = listaTexto(corpo.pops);
        if (!l) throw erro(400, 'pops_invalido', 'pops precisa ser lista (["*"] = todos)');
        saida.pops = l.includes('*') ? ['*'] : l.map((p) => p.slice(0, 60));
    }
    if (corpo.limites !== undefined) {
        if (!corpo.limites || typeof corpo.limites !== 'object' || Array.isArray(corpo.limites)) {
            throw erro(400, 'limites_invalido', 'limites precisa ser objeto');
        }
        const lim = {};
        for (const [k, v] of Object.entries(corpo.limites)) {
            if (!(k in LIMITES_ZERO)) throw erro(400, 'limite_invalido', `Limite desconhecido: ${k}`);
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0 || n > 3650) throw erro(400, 'limite_invalido', `Limite fora da faixa: ${k}`);
            lim[k] = n;
        }
        saida.limites = lim;
    }
    // acesso total nao carrega ajuste avulso (e tudo)
    const papeisFinais = saida.papeis || atual?.papeis || [];
    if (papeisFinais.some((p) => PAPEIS[p]?.acessoTotal)) {
        saida.extras = []; saida.negadas = []; saida.limites = {}; saida.pops = ['*'];
    }
    return saida;
}

/**
 * Trava de concessao. `ator` = { id, acesso } da requisicao; `antes`/`depois` =
 * documento do alvo (antes null na criacao).
 */
function autorizarMudanca(ator, antes, depois, { mexeEmAcesso = true } = {}) {
    const alvoEraDono = Boolean(antes?.papeis?.includes('dono'));
    if (alvoEraDono) {
        if (!ator.acesso.ehDono) throw erro(403, 'dono_intocavel', 'Ninguem altera o dono, so ele mesmo');
        if (mexeEmAcesso && JSON.stringify([...(depois.papeis || [])].sort()) !== JSON.stringify([...antes.papeis].sort())) {
            throw erro(403, 'dono_intocavel', 'O papel de dono nao muda pela API');
        }
        if (depois.ativo === false) throw erro(403, 'dono_intocavel', 'O dono nao pode ser desativado pela API');
        return;
    }
    const acessoAntes = antes ? resolverAcesso(antes) : null;
    const acessoDepois = resolverAcesso(depois);
    if ((acessoAntes?.acessoTotal || acessoDepois.acessoTotal) && !ator.acesso.ehDono) {
        throw erro(403, 'so_dono', 'So o dono cria ou altera conta de acesso total');
    }
    if (ator.acesso.acessoTotal) return;

    // Ator limitado: so gerencia quem cabe dentro do acesso dele, e o alvo nunca
    // termina com mais do que o ator tem (vale tambem para desativar/resetar).
    if (acessoAntes) cabeNoAtor(ator, acessoAntes, 'gerenciar quem tem mais acesso que voce');
    if (mexeEmAcesso) cabeNoAtor(ator, acessoDepois, 'conceder o que nao tem');
}

function cabeNoAtor(ator, acesso, frase) {
    const sobra = [...acesso.permissoes].filter((p) => !ator.acesso.permissoes.has(p));
    if (sobra.length) throw erro(403, 'concessao_negada', `Voce nao pode ${frase}: ${sobra.join(', ')}`);
    if (ator.acesso.pops !== null) {
        if (acesso.pops === null) throw erro(403, 'concessao_negada', `Voce nao pode ${frase}: todos os POPs`);
        const fora = acesso.pops.filter((p) => !ator.acesso.pops.includes(p));
        if (fora.length) throw erro(403, 'concessao_negada', `POP fora do seu acesso: ${fora.join(', ')}`);
    }
    for (const [k, v] of Object.entries(acesso.limites)) {
        if (v > limiteDe(ator.acesso, k)) throw erro(403, 'concessao_negada', `Limite acima do seu: ${k}`);
    }
}

async function criar(db, corpo = {}, ator) {
    const login = normalizarLogin(corpo.login);
    if (!LOGIN_RE.test(login)) throw erro(400, 'login_invalido', 'Login: 3 a 40 caracteres, letras minusculas, numeros, ponto, hifen ou _');
    if (login === 'emergencia') throw erro(400, 'login_invalido', 'Login reservado');
    const nome = textoCurto(corpo.nome);
    if (!nome) throw erro(400, 'nome_obrigatorio', 'Nome obrigatorio');
    const acesso = lerAcesso(corpo);
    if (!acesso.papeis) throw erro(400, 'papel_obrigatorio', 'Escolha acesso total ou um papel');

    let senhaInicial = corpo.senha;
    let temporaria = null;
    if (senhaInicial === undefined || senhaInicial === null || senhaInicial === '') {
        temporaria = senhas.senhaTemporaria();
        senhaInicial = temporaria;
    } else {
        const problema = senhas.problemaNaSenha(senhaInicial);
        if (problema) throw erro(400, 'senha_fraca', problema);
    }

    const doc = {
        login, nome,
        papeis: acesso.papeis,
        extras: acesso.extras || [],
        negadas: acesso.negadas || [],
        pops: acesso.pops || ['*'],
        limites: acesso.limites || {},
        telefone: textoCurto(corpo.telefone, 20) || null,
        // POP do relatorio semanal de rede (socio): o que ele recebe no WhatsApp.
        pop_relatorio: textoCurto(corpo.pop_relatorio, 60) || null,
        ativo: true,
        versao_token: 1,
        trocar_senha: true,
        criado_por: ator?.id || null,
        criado_em: new Date().toISOString(),
        atualizado_em: null,
        ultimo_login: null,
    };
    autorizarMudanca(ator, null, doc);
    doc.senha_hash = await senhas.gerarHash(senhaInicial);

    const ref = db.collection(COLECAO).doc(login);
    await db.runTransaction(async (tx) => {
        const existente = await tx.get(ref);
        if (existente.exists) throw erro(409, 'login_em_uso', 'Login ja existe');
        tx.set(ref, doc);
    });
    limparCache(login);
    return { usuario: publico({ id: login, ...doc }), senha_temporaria: temporaria };
}

async function exigir(db, id) {
    const u = await obter(db, id, { semCache: true });
    if (!u) throw erro(404, 'nao_encontrado', 'Usuario nao encontrado');
    return u;
}

async function gravar(db, id, mudancas) {
    await db.collection(COLECAO).doc(id).update({ ...mudancas, atualizado_em: new Date().toISOString() });
    limparCache(id);
    return exigir(db, id);
}

async function atualizar(db, id, corpo = {}, ator) {
    const antes = await exigir(db, id);
    const mudancas = lerAcesso(corpo, antes);
    if (corpo.nome !== undefined) {
        const nome = textoCurto(corpo.nome);
        if (!nome) throw erro(400, 'nome_obrigatorio', 'Nome obrigatorio');
        mudancas.nome = nome;
    }
    if (corpo.telefone !== undefined) mudancas.telefone = textoCurto(corpo.telefone, 20) || null;
    if (corpo.pop_relatorio !== undefined) mudancas.pop_relatorio = textoCurto(corpo.pop_relatorio, 60) || null;
    const depois = { ...antes, ...mudancas };
    autorizarMudanca(ator, antes, depois);
    if (!Object.keys(mudancas).length) return publico(antes);
    // Mudou acesso: as sessoes abertas passam a valer o novo acesso no proximo
    // pedido (o acesso e lido do documento, nao do token). Limpa o cache ja.
    return publico(await gravar(db, antes.id, mudancas));
}

async function revogarSessoes(db, id, ator, extra = {}) {
    const antes = await exigir(db, id);
    autorizarMudanca(ator, antes, { ...antes, ...extra }, { mexeEmAcesso: false });
    const depois = await gravar(db, antes.id, { ...extra, versao_token: (Number(antes.versao_token) || 1) + 1 });
    try { require('./sseService').fecharDoUsuario?.(antes.id); } catch (_) {}
    return publico(depois);
}

/** "Sair de todos" da propria pessoa: sem trava de concessao (e a conta dela). */
async function revogarProprias(db, id) {
    const antes = await exigir(db, id);
    const depois = await gravar(db, antes.id, { versao_token: (Number(antes.versao_token) || 1) + 1 });
    try { require('./sseService').fecharDoUsuario?.(antes.id); } catch (_) {}
    return publico(depois);
}

const desativar = (db, id, ator) => revogarSessoes(db, id, ator, { ativo: false });
const reativar = (db, id, ator) => revogarSessoes(db, id, ator, { ativo: true });

/**
 * Reset de senha por outra pessoa (resposta do dono, revisao de seguranca (b)):
 *   - conta que gerencia usuarios (usuarios.gerenciar) so e resetada por quem tem
 *     acesso total (dono/administrador; conta de acesso total, so o dono) — um
 *     gerente limitado nao toma a conta de outro gerente;
 *   - todo reset obriga trocar a senha no proximo login (`trocar_senha`), entao
 *     quem entrar com a temporaria tem que criar outra, e a pessoa real percebe
 *     (a senha dela parou de valer); a temporaria sai na resposta UMA vez e nao
 *     e guardada; o documento e a auditoria dizem quem resetou.
 */
async function resetarSenha(db, id, ator) {
    const antes = await exigir(db, id);
    autorizarMudanca(ator, antes, antes, { mexeEmAcesso: false });
    const alvo = resolverAcesso(antes);
    if ((alvo.acessoTotal || alvo.permissoes.has('usuarios.gerenciar')) && !ator.acesso.acessoTotal) {
        throw erro(403, 'reset_restrito', 'So dono ou administrador reseta a senha de quem gerencia usuarios');
    }
    const temporaria = senhas.senhaTemporaria();
    const senha_hash = await senhas.gerarHash(temporaria);
    const depois = await gravar(db, antes.id, {
        senha_hash, trocar_senha: true, versao_token: (Number(antes.versao_token) || 1) + 1,
        senha_resetada_por: ator?.nome || ator?.id || null, senha_resetada_por_id: ator?.id || null,
        senha_resetada_em: new Date().toISOString(),
    });
    try { require('./sseService').fecharDoUsuario?.(antes.id); } catch (_) {}
    return { usuario: publico(depois), senha_temporaria: temporaria };
}

/** Troca pela propria pessoa. Soma versao: as outras sessoes dela caem. */
async function trocarSenha(db, id, atual, nova) {
    const u = await exigir(db, id);
    if (!(await senhas.conferir(atual, u.senha_hash))) throw erro(401, 'senha_atual_errada', 'Senha atual nao confere');
    const problema = senhas.problemaNaSenha(nova);
    if (problema) throw erro(400, 'senha_fraca', problema);
    if (nova === atual) throw erro(400, 'senha_igual', 'A senha nova precisa ser diferente');
    return gravar(db, u.id, {
        senha_hash: await senhas.gerarHash(nova), trocar_senha: false,
        versao_token: (Number(u.versao_token) || 1) + 1,
    });
}

/** Login. Devolve o usuario ou null (inexistente, inativo ou senha errada), em tempo parecido. */
async function autenticar(db, login, senha) {
    const id = normalizarLogin(login);
    const u = LOGIN_RE.test(id) ? await obter(db, id, { semCache: true }) : null;
    const ok = await senhas.conferir(senha, u?.senha_hash);
    if (!u || !ok || u.ativo === false) return null;
    try {
        await db.collection(COLECAO).doc(u.id).update({ ultimo_login: new Date().toISOString() });
    } catch (_) {}
    return u;
}

/** Bootstrap do dono (scripts/criarDono.js). Recusa se ja houver dono com esse login. */
async function criarDono(db, { login, nome, senha }) {
    const id = normalizarLogin(login);
    if (!LOGIN_RE.test(id)) throw erro(400, 'login_invalido', 'Login invalido');
    const problema = senhas.problemaNaSenha(senha);
    if (problema) throw erro(400, 'senha_fraca', problema);
    const doc = {
        login: id, nome: textoCurto(nome) || id, papeis: ['dono'], extras: [], negadas: [], pops: ['*'], limites: {},
        telefone: null, ativo: true, versao_token: 1, trocar_senha: false, criado_por: 'scripts/criarDono.js',
        criado_em: new Date().toISOString(), atualizado_em: null, ultimo_login: null,
        senha_hash: await senhas.gerarHash(senha),
    };
    const ref = db.collection(COLECAO).doc(id);
    await db.runTransaction(async (tx) => {
        const existente = await tx.get(ref);
        if (existente.exists) throw erro(409, 'login_em_uso', 'Login ja existe');
        tx.set(ref, doc);
    });
    limparCache(id);
    return publico({ id, ...doc });
}

module.exports = {
    COLECAO, ErroUsuario, LOGIN_RE, normalizarLogin, loginValido, publico, obter, limparCache, listar,
    criar, atualizar, revogarSessoes, revogarProprias, desativar, reativar, resetarSenha, trocarSenha, autenticar, criarDono,
    autorizarMudanca, lerAcesso,
    _definirRelogio: (fn) => { relogio = fn || (() => Date.now()); },
    _novoJti: () => crypto.randomUUID(),
};
