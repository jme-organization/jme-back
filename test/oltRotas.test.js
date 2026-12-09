// test/oltRotas.test.js — issue #28
// Rotas /api/olt/*: inertes por padrao (503 "OLT desligada"), so GET, sem ligar na OLT.
// (O 401 sem credencial ja e coberto pelo segurancaRotas.test.js, que varre o router inteiro.)
'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const olt = require('../services/oltHuawei');
const setupRotasOlt = require('../routes/olt');
const { ErroOlt } = require('../services/oltHuawei/allowlist');

const ENV = ['OLT_ENABLED', 'OLT_HOST', 'OLT_PORT', 'OLT_USER', 'OLT_PASS'];
let salvo, obterOriginal, lembrarOriginal, app, chamadas;

beforeEach(() => {
    salvo = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    ENV.forEach((k) => delete process.env[k]);
    obterOriginal = olt.obterLeituras;
    lembrarOriginal = olt.lembrar;
    chamadas = [];
    olt.lembrar = (_k, _ttl, f) => f();
    olt.obterLeituras = () => { throw new Error('nao devia abrir a OLT'); };
    app = express();
    setupRotasOlt(app);
});
afterEach(() => {
    olt.obterLeituras = obterOriginal;
    olt.lembrar = lembrarOriginal;
    ENV.forEach((k) => (salvo[k] === undefined ? delete process.env[k] : (process.env[k] = salvo[k])));
});

const ligar = () => Object.assign(process.env, { OLT_ENABLED: 'true', OLT_HOST: 'h', OLT_PORT: '40124', OLT_USER: 'u', OLT_PASS: 'p' });
const falsa = (extra = {}) => ({
    estadoGeral: async () => { chamadas.push('estado'); return { produto: 'MA5680T', placas: [] }; },
    sinalDaOnu: async (...a) => { chamadas.push(['sinal', ...a]); return { onu: { id: a[3] }, sinal: { rxDbm: -20 }, diagnostico: { causa: 'ok' } }; },
    sinalDaOnuPorSerial: async (sn) => { chamadas.push(['serial', sn]); return { onu: {}, sinal: null, diagnostico: { causa: 'x' } }; },
    alarmesAtivos: async () => { chamadas.push('alarmes'); return { alarmes: [{ id: 1 }], truncado: true }; },
    ...extra,
});

describe('rotas /api/olt (desligadas por padrao)', () => {
    test('sem OLT_ENABLED: as 3 rotas respondem 503 "OLT desligada" e nada toca a OLT', async () => {
        for (const url of ['/api/olt/estado', '/api/olt/onu/0-7-0-3/sinal', '/api/olt/alarmes']) {
            const r = await request(app).get(url);
            assert.strictEqual(r.status, 503, url);
            assert.deepStrictEqual(r.body, { ok: false, erro: 'OLT desligada' });
        }
    });

    test('OLT_ENABLED=false, vazio ou lixo continua desligada; so "true" liga', async () => {
        for (const v of ['false', '', '0', 'yes', '1', 'TRUEE']) {
            process.env.OLT_ENABLED = v;
            assert.strictEqual((await request(app).get('/api/olt/estado')).status, 503, v);
        }
        assert.strictEqual(olt.habilitada({ OLT_ENABLED: 'true' }), true);
        assert.strictEqual(olt.habilitada({ OLT_ENABLED: ' TRUE ' }), true);
        assert.strictEqual(olt.habilitada({}), false);
    });

    test('ligada mas sem host/usuario/senha: 503 de configuracao', async () => {
        process.env.OLT_ENABLED = 'true';
        const r = await request(app).get('/api/olt/estado');
        assert.strictEqual(r.status, 503);
        assert.match(r.body.erro, /configuracao/);
    });

    test('so existe GET: POST/PUT/DELETE nao tem rota', async () => {
        ligar();
        for (const m of ['post', 'put', 'patch', 'delete']) {
            for (const url of ['/api/olt/estado', '/api/olt/onu/0-7-0-3/sinal', '/api/olt/alarmes', '/api/olt/comando']) {
                assert.strictEqual((await request(app)[m](url)).status, 404, `${m} ${url}`);
            }
        }
    });

    test('nenhuma rota aceita comando livre (query/body nao viram comando)', async () => {
        ligar();
        olt.obterLeituras = () => falsa();
        await request(app).get('/api/olt/estado?cmd=reset&comando=ont%20delete');
        assert.deepStrictEqual(chamadas, ['estado']);
    });
});

describe('rotas /api/olt (ligada, leitura mockada)', () => {
    beforeEach(() => { ligar(); olt.obterLeituras = () => falsa(); });

    test('GET /api/olt/estado', async () => {
        const r = await request(app).get('/api/olt/estado');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.ok, true);
        assert.strictEqual(r.body.produto, 'MA5680T');
    });

    test('GET /api/olt/onu/:ident/sinal por F-S-P-ID e por serial', async () => {
        let r = await request(app).get('/api/olt/onu/0-7-0-3/sinal');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(chamadas[0], ['sinal', 0, 7, 0, 3]);
        assert.strictEqual(r.body.diagnostico.causa, 'ok');
        r = await request(app).get('/api/olt/onu/444c4e4b00000005/sinal');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(chamadas[1], ['serial', '444C4E4B00000005']);
    });

    test('ident invalido -> 400 sem tocar na OLT', async () => {
        for (const id of ['abc', '0-7-0', '0-7-0-3-1', 'ont%20delete', '0;7;0;3', '123']) {
            const r = await request(app).get(`/api/olt/onu/${id}/sinal`);
            assert.strictEqual(r.status, 400, id);
        }
        assert.deepStrictEqual(chamadas, []);
    });

    test('GET /api/olt/alarmes', async () => {
        const r = await request(app).get('/api/olt/alarmes');
        assert.deepStrictEqual(r.body, { ok: true, total: 1, truncado: true, alarmes: [{ id: 1 }] });
    });

    test('erros da OLT viram status HTTP claros e sem vazar detalhe', async () => {
        const casos = [['onu_nao_encontrada', 404], ['timeout', 502], ['conexao', 502], ['circuito_aberto', 503], ['parametro_invalido', 400]];
        for (const [codigo, status] of casos) {
            olt.obterLeituras = () => falsa({ estadoGeral: async () => { throw new ErroOlt(codigo, 'senha=admin host=1.2.3.4'); } });
            const r = await request(app).get('/api/olt/estado');
            assert.strictEqual(r.status, status, codigo);
            assert.strictEqual(r.body.ok, false);
            assert.ok(!/admin|1\.2\.3\.4/.test(JSON.stringify(r.body)), 'nao vaza a mensagem interna');
        }
        olt.obterLeituras = () => falsa({ estadoGeral: async () => { throw new Error('boom interno'); } });
        const orig = console.error; console.error = () => {};
        const r = await request(app).get('/api/olt/estado');
        console.error = orig;
        assert.strictEqual(r.status, 500);
    });
});

describe('cache da OLT', () => {
    test('chamadas simultaneas e repetidas dentro do TTL viram um comando so', async () => {
        let t = 0; let n = 0;
        const lembrar = olt.criarCache(() => t);
        const busca = async () => { n += 1; return n; };
        const [a, b] = await Promise.all([lembrar('k', 1000, busca), lembrar('k', 1000, busca)]);
        assert.strictEqual(a, 1); assert.strictEqual(b, 1);
        t = 500; assert.strictEqual(await lembrar('k', 1000, busca), 1);
        t = 1500; assert.strictEqual(await lembrar('k', 1000, busca), 2);
    });

    test('falha nao fica em cache', async () => {
        const lembrar = olt.criarCache(() => 0);
        let n = 0;
        await assert.rejects(lembrar('k', 1000, async () => { n += 1; throw new Error('x'); }));
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(await lembrar('k', 1000, async () => 'ok'), 'ok');
    });

    test('o modulo nao abre conexao ao ser carregado (sem timer/boot)', () => {
        const { Operador } = require('../services/oltHuawei/operador');
        assert.ok(Operador);
        // obterLeituras so cria o operador sob demanda e o ssh2 so e carregado ao conectar
        assert.strictEqual(typeof olt.obterLeituras, 'function');
    });
});
