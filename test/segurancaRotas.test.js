// test/segurancaRotas.test.js — issue #5
//
// Monta o MESMO pipeline HTTP do index.js (config/httpApp.js + routes/index.js)
// com banco falso e contexto coringa, e confere o que protege a API:
//   - toda rota registrada, sem credencial, responde 401 (lista tirada do router);
//   - credencial errada responde 401;
//   - CORS aceita so o painel;
//   - erro nao vaza stack nem mensagem interna.
'use strict';

const { criarDbFalso, instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const dbFalso = criarDbFalso();
instalarFirebaseFalso(dbFalso);

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const fs = require('node:fs');
const path = require('node:path');

const { configurarHttp, tratarErros, PUBLIC_PATHS } = require('../config/httpApp');
const { falhou } = require('../helpers/erroHttp');

const ORIGEM_PAINEL = 'https://painel.jme.test';
const METODOS = ['get', 'post', 'put', 'patch', 'delete'];

// Cada requisicao sai de um IP proprio (X-Forwarded-For, com trust proxy 1):
// o limitador global e de 200 por janela e o teste faz mais que isso.
let seq = 0;
const novoIp = () => `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${++seq & 255}`;
const req = (app, metodo, caminho) => request(app)[metodo](caminho).set('X-Forwarded-For', novoIp());

// Contexto coringa: qualquer propriedade existe e e chamavel. Os handlers nao
// chegam a rodar aqui (a porta de auth barra antes); isto so deixa o registro
// das rotas acontecer sem WhatsApp nem Firestore.
function coringa() {
    const alvo = function () {};
    return new Proxy(alvo, {
        get: (_, p) => (p === 'then' || typeof p === 'symbol' ? undefined : coringa()),
        apply: () => coringa(),
        construct: () => coringa(),
    });
}
const ctxFalso = () => new Proxy({ fs, path }, {
    get: (t, p) => (p in t ? t[p] : (p === 'db' ? dbFalso : coringa())),
});

function listarRotas(app) {
    const rotas = [];
    for (const layer of app.router.stack) {
        if (!layer.route) continue;
        for (const caminho of [].concat(layer.route.path)) {
            assert.strictEqual(typeof caminho, 'string', `rota com path nao-string: ${String(caminho)}`);
            for (const metodo of Object.keys(layer.route.methods)) {
                if (METODOS.includes(metodo)) rotas.push({ metodo, caminho });
            }
        }
    }
    return rotas;
}
const concreto = (caminho) => caminho.replace(/:[A-Za-z0-9_]+\??/g, '1');

let app, rotas, silencio;

before(() => {
    silencio = capturarConsole();
    app = express();
    configurarHttp(app);
    require('../routes/index')(app, ctxFalso());
    tratarErros(app);
    rotas = listarRotas(app);
});
after(() => silencio.restaurar());

const tokenValido = () => jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });

describe('porta de autenticacao', () => {
    test('a lista de rotas vem do router e nao esta vazia', () => {
        assert.ok(rotas.length > 50, `so ${rotas.length} rotas listadas`);
        assert.ok(rotas.some(r => r.caminho === '/api/auth/verificar'));
    });

    test('a lista de rotas publicas e exatamente a esperada', () => {
        // Rota nova publica precisa de decisao consciente: mexer aqui e mexer neste teste.
        assert.deepStrictEqual([...PUBLIC_PATHS].sort(),
            ['/api/auth/login', '/api/health', '/api/status', '/api/status-stream']);
    });

    test('toda rota registrada, sem credencial, responde 401', async () => {
        const falhas = [];
        for (const { metodo, caminho } of rotas) {
            if (PUBLIC_PATHS.includes(caminho)) continue;
            const r = await req(app, metodo, concreto(caminho)).send({});
            if (r.status !== 401) falhas.push(`${metodo.toUpperCase()} ${caminho} -> ${r.status}`);
        }
        assert.deepStrictEqual(falhas, [], `rotas sem protecao:\n${falhas.join('\n')}`);
    });

    test('rota que nao esta no router (ex.: /api/whatsapp/qr do index.js) tambem exige credencial', async () => {
        for (const caminho of ['/api/whatsapp/qr', '/qr', '/api/qualquer-coisa-nova']) {
            const r = await req(app, 'get', caminho);
            assert.strictEqual(r.status, 401, caminho);
        }
    });

    test('credencial errada responde 401 em toda rota (token lixo e x-api-key legado)', async () => {
        const falhas = [];
        for (const { metodo, caminho } of rotas) {
            if (PUBLIC_PATHS.includes(caminho)) continue;
            const lixo = await req(app, metodo, concreto(caminho))
                .set('Authorization', 'Bearer isto.nao.e-um-jwt').send({});
            const legado = await req(app, metodo, concreto(caminho))
                .set('x-api-key', process.env.ADMIN_SENHA).send({});
            if (lixo.status !== 401) falhas.push(`token lixo: ${metodo} ${caminho} -> ${lixo.status}`);
            if (legado.status !== 401) falhas.push(`x-api-key: ${metodo} ${caminho} -> ${legado.status}`);
        }
        assert.deepStrictEqual(falhas, []);
    });

    test('token assinado com outro segredo, expirado, alg none e esquema errado: 401', async () => {
        const alheio = jwt.sign({ role: 'admin' }, 'outro-segredo-qualquer-de-32-caracteres-xx', { algorithm: 'HS256' });
        const expirado = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10 });
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const semAssinatura = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ role: 'admin' })}.`;
        const hs512 = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS512' });
        const casos = {
            alheio: `Bearer ${alheio}`,
            expirado: `Bearer ${expirado}`,
            alg_none: `Bearer ${semAssinatura}`,
            hs512: `Bearer ${hs512}`,
            basic: `Basic ${Buffer.from('admin:' + process.env.ADMIN_SENHA).toString('base64')}`,
            sem_bearer: tokenValido(),
        };
        for (const [nome, header] of Object.entries(casos)) {
            const r = await req(app, 'get', '/api/auth/verificar').set('Authorization', header);
            assert.strictEqual(r.status, 401, nome);
        }
    });

    test('token valido passa (controle: o teste distingue 200 de 401)', async () => {
        const r = await req(app, 'get', '/api/auth/verificar').set('Authorization', `Bearer ${tokenValido()}`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { ok: true });
    });

    test('sem ADMIN_SENHA a API fecha (503) em vez de abrir', async () => {
        const guardada = process.env.ADMIN_SENHA;
        delete process.env.ADMIN_SENHA;
        try {
            const r = await req(app, 'get', '/api/auth/verificar');
            assert.strictEqual(r.status, 503);
        } finally { process.env.ADMIN_SENHA = guardada; }
    });

    test('login: senha errada ou ausente responde 401 e nao entrega token', async () => {
        for (const corpo of [{ senha: 'errada' }, {}, { senha: ['array'] }, { senha: { $ne: 1 } }]) {
            const r = await req(app, 'post', '/api/auth/login').send(corpo);
            assert.strictEqual(r.status, 401, JSON.stringify(corpo));
            assert.strictEqual(r.body.token, undefined);
        }
    });

    test('trust proxy: o IP do cliente vem do X-Forwarded-For do proxy (limitador nao vira balde unico)', async () => {
        const mini = express();
        configurarHttp(mini);
        mini.get('/api/meu-ip', (rq, rs) => rs.json({ ip: rq.ip }));
        const r = await request(mini).get('/api/meu-ip')
            .set('Authorization', `Bearer ${tokenValido()}`).set('X-Forwarded-For', '203.0.113.9');
        assert.strictEqual(r.body.ip, '203.0.113.9');
    });
});

describe('CORS', () => {
    test('origem do painel e aceita (GET e preflight)', async () => {
        const get = await req(app, 'get', '/api/auth/verificar')
            .set('Origin', ORIGEM_PAINEL).set('Authorization', `Bearer ${tokenValido()}`);
        assert.strictEqual(get.status, 200);
        assert.strictEqual(get.headers['access-control-allow-origin'], ORIGEM_PAINEL);

        const pre = await req(app, 'options', '/api/clientes')
            .set('Origin', ORIGEM_PAINEL).set('Access-Control-Request-Method', 'DELETE');
        assert.strictEqual(pre.status, 204);
        assert.strictEqual(pre.headers['access-control-allow-origin'], ORIGEM_PAINEL);
    });

    test('origem estranha nao recebe Access-Control-Allow-Origin e e barrada, sem stack', async () => {
        const estranhas = [
            'https://evil.example', 'http://painel.jme.test', 'https://painel.jme.test.evil.example',
            'https://evilpainel.jme.test', 'null', 'http://localhost:5173',
        ];
        for (const origem of estranhas) {
            for (const [metodo, caminho] of [['get', '/api/auth/verificar'], ['options', '/api/clientes'], ['post', '/api/auth/login']]) {
                const r = await req(app, metodo, caminho).set('Origin', origem)
                    .set('Authorization', `Bearer ${tokenValido()}`).set('Access-Control-Request-Method', 'GET').send({});
                assert.strictEqual(r.status, 403, `${metodo} ${caminho} origem ${origem}`);
                assert.strictEqual(r.headers['access-control-allow-origin'], undefined, origem);
                assert.doesNotMatch(r.text, /\bat .*\(|node_modules|\.js:\d+|Error:/, `stack vazou: ${origem}`);
            }
        }
    });

    test('ALLOWED_ORIGINS vazia: nenhuma origem passa; sem Origin (servidor-a-servidor) segue valendo', async () => {
        const guardada = process.env.ALLOWED_ORIGINS;
        process.env.ALLOWED_ORIGINS = '';
        try {
            const mini = express();
            configurarHttp(mini);
            mini.get('/api/x', (rq, rs) => rs.json({ ok: true }));
            const t = `Bearer ${tokenValido()}`;
            assert.strictEqual((await request(mini).get('/api/x').set('Authorization', t).set('Origin', ORIGEM_PAINEL)).status, 403);
            assert.strictEqual((await request(mini).get('/api/x').set('Authorization', t)).status, 200);
        } finally { process.env.ALLOWED_ORIGINS = guardada; }
    });

    test('localhost so vale com NODE_ENV=development ou test', async () => {
        const monta = () => { const m = express(); configurarHttp(m); m.get('/api/x', (a, b) => b.json({})); return m; };
        const t = `Bearer ${tokenValido()}`;
        const sem = await request(monta()).get('/api/x').set('Authorization', t).set('Origin', 'http://localhost:5173');
        assert.strictEqual(sem.status, 403);
        process.env.NODE_ENV = 'development';
        try {
            const dev = await request(monta()).get('/api/x').set('Authorization', t).set('Origin', 'http://localhost:5173');
            assert.strictEqual(dev.status, 200);
            const fake = await request(monta()).get('/api/x').set('Authorization', t).set('Origin', 'http://localhost.evil.example');
            assert.strictEqual(fake.status, 403);
        } finally { delete process.env.NODE_ENV; }
    });
});

describe('erros nao vazam detalhe interno', () => {
    const VAZAMENTO = /\bat .*\(|node_modules|\.js:\d+|Error:|FAILED_PRECONDITION|requires an index|console\.firebase|jme-prod|firestore/i;

    test('falhou(): 500 generico, sem mensagem do erro, com extra preservado; o log recebe o stack', () => {
        const log = capturarConsole();
        let status, corpo;
        const res = { status(s) { status = s; return this; }, json(c) { corpo = c; return this; } };
        const erro = new Error('9 FAILED_PRECONDITION: The query requires an index. https://console.firebase.google.com/project/jme-prod-123/firestore/indexes');
        falhou(res, erro, 'GET /api/x', { ok: false });
        const registrado = log.linhas();
        log.restaurar();
        assert.strictEqual(status, 500);
        assert.deepStrictEqual(corpo, { ok: false, erro: 'Erro interno no servidor' });
        assert.doesNotMatch(JSON.stringify(corpo), VAZAMENTO);
        assert.match(registrado, /FAILED_PRECONDITION/, 'o erro inteiro deve ir pro log');
        assert.match(registrado, /GET \/api\/x/);
    });

    test('falhou(): so ambiente local devolve o detalhe', () => {
        const chamar = () => { let c; falhou({ status() { return this; }, json(x) { c = x; } }, new Error('detalhe-interno')); return c; };
        const log = capturarConsole();
        try {
            assert.strictEqual(chamar().detalhe, undefined);
            process.env.NODE_ENV = 'production';
            assert.strictEqual(chamar().detalhe, undefined);
            process.env.NODE_ENV = 'development';
            assert.strictEqual(chamar().detalhe, 'detalhe-interno');
        } finally { delete process.env.NODE_ENV; log.restaurar(); }
    });

    test('JSON malformado no body (rota publica) responde 400 limpo, sem stack', async () => {
        const r = await req(app, 'post', '/api/auth/login').set('Content-Type', 'application/json').send('{"senha": ');
        assert.strictEqual(r.status, 400);
        assert.doesNotMatch(r.text, VAZAMENTO);
        assert.doesNotMatch(r.text, /SyntaxError|body-parser|<pre>/);
    });

    test('excecao nao tratada numa rota responde 500 generico, sem stack', async () => {
        const mini = express();
        configurarHttp(mini);
        mini.get('/api/boom', () => { throw new Error('senha do banco = hunter2 em /srv/app/db.js:42'); });
        mini.get('/api/boom-async', async () => { throw new Error('conexao em /srv/app/db.js:42'); });
        tratarErros(mini);
        for (const caminho of ['/api/boom', '/api/boom-async']) {
            const r = await request(mini).get(caminho)
                .set('Authorization', `Bearer ${tokenValido()}`).set('X-Forwarded-For', novoIp());
            assert.strictEqual(r.status, 500, caminho);
            assert.deepStrictEqual(r.body, { erro: 'Erro interno no servidor' });
            assert.doesNotMatch(r.text, /hunter2|\/srv\/app|db\.js/);
        }
    });

    test('401 e 403 da porta tem corpo fixo, sem eco da entrada', async () => {
        const r = await req(app, 'get', '/api/clientes/<script>alert(1)</script>')
            .set('Authorization', 'Bearer <script>x</script>');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(r.body, { erro: 'Não autorizado' });
    });
});
