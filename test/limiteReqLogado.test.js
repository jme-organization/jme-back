// Limite de requisicoes: anonimo 200/15min por IP; logado por pessoa (alto).
// 08/12/2026: o painel logado levava 429 ao resolver ~300 conversas seguidas.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

function montar() {
    delete require.cache[require.resolve('../middleware/rateLimiter')];
    const limiter = require('../middleware/rateLimiter');
    const app = express();
    app.set('trust proxy', 1);
    app.use(limiter);
    // Auth falsa: token "bom-<id>" vira pessoa; o resto 401 (como o requireAuth).
    app.use((req, res, next) => {
        const a = req.headers.authorization || '';
        const m = /^Bearer bom-([a-z0-9]+)-xxxxxxxxxxxx$/.exec(a);
        if (!m) return res.status(401).end();
        req.usuario = { tipo: 'pessoa', sub: m[1] };
        next();
    });
    app.use(limiter.limitePorPessoa);
    app.get('/api/x', (req, res) => res.json({ ok: true }));
    return app;
}

test('logado faz 250 requisicoes do mesmo IP sem 429', async () => {
    const app = montar();
    for (let i = 0; i < 250; i++) {
        const r = await request(app).get('/api/x').set('X-Forwarded-For', '9.9.9.9').set('Authorization', 'Bearer bom-dono-xxxxxxxxxxxx');
        assert.strictEqual(r.status, 200, `req ${i}`);
    }
});

test('anonimo continua barrado em 200 por IP', async () => {
    const app = montar();
    let ultimo;
    for (let i = 0; i < 201; i++) ultimo = await request(app).get('/api/x').set('X-Forwarded-For', '8.8.8.8');
    assert.strictEqual(ultimo.status, 429);
});

test('pessoa passando do teto proprio leva 429; outra pessoa nao', async () => {
    process.env.RATE_LIMIT_LOGADO = '100';
    const app = montar();
    let r;
    for (let i = 0; i < 101; i++) r = await request(app).get('/api/x').set('Authorization', 'Bearer bom-ana-xxxxxxxxxxxx');
    assert.strictEqual(r.status, 429);
    r = await request(app).get('/api/x').set('Authorization', 'Bearer bom-bia-xxxxxxxxxxxx');
    assert.strictEqual(r.status, 200);
    delete process.env.RATE_LIMIT_LOGADO;
});
