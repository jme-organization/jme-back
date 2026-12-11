// test/parserPosAuth.test.js — issue #27
// O corpo JSON grande so e lido depois da porta de auth: anonimo em rota
// protegida toma 401 sem o servidor consumir o corpo.
'use strict';

const { criarDbFalso, instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
instalarFirebaseFalso(criarDbFalso());

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { configurarHttp, tratarErros } = require('../config/httpApp');

let silencio;
before(() => { silencio = capturarConsole(); });
after(() => silencio.restaurar());

let seq = 0;
const ip = () => `10.77.${(seq >> 8) & 255}.${++seq & 255}`;
const token = () => `Bearer ${jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;
const corpo = (mb) => JSON.stringify({ chave: 'chave-teste-27', conteudo_base64: 'a'.repeat(8), x: 'a'.repeat(Math.floor(mb * 1024 * 1024)) });

// `lidos` guarda, por requisicao, se o stream do corpo chegou a ser consumido.
function monta(lidos) {
    const app = express();
    app.use((req, res, next) => {
        res.on('finish', () => lidos.push({ caminho: req.path, leu: req.readableDidRead }));
        next();
    });
    configurarHttp(app);
    const eco = (rq, rs) => rs.json({ tamanho: JSON.stringify(rq.body || {}).length, tipo: typeof rq.body?.x });
    app.post('/api/auth/login', eco);
    app.post('/api/protegida', eco);
    app.post('/api/cadastro/clientes/1/documentos', eco);
    tratarErros(app);
    return app;
}
const post = (app, caminho) => request(app).post(caminho).set('X-Forwarded-For', ip()).set('Content-Type', 'application/json');

describe('parser de corpo depois da auth (#27)', () => {
    test('9 MB sem token em rota protegida: 401 e o corpo nao e consumido', async () => {
        const lidos = [];
        const r = await post(monta(lidos), '/api/protegida').send(corpo(9)).catch(e => e.response || { status: 'erro-conexao' });
        // O servidor responde 401 sem ler; o cliente pode ver 401 ou reset (EPIPE).
        assert.ok(r.status === 401 || r.status === 'erro-conexao', String(r.status));
        await new Promise(res => setTimeout(res, 50));
        assert.ok(lidos.length <= 1);
        if (lidos[0]) assert.strictEqual(lidos[0].leu, false, 'o corpo anonimo foi parseado');
    });

    test('token invalido tambem barra antes de ler o corpo', async () => {
        const lidos = [];
        const r = await post(monta(lidos), '/api/protegida').set('Authorization', 'Bearer lixo').send(corpo(9)).catch(e => e.response || { status: 'erro-conexao' });
        assert.ok(r.status === 401 || r.status === 'erro-conexao');
        await new Promise(res => setTimeout(res, 50));
        if (lidos[0]) assert.strictEqual(lidos[0].leu, false);
    });

    test('login (publico) continua aceitando corpo JSON', async () => {
        const lidos = [];
        const r = await post(monta(lidos), '/api/auth/login').send({ x: 'ola' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.tipo, 'string');
        assert.strictEqual(lidos[0].leu, true);
    });

    test('rota publica mantem o teto antigo de 10 MB (11 MB = 413)', async () => {
        const r = await post(monta([]), '/api/auth/login').send(corpo(11));
        assert.strictEqual(r.status, 413);
    });

    test('com token, JSON normal e parseado', async () => {
        const r = await post(monta([]), '/api/protegida').set('Authorization', token()).send({ x: 'ok' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.tipo, 'string');
    });

    test('upload com token aceita ~6 MB; acima de 7 MB = 413', async () => {
        const app = monta([]);
        const ok = await post(app, '/api/cadastro/clientes/1/documentos').set('Authorization', token()).send(corpo(6));
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        const grande = await post(app, '/api/cadastro/clientes/1/documentos').set('Authorization', token()).send(corpo(8));
        assert.strictEqual(grande.status, 413);
    });
});
