// test/boasVindasEfi.test.js — issue #49
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { instalarFirebaseFalso } = require('./helpers/ambienteSeguro');
const { criarFirestoreTx } = require('./helpers/firestoreTx');

instalarFirebaseFalso(null);
const setupRotas = require('../routes/boas-vindas');

const PDF_URL = 'https://efi.test/carne.pdf';
const base = () => ({
    'clientes/c1': { nome: 'ANA PAULA SOUZA', telefones: ['81999990000'], plano: 'Fibra 100', dia_vencimento: 10, carne_origem: 'efi' },
    'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', criado_em: '2026-12-01T10:00:00Z', link: 'https://efi.test/carne', pdf: PDF_URL, parcelas: [] },
    'efi_cobrancas/i1': { cliente_id: 'c1', status: 'waiting', valor_centavos: 15000, vencimento: '2026-12-20', link: 'https://efi.test/inst', criado_em: '2026-12-01T10:00:00Z' },
});

function fakeClient({ travar } = {}) {
    const enviados = [];
    return {
        enviados,
        getNumberId: async (n) => ({ _serialized: `${n}@c.us` }),
        sendMessage: async (id, conteudo) => {
            if (travar) await travar;
            enviados.push({ id, conteudo });
        },
    };
}
const fetchOk = (bytes = 100) => async () => ({
    ok: true, status: 200, headers: { get: () => String(bytes) },
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
});

function app(dados, client, fetchFn) {
    const db = criarFirestoreTx(dados);
    const a = express();
    a.use(express.json());
    setupRotas(a, { db, client, fetch: fetchFn });
    return { a, db };
}

describe('boas-vindas Efi', () => {
    test('previa monta as 4 mensagens', async () => {
        const { a } = app(base(), fakeClient(), fetchOk());
        const r = await request(a).post('/api/boas-vindas/efi/previa').send({ cliente_id: 'c1' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.mensagens.map((m) => m.tipo), ['texto', 'pdf', 'link', 'instalacao']);
        assert.deepStrictEqual(r.body.bloqueios, []);
        assert.match(r.body.mensagens[0].conteudo, /Ana/);
        assert.match(r.body.mensagens[3].conteudo, /R\$ 150,00.*20\/12\/2026/s);
    });

    test('envia 4 mensagens separadas na ordem', async () => {
        const c = fakeClient();
        const { a, db } = app(base(), c, fetchOk());
        const r = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(c.enviados.length, 4);
        assert.strictEqual(typeof c.enviados[0].conteudo, 'string');
        assert.strictEqual(c.enviados[1].conteudo.mimetype, 'application/pdf');
        assert.match(c.enviados[2].conteudo, /efi\.test\/carne/);
        assert.match(c.enviados[3].conteudo, /efi\.test\/inst/);
        assert.ok(db.ler('clientes/c1').boas_vindas_efi_em);
        assert.strictEqual(db.ler('clientes/c1').boas_vindas_efi_lock, null);
        const logs = db.caminhos('log_bot/').map((k) => db.ler(k));
        assert.ok(logs.some((l) => l.tipo === 'boas_vindas_efi'));
    });

    test('timeout do PDF: pula o PDF e ainda manda o link', async () => {
        const c = fakeClient();
        const falha = async () => { throw new DOMException('timeout', 'TimeoutError'); };
        const { a } = app(base(), c, falha);
        const r = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.pdf.ok, false);
        assert.strictEqual(c.enviados.length, 3);
        assert.match(c.enviados[1].conteudo, /efi\.test\/carne/);
    });

    test('PDF maior que 5 MB e pulado', async () => {
        const c = fakeClient();
        const { a } = app(base(), c, fetchOk(6 * 1024 * 1024));
        const r = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r.body.pdf.ok, false);
        assert.match(r.body.pdf.erro, /5mb/);
        assert.strictEqual(c.enviados.length, 3);
    });

    test('segunda chamada: 409 ja_enviada; reenviar:true passa', async () => {
        const c = fakeClient();
        const { a } = app(base(), c, fetchOk());
        await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        const r2 = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r2.status, 409);
        assert.strictEqual(r2.body.codigo, 'ja_enviada');
        assert.strictEqual(c.enviados.length, 4);
        const r3 = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1', reenviar: true });
        assert.strictEqual(r3.status, 200);
        assert.strictEqual(c.enviados.length, 8);
    });

    test('envio em andamento: segundo clique leva 409 em_andamento', async () => {
        let soltar;
        const travar = new Promise((res) => { soltar = res; });
        const c = fakeClient({ travar });
        const { a } = app(base(), c, fetchOk());
        const primeiro = request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' }).then((r) => r);
        await new Promise((r) => setTimeout(r, 100));
        const r2 = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r2.status, 409);
        assert.strictEqual(r2.body.codigo, 'em_andamento');
        soltar();
        assert.strictEqual((await primeiro).status, 200);
    });

    test('bloqueios: sem telefone e sem carne', async () => {
        const d = base();
        d['clientes/c1'] = { nome: 'Ana' };
        delete d['efi_carnes/k1'];
        const c = fakeClient();
        const { a } = app(d, c, fetchOk());
        const p = await request(a).post('/api/boas-vindas/efi/previa').send({ cliente_id: 'c1' });
        assert.deepStrictEqual(p.body.bloqueios, ['sem_telefone', 'sem_carne']);
        const r = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'c1' });
        assert.strictEqual(r.status, 422);
        assert.strictEqual(c.enviados.length, 0);
    });

    test('cliente fora da lista (sem doc em clientes): 404', async () => {
        const { a } = app(base(), fakeClient(), fetchOk());
        const r = await request(a).post('/api/boas-vindas/efi/enviar').send({ cliente_id: 'nao-existe' });
        assert.strictEqual(r.status, 404);
    });
});
