// test/acesso.test.js — login por pessoa, emergencia, revogacao, usuarios e SSE
// (plano acesso-e-auditoria, C0-C2).
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso();
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');

const H = require('./helpers/acessoApp');
const senhas = require('../services/senha');
const usuarios = require('../services/usuarios');
const ticketSse = require('../services/ticketSse');
const avisoDono = require('../services/avisoDono');
const { resolverAcesso } = require('../config/papeis');

let silencio, app;
const enviados = [];
before(() => {
    silencio = capturarConsole();
    avisoDono.configurar({
        getClient: () => ({ sendMessage: async (para, texto) => { enviados.push({ para, texto }); } }),
        administradores: ['5599999990000@c.us'],
    });
    app = H.montarApp(db, { reais: ['auth', 'usuarios', 'permissoes'] });
});
after(() => { silencio.restaurar(); avisoDono.configurar({}); });
beforeEach(() => {
    for (const k of ['PERMISSOES_ATIVAS', 'ACEITAR_TOKEN_LEGADO', 'LOGIN_EMERGENCIA', 'SSE_PUBLICO', 'AUDITORIA_ATIVA']) delete process.env[k];
    require('../routes/auth')._limparErrosLogin();
});

const bearer = (t) => `Bearer ${t}`;
const chamar = (metodo, caminho, token, corpo = {}) => {
    const r = H.req(app, metodo, caminho);
    if (token) r.set('Authorization', bearer(token));
    return r.send(corpo);
};
const auditoriaDe = (filtro) => db._docs('auditoria').map(([, d]) => d).filter(filtro);

async function criarComSenha(login, papeis, senha = 'senha-forte-123', extra = {}) {
    return H.gravarUsuario(db, { login, papeis, senha_hash: await senhas.gerarHash(senha), ...extra });
}

describe('senha (scrypt)', () => {
    test('hash confere, senha errada falha, formato e sal diferente a cada vez', async () => {
        const h1 = await senhas.gerarHash('correta-cavalo-bateria');
        const h2 = await senhas.gerarHash('correta-cavalo-bateria');
        assert.match(h1, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
        assert.notStrictEqual(h1, h2);
        assert.strictEqual(await senhas.conferir('correta-cavalo-bateria', h1), true);
        assert.strictEqual(await senhas.conferir('errada', h1), false);
        assert.strictEqual(await senhas.conferir('qualquer', undefined), false, 'sem hash = falso (e paga o scrypt igual)');
        assert.strictEqual(await senhas.conferir('qualquer', 'scrypt$lixo'), false);
    });

    test('senha curta e recusada', () => {
        assert.ok(senhas.problemaNaSenha('curta'));
        assert.strictEqual(senhas.problemaNaSenha('dez-caracteres'), null);
        assert.strictEqual(senhas.problemaNaSenha('seis66'), null, 'minimo e 6');
    });
});

describe('login por pessoa', () => {
    test('usuario+senha certos: token com tipo/sub/v e SEM permissoes; /eu traz o acesso', async () => {
        await criarComSenha('maria', ['tecnico_campo']);
        const r = await chamar('post', '/api/auth/login', null, { login: 'Maria', senha: 'senha-forte-123' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const p = jwt.verify(r.body.token, process.env.JWT_SECRET);
        assert.strictEqual(p.tipo, 'pessoa');
        assert.strictEqual(p.sub, 'maria');
        assert.strictEqual(p.v, 1);
        assert.strictEqual(p.permissoes, undefined, 'permissao nao viaja no token');
        assert.strictEqual(r.body.expiraEm, '12h');
        assert.strictEqual(r.body.usuario.senha_hash, undefined);

        const eu = await chamar('get', '/api/auth/eu', r.body.token);
        assert.strictEqual(eu.status, 200);
        assert.strictEqual(eu.body.id, 'maria');
        assert.strictEqual(eu.body.acesso_total, false);
        assert.ok(eu.body.permissoes.includes('baixar'));
        assert.deepStrictEqual(eu.body.limites, { 'baixar.retroativo_dias': 0, 'desconto.max_pct': 0, 'prorrogar.max_dias': 0, 'prorrogar.max_vezes': 0 });
        assert.deepStrictEqual(eu.body.pops, ['*']);
        assert.strictEqual(eu.body.flags.aceitar_token_legado, true);
        assert.ok(auditoriaDe((d) => d.acao === 'login' && d.usuario_id === 'maria' && d.resultado === 'ok').length);
    });

    test('senha errada, usuario inexistente ou inativo: 401 com a mesma frase; 6o erro no mesmo login = 429', async () => {
        await criarComSenha('joao', ['recebedor']);
        await criarComSenha('inativo', ['recebedor'], 'senha-forte-123', { ativo: false });
        const errada = await chamar('post', '/api/auth/login', null, { login: 'joao', senha: 'nao-e-essa-123' });
        const nada = await chamar('post', '/api/auth/login', null, { login: 'ninguem', senha: 'nao-e-essa-123' });
        const inat = await chamar('post', '/api/auth/login', null, { login: 'inativo', senha: 'senha-forte-123' });
        for (const r of [errada, nada, inat]) {
            assert.strictEqual(r.status, 401);
            assert.deepStrictEqual(r.body, { erro: 'Usuário ou senha inválidos' });
        }
        // Trava por login + IP (revisao de seguranca, item 8): 5 erros do mesmo IP.
        await criarComSenha('joao-ip', ['recebedor']);
        const ip = '198.51.100.7';
        const doIp = (senha) => H.req(app, 'post', '/api/auth/login').set('X-Forwarded-For', ip).send({ login: 'joao-ip', senha });
        for (let i = 0; i < 5; i++) assert.strictEqual((await doIp('x-errada-x-123')).status, 401);
        const bloqueado = await doIp('senha-forte-123');
        assert.strictEqual(bloqueado.status, 429, 'mesmo com a senha certa, depois de 5 erros deste IP');
        assert.ok(auditoriaDe((d) => d.usuario_id === 'joao-ip' && d.resultado === 'recusado').length >= 5);
    });
});

describe('entrada de emergencia (ADMIN_SENHA)', () => {
    test('{senha} = token emergencia, auditado com emergencia:true e aviso no WhatsApp do dono', async () => {
        enviados.length = 0;
        const r = await chamar('post', '/api/auth/login', null, { senha: process.env.ADMIN_SENHA });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.emergencia, true);
        assert.strictEqual(r.body.expiraEm, '7d', 'com o legado ligado (transicao) dura como o token de hoje');
        const p = jwt.verify(r.body.token, process.env.JWT_SECRET);
        assert.deepStrictEqual([p.sub, p.emergencia, p.papeis], ['emergencia', true, ['emergencia']]);
        await new Promise((ok) => setImmediate(ok));
        assert.ok(auditoriaDe((d) => d.emergencia === true && d.acao === 'login' && d.resultado === 'ok').length);
        assert.strictEqual(enviados.length, 1);
        assert.match(enviados[0].texto, /emerg[eê]ncia/i);
        assert.ok(!enviados[0].texto.includes(process.env.ADMIN_SENHA), 'a senha nao vai no aviso');

        const eu = await chamar('get', '/api/auth/eu', r.body.token);
        assert.strictEqual(eu.body.emergencia, true);
        assert.strictEqual(eu.body.acesso_total, true);
    });

    test('com o legado desligado (C3) a emergencia dura 12 h; LOGIN_EMERGENCIA=false recusa', async () => {
        process.env.ACEITAR_TOKEN_LEGADO = 'false';
        const r = await chamar('post', '/api/auth/login', null, { senha: process.env.ADMIN_SENHA });
        assert.strictEqual(r.body.expiraEm, '12h');
        process.env.LOGIN_EMERGENCIA = 'false';
        const d = await chamar('post', '/api/auth/login', null, { senha: process.env.ADMIN_SENHA });
        assert.strictEqual(d.status, 401);
    });

    test('token legado: /eu responde como dono, legado:true', async () => {
        const eu = await chamar('get', '/api/auth/eu', H.tokenLegado());
        assert.strictEqual(eu.status, 200);
        assert.deepStrictEqual([eu.body.legado, eu.body.acesso_total, eu.body.dono], [true, true, true]);
    });
});

describe('revogacao', () => {
    test('versao_token+1: 401 depois do cache (relogio injetado) e NA HORA pela API de usuarios', async () => {
        const u = await criarComSenha('rev1', ['tecnico_interno']);
        const t = H.tokenPessoa(u);
        let agora = Date.now();
        usuarios._definirRelogio(() => agora);
        try {
            assert.strictEqual((await chamar('get', '/api/auth/eu', t)).status, 200);
            await db.collection('usuarios').doc('rev1').update({ versao_token: 2 });   // mudanca "por fora"
            assert.strictEqual((await chamar('get', '/api/auth/eu', t)).status, 200, 'dentro dos 60 s do cache ainda vale');
            agora += 61 * 1000;
            const r = await chamar('get', '/api/auth/eu', t);
            assert.strictEqual(r.status, 401);
            assert.strictEqual(r.body.codigo, 'sessao_revogada');
        } finally { usuarios._definirRelogio(null); }

        const u2 = await criarComSenha('rev2', ['tecnico_interno']);
        const t2 = H.tokenPessoa(u2);
        assert.strictEqual((await chamar('get', '/api/auth/eu', t2)).status, 200);
        const des = await chamar('post', '/api/usuarios/rev2/desativar', H.tokenLegado());
        assert.strictEqual(des.status, 200, JSON.stringify(des.body));
        assert.strictEqual((await chamar('get', '/api/auth/eu', t2)).status, 401, 'cai na hora, sem esperar o cache');
    });

    test('sair-de-todos derruba os tokens da pessoa', async () => {
        const u = await criarComSenha('sair1', ['recebedor']);
        const t = H.tokenPessoa(u);
        assert.strictEqual((await chamar('post', '/api/auth/sair-de-todos', t)).status, 200);
        assert.strictEqual((await chamar('get', '/api/auth/eu', t)).status, 401);
        assert.strictEqual((await chamar('post', '/api/auth/sair-de-todos', H.tokenLegado())).status, 400);
    });
});

describe('usuarios: criar com acesso total ou avulso, e as travas', () => {
    // Versao atual do documento: o reset de senha pela emergencia soma 1.
    const dono = () => H.tokenPessoa({ id: 'fulano', papeis: ['dono'], versao_token: db._doc('usuarios', 'fulano').versao_token });
    before(async () => { await H.gravarUsuario(db, { login: 'fulano', papeis: ['dono'] }); });

    test('dono cria "acesso total" (administrador) e um tecnico com ajuste avulso; senha temporaria uma vez', async () => {
        const adm = await chamar('post', '/api/usuarios', dono(), { login: 'ana', nome: 'Ana', acesso_total: true });
        assert.strictEqual(adm.status, 201, JSON.stringify(adm.body));
        assert.deepStrictEqual(adm.body.usuario.papeis, ['administrador']);
        assert.strictEqual(adm.body.usuario.acesso_total, true);
        assert.match(adm.body.senha_temporaria, /^[A-Za-z0-9]{7}-[A-Za-z0-9]{7}$/);
        assert.strictEqual(adm.body.usuario.senha_hash, undefined);
        assert.strictEqual(adm.body.usuario.trocar_senha, true);

        const tec = await chamar('post', '/api/usuarios', dono(), {
            login: 'pedro', nome: 'Pedro', papel: 'tecnico_campo', extras: ['atendimento.ver'], negadas: ['baixar'],
            pops: ['OURO'], senha: 'senha-do-pedro-1',
        });
        assert.strictEqual(tec.status, 201, JSON.stringify(tec.body));
        assert.strictEqual(tec.body.senha_temporaria, null);
        assert.ok(tec.body.usuario.permissoes_efetivas.includes('atendimento.ver'));
        assert.ok(!tec.body.usuario.permissoes_efetivas.includes('baixar'));
        assert.deepStrictEqual(tec.body.usuario.pops, ['OURO']);

        const repetido = await chamar('post', '/api/usuarios', dono(), { login: 'pedro', nome: 'P2', papel: 'recebedor' });
        assert.strictEqual(repetido.status, 409);
        const papelRuim = await chamar('post', '/api/usuarios', dono(), { login: 'zeca', nome: 'Z', papel: 'dono' });
        assert.strictEqual(papelRuim.status, 400, 'dono nao se cria pela API');
    });

    test('senha temporaria: so as rotas de autenticado ate trocar; trocar devolve token novo', async () => {
        const criado = await chamar('post', '/api/usuarios', dono(), { login: 'temp1', nome: 'Temp', papel: 'recebedor' });
        const login = await chamar('post', '/api/auth/login', null, { login: 'temp1', senha: criado.body.senha_temporaria });
        assert.strictEqual(login.body.trocar_senha, true);
        const barrado = await chamar('get', '/api/clientes/buscar', login.body.token);
        assert.strictEqual(barrado.status, 403);
        assert.strictEqual(barrado.body.codigo, 'trocar_senha');
        const troca = await chamar('post', '/api/auth/trocar-senha', login.body.token, { senha_atual: criado.body.senha_temporaria, senha_nova: 'nova-senha-boa-1' });
        assert.strictEqual(troca.status, 200, JSON.stringify(troca.body));
        assert.strictEqual((await chamar('get', '/api/auth/eu', login.body.token)).status, 401, 'o token velho caiu');
        assert.strictEqual((await chamar('get', '/api/clientes/buscar', troca.body.token)).status, 200);
    });

    test('administrador nao cria nem altera conta de acesso total, e nao mexe no dono', async () => {
        const adm = await H.gravarUsuario(db, { login: 'adm-trava', papeis: ['administrador'] });
        const t = H.tokenPessoa(adm);
        const outro = await chamar('post', '/api/usuarios', t, { login: 'adm2', nome: 'A2', acesso_total: true });
        assert.strictEqual(outro.status, 403);
        assert.strictEqual(outro.body.codigo, 'so_dono');
        const tec = await chamar('post', '/api/usuarios', t, { login: 'tec-do-adm', nome: 'T', papel: 'tecnico_interno' });
        assert.strictEqual(tec.status, 201, 'administrador cria conta limitada');
        for (const [m, c, corpo] of [['put', '/api/usuarios/fulano', { nome: 'X' }], ['post', '/api/usuarios/fulano/desativar'], ['post', '/api/usuarios/fulano/resetar-senha']]) {
            const r = await chamar(m, c, t, corpo || {});
            assert.strictEqual(r.status, 403, c);
            assert.strictEqual(r.body.codigo, 'dono_intocavel');
        }
        const promover = await chamar('put', '/api/usuarios/tec-do-adm', t, { acesso_total: true });
        assert.strictEqual(promover.status, 403);
    });

    test('o dono nao se desativa nem perde o papel pela API; a emergencia reseta a senha do dono', async () => {
        assert.strictEqual((await chamar('post', '/api/usuarios/fulano/desativar', dono())).status, 403);
        const rebaixar = await chamar('put', '/api/usuarios/fulano', dono(), { papel: 'recebedor' });
        assert.strictEqual(rebaixar.status, 403);
        const nome = await chamar('put', '/api/usuarios/fulano', dono(), { nome: 'Fulano J.' });
        assert.strictEqual(nome.status, 200);
        const reset = await chamar('post', '/api/usuarios/fulano/resetar-senha', H.tokenEmergencia());
        assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
        assert.ok(reset.body.senha_temporaria);
    });

    test('gerente limitado nao concede o que nao tem (permissao, POP, limite) nem gerencia quem tem mais', async () => {
        const gerente = await H.gravarUsuario(db, {
            login: 'gerente1', papeis: ['tecnico_interno'], extras: ['usuarios.gerenciar'], pops: ['OURO'],
        });
        const t = H.tokenPessoa(gerente);
        const comBaixa = await chamar('post', '/api/usuarios', t, { login: 'x-baixa', nome: 'X', papel: 'tecnico_campo', pops: ['OURO'] });
        assert.strictEqual(comBaixa.status, 403);
        assert.strictEqual(comBaixa.body.codigo, 'concessao_negada');
        const todosPops = await chamar('post', '/api/usuarios', t, { login: 'x-pops', nome: 'X', papel: 'tecnico_interno', pops: ['*'] });
        assert.strictEqual(todosPops.status, 403);
        const ok = await chamar('post', '/api/usuarios', t, { login: 'x-ok', nome: 'X', papel: 'tecnico_interno', negadas: ['rede.desautorizar_onu'], pops: ['OURO'] });
        assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
        const limite = await chamar('put', '/api/usuarios/x-ok', t, { limites: { 'baixar.retroativo_dias': 3 } });
        assert.strictEqual(limite.status, 403);
        await H.gravarUsuario(db, { login: 'maior1', papeis: ['atendente'] });
        const desat = await chamar('post', '/api/usuarios/maior1/desativar', t);
        assert.strictEqual(desat.status, 403, 'nao gerencia quem tem mais acesso');
    });

    test('dono pode dar limite acima de zero (ex.: 3 dias de baixa retroativa)', async () => {
        await H.gravarUsuario(db, { login: 'lim3', papeis: ['tecnico_campo'] });
        // o teste anterior resetou a senha do dono (trocar_senha:true): aqui ele ja trocou
        await db.collection('usuarios').doc('fulano').update({ trocar_senha: false });
        usuarios.limparCache('fulano');
        const r = await chamar('put', '/api/usuarios/lim3', dono(), { limites: { 'baixar.retroativo_dias': 3 } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.usuario.limites_efetivos['baixar.retroativo_dias'], 3);
    });

    test('autorizarMudanca: acesso total so pelo dono (unitario)', () => {
        const adm = { id: 'a', acesso: resolverAcesso({ papeis: ['administrador'] }) };
        assert.throws(() => usuarios.autorizarMudanca(adm, null, { papeis: ['administrador'] }), { codigo: 'so_dono' });
        const dn = { id: 'd', acesso: resolverAcesso({ papeis: ['dono'] }) };
        assert.doesNotThrow(() => usuarios.autorizarMudanca(dn, null, { papeis: ['administrador'] }));
    });
});

describe('catalogo', () => {
    test('GET /api/permissoes/catalogo traz permissoes, papeis atribuiveis e limites zero', async () => {
        const r = await chamar('get', '/api/permissoes/catalogo', H.tokenLegado());
        assert.strictEqual(r.status, 200);
        const ids = r.body.papeis.map((p) => p.id);
        assert.deepStrictEqual(ids.sort(), ['administrador', 'atendente', 'recebedor', 'socio_pop', 'tecnico_campo', 'tecnico_interno']);
        assert.ok(r.body.permissoes.some((p) => p.id === 'usuarios.gerenciar' && p.pedivel === false));
        assert.deepStrictEqual(r.body.limites_padrao, { 'baixar.retroativo_dias': 0, 'desconto.max_pct': 0, 'prorrogar.max_dias': 0, 'prorrogar.max_vezes': 0 });
    });
});

describe('SSE por ticket', () => {
    test('ticket vale uma vez e morre em 60 s', () => {
        let agora = 1_000_000;
        ticketSse._definirRelogio(() => agora);
        try {
            const a = ticketSse.emitir({ uid: 'x' });
            assert.strictEqual(a.expiraEm, 60);
            assert.deepStrictEqual(ticketSse.consumir(a.ticket), { uid: 'x' });
            assert.strictEqual(ticketSse.consumir(a.ticket), null, 'uso unico');
            const b = ticketSse.emitir({ uid: 'y' });
            agora += 61 * 1000;
            assert.strictEqual(ticketSse.consumir(b.ticket), null, 'expirou');
        } finally { ticketSse._definirRelogio(null); }
    });

    test('porta do /api/status-stream: publico por padrao; SSE_PUBLICO=false exige ticket; ticket ruim = 401', async () => {
        assert.strictEqual((await H.req(app, 'get', '/api/status-stream')).status, 200);
        assert.strictEqual((await H.req(app, 'get', '/api/status-stream?t=lixo')).status, 401);
        process.env.SSE_PUBLICO = 'false';
        assert.strictEqual((await H.req(app, 'get', '/api/status-stream')).status, 401);
        const u = await criarComSenha('sse1', ['socio_pop']);
        const tk = await chamar('post', '/api/auth/ticket-sse', H.tokenPessoa(u));
        assert.strictEqual(tk.status, 200);
        assert.strictEqual((await H.req(app, 'get', `/api/status-stream?t=${tk.body.ticket}`)).status, 200);
        assert.strictEqual((await H.req(app, 'get', `/api/status-stream?t=${tk.body.ticket}`)).status, 401, 'segundo uso');
    });

    test('sseService fecha as conexoes da pessoa revogada', () => {
        const sse = require('../services/sseService');
        let fechou = false;
        const res = { end: () => { fechou = true; } };
        sse.clients.push(res);
        sse.donoPorCliente.set(res, { uid: 'alvo' });
        assert.strictEqual(sse.fecharDoUsuario('outro'), 0);
        assert.strictEqual(sse.fecharDoUsuario('alvo'), 1);
        assert.ok(fechou);
        assert.ok(!sse.clients.includes(res));
    });
});

describe('scripts/criarDono.js', () => {
    test('recusa senha em argumento; cria o dono com a senha do stdin/env', async () => {
        const { main } = require('../scripts/criarDono');
        assert.strictEqual(await main(['--login', 'x', '--senha', 'abc'], { db }), 1);
        assert.strictEqual(await main(['--login', 'dono-boot', '--nome', 'Dono'], { db, senha: 'senha-do-dono-1' }), 0);
        const u = db._doc('usuarios', 'dono-boot');
        assert.deepStrictEqual(u.papeis, ['dono']);
        assert.match(u.senha_hash, /^scrypt\$/);
        assert.strictEqual(await main(['--login', 'dono-boot'], { db, senha: 'senha-do-dono-1' }), 1, 'nao sobrescreve');
        const r = await chamar('post', '/api/auth/login', null, { login: 'dono-boot', senha: 'senha-do-dono-1' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.expiraEm, '7d');
    });
});
