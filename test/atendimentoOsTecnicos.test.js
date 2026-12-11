// test/atendimentoOsTecnicos.test.js — GET /api/atendimento/os/tecnicos (issue #17)
//
// Prova: despachante lista so id/nome/papel de quem executa OS e ve o POP; sem
// os.despachar = 403; OS_ENABLED desligada = 404; filtro por POP; nada sensivel
// na resposta; a rota nao e engolida por /os/:id.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');

let silencio, app, atendente, ouro, campo, campoOuro, campoInativo, interno, socio, recebedor, admin;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento', 'atendimentoAviso'] });
    const extra = { telefone: '81999990000', email: 'x@jme.net' };
    atendente = await H.gravarUsuario(db, { login: 'atend-t', papeis: ['atendente'] });
    ouro = await H.gravarUsuario(db, { login: 'atend-ouro-t', papeis: ['atendente'], pops: ['OURO'] });
    campo = await H.gravarUsuario(db, { login: 'campo-t', nome: 'Carlos Campo', papeis: ['tecnico_campo'] });
    campoOuro = await H.gravarUsuario(db, { login: 'campo-ouro-t', nome: 'Ana Ouro', papeis: ['tecnico_campo'], pops: ['OURO'] });
    campoInativo = await H.gravarUsuario(db, { login: 'campo-off-t', papeis: ['tecnico_campo'], ativo: false });
    interno = await H.gravarUsuario(db, { login: 'interno-t', nome: 'Bia Interna', papeis: ['tecnico_interno'] });
    socio = await H.gravarUsuario(db, { login: 'socio-t', papeis: ['socio_pop'] });
    recebedor = await H.gravarUsuario(db, { login: 'rec-t', papeis: ['recebedor'] });
    admin = await H.gravarUsuario(db, { login: 'admin-t', nome: 'Zeca Admin', papeis: ['administrador'] });
    await db.collection('usuarios').doc('campo-t').set({ ...(await db.collection('usuarios').doc('campo-t').get()).data(), ...extra });
    OS.limparCacheTecnicos(db);
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.ATENDIMENTO_V2_ENABLED = 'true'; process.env.OS_ENABLED = 'true'; CFG._limparCache(); OS.limparCacheTecnicos(db); });

const chamar = (caminho, u) => H.req(app, 'get', caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send();
const ids = (r) => r.body.tecnicos.map((t) => t.id).sort();

describe('GET /os/tecnicos', () => {
    test('despachante recebe id, nome e papel de quem executa e ve o POP', async () => {
        const r = await chamar('/api/atendimento/os/tecnicos?pop=JME', atendente);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.ok, true);
        assert.deepStrictEqual(ids(r), ['admin-t', 'campo-t', 'interno-t']);
        const c = r.body.tecnicos.find((t) => t.id === 'campo-t');
        assert.deepStrictEqual(c, { id: 'campo-t', nome: 'Carlos Campo', papel: 'tecnico_campo' });
    });

    test('nao devolve telefone, e-mail, senha nem permissoes', async () => {
        const r = await chamar('/api/atendimento/os/tecnicos', atendente);
        for (const t of r.body.tecnicos) assert.deepStrictEqual(Object.keys(t).sort(), ['id', 'nome', 'papel']);
        const texto = JSON.stringify(r.body);
        for (const proibido of ['81999990000', 'x@jme.net', 'senha', 'permiss', 'telefone', 'email']) assert.ok(!texto.includes(proibido), proibido);
    });

    test('filtra por POP: tecnico so do OURO nao aparece no JME; no OURO aparece', async () => {
        const jme = await chamar('/api/atendimento/os/tecnicos?pop=JME', atendente);
        assert.ok(!ids(jme).includes('campo-ouro-t'));
        const ou = await chamar('/api/atendimento/os/tecnicos?pop=OURO', atendente);
        assert.deepStrictEqual(ids(ou), ['admin-t', 'campo-ouro-t', 'campo-t', 'interno-t']);
    });

    test('sem pop: quem ve algum POP do acesso de quem pede (restrito ve so os do proprio POP)', async () => {
        assert.ok(ids(await chamar('/api/atendimento/os/tecnicos', atendente)).includes('campo-ouro-t'));
        const r = await chamar('/api/atendimento/os/tecnicos', ouro);
        assert.ok(ids(r).includes('campo-ouro-t'));
        // despachante restrito ao OURO nao consulta POP fora do acesso dele
        assert.strictEqual((await chamar('/api/atendimento/os/tecnicos?pop=JME', ouro)).status, 403);
        assert.strictEqual((await chamar('/api/atendimento/os/tecnicos?pop=NAOEXISTE', atendente)).status, 400);
    });

    test('inativo, quem so le (socio) e quem nao executa nunca entram', async () => {
        const r = await chamar('/api/atendimento/os/tecnicos', admin);
        for (const u of [campoInativo, socio, recebedor, atendente]) assert.ok(!ids(r).includes(u.id), u.id);
    });

    test('sem os.despachar = 403 (campo, socio, recebedor)', async () => {
        for (const u of [campo, socio, recebedor]) assert.strictEqual((await chamar('/api/atendimento/os/tecnicos', u)).status, 403, u.login);
    });

    test('OS_ENABLED desligada = 404 os_desligada', async () => {
        process.env.OS_ENABLED = 'false';
        const r = await chamar('/api/atendimento/os/tecnicos', atendente);
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.codigo, 'os_desligada');
    });

    test('a rota nao e engolida por /os/:id (nao vira "OS nao encontrada")', async () => {
        const r = await chamar('/api/atendimento/os/tecnicos', atendente);
        assert.strictEqual(r.status, 200);
        assert.ok(Array.isArray(r.body.tecnicos));
        assert.notStrictEqual(r.body.codigo, 'nao_encontrado');
    });
});
