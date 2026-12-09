'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

function resFalso() {
    const r = new EventEmitter();
    r.destroyed = false; r.writableEnded = false; r.socket = { destroyed: false };
    r.headers = {}; r.escrito = [];
    r.setHeader = (k, v) => { r.headers[k] = v; };
    r.flushHeaders = () => {};
    r.write = (d) => { r.escrito.push(d); return true; };
    r.end = () => { r.writableEnded = true; };
    r.status = (c) => { r.codigo = c; return r; };
    r.json = (b) => { r.corpo = b; return r; };
    return r;
}
const reqDe = (ip) => Object.assign(new EventEmitter(), { ip });

test('IP cheio: a conexao mais antiga cede a vaga em vez de 429', () => {
    process.env.SSE_MAX_POR_IP = '2';
    delete require.cache[require.resolve('../services/sseService')];
    const sse = require('../services/sseService');
    const svc = sse.handleConnection ? sse : (sse.sseService || sse.default);
    const a = resFalso(), b = resFalso(), c = resFalso();
    svc.handleConnection(reqDe('1.1.1.1'), a);
    svc.handleConnection(reqDe('1.1.1.1'), b);
    svc.handleConnection(reqDe('1.1.1.1'), c);
    assert.strictEqual(c.codigo, undefined, 'a nova nao leva 429');
    assert.strictEqual(a.writableEnded, true, 'a mais antiga foi fechada');
    assert.strictEqual(b.writableEnded, false);
    assert.strictEqual(svc._quantosDoIp('1.1.1.1'), 2);
    // outro IP nao e afetado
    const d = resFalso();
    svc.handleConnection(reqDe('2.2.2.2'), d);
    assert.strictEqual(b.writableEnded, false);
    for (const r of [b, c, d]) { r.writableEnded = true; r.emit('close'); svc.removeClient(r); }
    delete process.env.SSE_MAX_POR_IP;
});
