// test/conversasChamado.test.js — "Virar chamado" nao duplica; assumir avisa as abas.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

function montar(dados) {
    const db = criarFirestoreFalso(dados);
    const app = express();
    app.use(express.json());
    const avisos = [];
    const sseService = { notificar: (r) => avisos.push(r) };
    require('../routes/conversas')(app, { db, sseService });
    require('../routes/chamados')(app, {
        db, sseService,
        banco: { dbAtualizarChamado: async (id, st) => db.collection('chamados').doc(id).update({ status: st }) },
    });
    return { app, db, avisos };
}

test('segundo "virar chamado" do mesmo numero devolve o mesmo chamado', async () => {
    const { app, db } = montar({ conversas: { '5587999990000': { nome_contato: 'Ana' } } });
    const a = await request(app).post('/api/conversas/5587999990000/chamado').send({});
    const b = await request(app).post('/api/conversas/5587999990000/chamado').send({});
    assert.strictEqual(a.status, 200);
    assert.strictEqual(b.body.chamado_id, a.body.chamado_id);
    assert.strictEqual(b.body.ja_existia, true);
    const todos = await db.collection('chamados').where('numero', '==', '5587999990000@c.us').limit(10).get();
    assert.strictEqual(todos.size, 1);
});

test('chamado fechado nao impede abrir outro', async () => {
    const { app } = montar({ chamados: { velho: { numero: '5587999990000@c.us', status: 'fechado' } } });
    const r = await request(app).post('/api/conversas/5587999990000/chamado').send({});
    assert.notStrictEqual(r.body.chamado_id, 'velho');
});

test('assumir avisa as abas pelo SSE', async () => {
    const { app, avisos } = montar({ chamados: { c1: { numero: '1@c.us', status: 'aberto' } } });
    const r = await request(app).post('/api/chamados/c1/assumir').send({});
    assert.strictEqual(r.status, 200);
    assert.ok(avisos.includes('chamados'));
});
