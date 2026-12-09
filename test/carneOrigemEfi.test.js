// test/carneOrigemEfi.test.js — issue #38
// Cliente com carne emitido na Efi (`carne_origem: 'efi'`) nunca entra na
// renovacao do SGP: senao recebe dois boletos por mes.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const carne = require('../services/carneService');
const sgp = require('../services/sgpService');
const { instalarFirebaseFalso } = require('./helpers/ambienteSeguro');
const setupRotas = require('../routes/carne-renovacao');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

// firebase-admin/firestore nao existe no Node 20 do CI: stub antes de carregar o sync.
instalarFirebaseFalso(null);
const sync = require('../services/sgpSyncService');

const clientes = () => ({
    a: { nome: 'Ana', base_id: 1, cpf: '111', sgp_contrato: 10 },
    b: { nome: 'Beto', base_id: 1, cpf: '222', sgp_contrato: 20, carne_origem: 'efi' },
});

describe('helpers', () => {
    test('carneEmitidoPelaEfi so vale para efi', () => {
        assert.strictEqual(carne.carneEmitidoPelaEfi({ carne_origem: 'efi' }), true);
        assert.strictEqual(carne.carneEmitidoPelaEfi({ carne_origem: 'sgp' }), false);
        assert.strictEqual(carne.carneEmitidoPelaEfi({}), false);
        assert.strictEqual(carne.carneEmitidoPelaEfi(null), false);
    });

    test('removerCarneEfi (timer) tira o cliente Efi lendo o doc atual', async () => {
        const db = criarFirestoreFalso({ clientes: clientes() });
        const alvos = await carne.removerCarneEfi(db, [{ id: 'a', contrato: 10 }, { id: 'b', contrato: 20 }]);
        assert.deepStrictEqual(alvos.map(x => x.id), ['a']);
    });
});

describe('sincronizacao: listas de renovacao', () => {
    const orig = {};
    const chaves = ['baixarBaseClientes', 'indexarBase', 'resolverIdentidade', 'listarTitulos'];

    function mock(titulosPorCpf) {
        orig.sgpAtivo = sgp.sgpAtivo; sgp.sgpAtivo = () => true;
        for (const k of chaves) orig[k] = sgp[k];
        sgp.baixarBaseClientes = async () => ({});
        sgp.indexarBase = () => ({});
        sgp.resolverIdentidade = (c) => ({
            confiavel: true, cpfSgp: c.cpf, cliente: { nome: c.nome },
            contrato: { id: c.sgp_contrato, status: 'Ativo' },
        });
        sgp.listarTitulos = async (cpf) => titulosPorCpf[cpf];
    }
    const restaurar = () => { sgp.sgpAtivo = orig.sgpAtivo; for (const k of chaves) sgp[k] = orig[k]; };

    test('carne acabando e sem titulo ignoram cliente Efi', async () => {
        mock({ 111: [], 222: [] });
        try {
            const db = criarFirestoreFalso({ bases: { 1: {} }, clientes: clientes() });
            const r = await sync.sincronizarBaixas(db, { simular: true });
            const ids = r.semMatch.map(x => x.id);
            assert.deepStrictEqual(ids, ['a'], 'so a Ana (SGP) aparece sem titulo');
        } finally { restaurar(); }
    });

    test('carne acabando: Efi fora, SGP dentro', async () => {
        const t = [{ dataVencimento: '2020-01-10', status: 'aberto', valor: 60 }];
        mock({ 111: t, 222: t });
        try {
            const db = criarFirestoreFalso({ bases: { 1: {} }, clientes: clientes() });
            const r = await sync.sincronizarBaixas(db, { simular: true });
            assert.deepStrictEqual(r.carneAcabando.map(x => x.id), ['a']);
        } finally { restaurar(); }
    });
});

describe('POST /api/carne/renovacao/gerar', () => {
    const origAtivo = sgp.sgpAtivo;
    const origTitulos = sgp.listarTitulos;
    function app(db) {
        const a = express();
        a.use(express.json());
        setupRotas(a, { db });
        return a;
    }
    function ligar() {
        sgp.sgpAtivo = () => true;
        const chamadas = [];
        sgp.listarTitulos = async (cpf) => { chamadas.push(cpf); return null; };
        return chamadas;
    }
    const desligar = () => { sgp.sgpAtivo = origAtivo; sgp.listarTitulos = origTitulos; };

    test('409 por cliente_id, sem chamar o SGP', async () => {
        const chamadas = ligar();
        try {
            const db = criarFirestoreFalso({ clientes: clientes() });
            const r = await request(app(db)).post('/api/carne/renovacao/gerar').send({ cliente_id: 'b' });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.body.codigo, 'carne_origem_efi');
            assert.strictEqual(r.body.erro, 'Carnê deste cliente é emitido pela Efí');
            assert.strictEqual(chamadas.length, 0);
        } finally { desligar(); }
    });

    test('409 por contrato, com consulta limitada', async () => {
        const chamadas = ligar();
        try {
            const db = criarFirestoreFalso({ clientes: clientes() });
            const r = await request(app(db)).post('/api/carne/renovacao/gerar').send({ contrato: 20, cpf: '222' });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(chamadas.length, 0);
            assert.ok(db.consultas.every(c => c.limite), 'toda consulta tem limit');
        } finally { desligar(); }
    });

    test('cliente SGP segue o fluxo normal (nao e 409)', async () => {
        const chamadas = ligar();
        try {
            const db = criarFirestoreFalso({ clientes: clientes() });
            const r = await request(app(db)).post('/api/carne/renovacao/gerar').send({ cliente_id: 'a' });
            assert.notStrictEqual(r.status, 409);
            assert.deepStrictEqual(chamadas, ['111']);
        } finally { desligar(); }
    });
});

describe('carne Efi: na duvida, ninguem (#38)', () => {
    test('falha ao ler os clientes pula a rodada inteira', async () => {
        const db = { collection: () => ({ doc: (id) => ({ id }) }), getAll: async () => { throw new Error('firestore fora'); } };
        const r = await carne.removerCarneEfi(db, [{ id: 'a', contrato: '1', cpf: '1' }]);
        assert.deepStrictEqual(r, []);
    });

    test('contrato gravado como numero tambem e reconhecido', async () => {
        const db = criarFirestoreFalso({ clientes: { c9: { sgp_contrato: 812, carne_origem: 'efi' } } });
        assert.strictEqual(await carne.alvoComCarneEfi(db, { contrato: '812' }), true);
        assert.strictEqual(await carne.alvoComCarneEfi(db, { contrato: '999' }), false);
    });
});
