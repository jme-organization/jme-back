// test/cancelamentos.test.js — pedir cancelamento nao apaga mais o cliente (PR #100).
// Firestore com transacao de verdade (leitura depois de escrita = erro) e
// subcolecao: o historico de pagamentos tem que sobreviver ao pedido.
'use strict';
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const setupRotas = require('../routes/cancelamentos');
const { foraDoCiclo, deveSerCobrado, getCicloStatusParaCliente, getCicloAtual } = require('../services/statusService');
const cacheLeituras = require('../services/cacheLeituras');

const CICLO_10 = getCicloStatusParaCliente({ dia_vencimento: 10 }).docId;

function montar(dados, { porNome = [] } = {}) {
    const db = criarFirestoreTx(dados);
    const app = express();
    app.use(express.json());
    const avisos = [];
    setupRotas(app, {
        db, banco: { buscarClientePorNome: async () => porNome }, ADMINISTRADORES: ['1@c.us'],
        sseService: { notificar() {} },
        client: { sendMessage: async (n, t) => { avisos.push(t); } },
        botIniciadoEm: null,
    });
    return { app, db, avisos };
}

const pedir = (app, corpo) => request(app).post('/api/cancelamentos').send(corpo);
const desistir = (app, id) => request(app).post(`/api/cancelamentos/${id}/cancelar`).send({});
const confirmar = (app, id) => request(app).post(`/api/cancelamentos/${id}/confirmar`).send({});

describe('pedido de cancelamento', () => {
    test('mantem o doc, o historico e marca cancelado com o status de antes', async () => {
        const t = montar({
            'clientes/c1': { nome: 'Maria', base_id: 1, status: 'pago', dia_vencimento: 10 },
            [`clientes/c1/historico_pagamentos/${CICLO_10}`]: { status: 'pago', referencia: 'x' },
            'clientes/c1/historico_pagamentos/01-2026': { status: 'pago' },
        });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Maria', motivo: 'mudou' });
        assert.strictEqual(r.status, 200);
        const cli = t.db.ler('clientes/c1');
        assert.ok(cli, 'cliente continua existindo');
        assert.strictEqual(cli.status, 'cancelado');
        assert.strictEqual(cli.status_antes_cancelamento, 'pago');
        assert.strictEqual(cli.cancelamento_id, r.body.id);
        assert.strictEqual(t.db.ler('clientes/c1/historico_pagamentos/01-2026').status, 'pago', 'historico fica');
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO_10}`).status, 'pago');
        assert.strictEqual(t.db.ler(`cancelamentos/${r.body.id}`).status, 'solicitado');
        assert.strictEqual(t.avisos.length, 1);
        // Fora do ciclo: nao recebe cobranca.
        assert.ok(foraDoCiclo(cli));
        assert.strictEqual(deveSerCobrado(cli, null), false);
    });

    test('POST duplo devolve o mesmo pedido, sem segundo aviso', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const a = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        const b = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        assert.strictEqual(b.status, 200);
        assert.strictEqual(b.body.id, a.body.id);
        assert.strictEqual(b.body.ja_existia, true);
        assert.strictEqual(t.db.caminhos('cancelamentos/').length, 1);
        assert.strictEqual(t.avisos.length, 1);
        assert.strictEqual(t.db.ler('clientes/c1').status_antes_cancelamento, 'pendente');
    });

    test('cliente ja cancelado (pedido confirmado ou contrato): 409 ja_cancelado, nada criado', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const a = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        await confirmar(t.app, a.body.id);
        const b = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        assert.strictEqual(b.status, 409);
        assert.strictEqual(b.body.codigo, 'ja_cancelado');
        assert.strictEqual(t.db.caminhos('cancelamentos/').length, 1);

        const o = montar({ 'clientes/c2': { nome: 'Ana', status: 'cancelado', status_antes_cancelamento: 'pendente', dia_vencimento: 10 } });
        const r = await pedir(o.app, { cliente_id: 'c2', nome: 'Ana' });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'ja_cancelado');
        assert.strictEqual(o.db.caminhos('cancelamentos/').length, 0);
        assert.strictEqual(o.avisos.length, 0);
    });

    test('pedido novo leva o marcador cliente_mantido', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        assert.strictEqual(t.db.ler(`cancelamentos/${r.body.id}`).cliente_mantido, true);
    });
});

describe('desistiu: volta pelo historico, nunca copia pago/promessa as cegas', () => {
    const casos = [
        { nome: 'pago sem registro do ciclo vira pendente', antes: 'pago', extra: {}, espera: 'pendente' },
        { nome: 'pago com registro pago no ciclo volta pago', antes: 'pago', extra: { [`clientes/c1/historico_pagamentos/${CICLO_10}`]: { status: 'pago' } }, espera: 'pago' },
        { nome: 'promessa sem promessa pendente vira pendente', antes: 'promessa', extra: {}, espera: 'pendente' },
        { nome: 'promessa com promessa pendente (cliente_id) volta promessa', antes: 'promessa', extra: { 'promessas/p1': { cliente_id: 'c1', status: 'pendente' } }, espera: 'promessa' },
        { nome: 'promessa antiga casada pelo numero volta promessa', antes: 'promessa', extra: { 'promessas/p2': { numero: '5586999112233@c.us', status: 'pendente' } }, espera: 'promessa' },
        { nome: 'promessa antiga gravada sem o 9 tambem casa', antes: 'promessa', extra: { 'promessas/p3': { numero: '558699112233@c.us', status: 'pendente' } }, espera: 'promessa' },
        { nome: 'promessa de outro numero nao casa', antes: 'promessa', extra: { 'promessas/p4': { numero: '5586988887777@c.us', status: 'pendente' } }, espera: 'pendente' },
        { nome: 'isento volta isento', antes: 'isento', extra: {}, espera: 'isento' },
    ];
    for (const c of casos) {
        test(c.nome, async () => {
            const t = montar({ 'clientes/c1': { nome: 'Maria', status: c.antes, dia_vencimento: 10, telefones: ['86999112233'] }, ...c.extra });
            const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Maria' });
            const d = await desistir(t.app, r.body.id);
            assert.strictEqual(d.status, 200);
            assert.strictEqual(d.body.status_cliente, c.espera);
            const cli = t.db.ler('clientes/c1');
            assert.strictEqual(cli.status, c.espera);
            assert.strictEqual(cli.status_antes_cancelamento, null);
            assert.strictEqual(cli.cancelamento_id, null);
            assert.strictEqual(t.db.ler(`cancelamentos/${r.body.id}`).status, 'desistiu');
        });
    }

    test('bloqueado volta bloqueado, com o rastro do bloqueio intacto', async () => {
        const t = montar({ 'clientes/c1': { nome: 'B', status: 'bloqueado', status_antes_bloqueio: 'pendente', bloqueado_em: '2026-12-01', dia_vencimento: 10 } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'B' });
        await desistir(t.app, r.body.id);
        const cli = t.db.ler('clientes/c1');
        assert.strictEqual(cli.status, 'bloqueado');
        assert.strictEqual(cli.status_antes_bloqueio, 'pendente');
        assert.strictEqual(cli.bloqueado_em, '2026-12-01');
    });

    test('promessa: acha a do cliente mesmo com 300+ promessas pendentes de outros', async () => {
        const muitas = {};
        for (let i = 0; i < 350; i++) muitas[`promessas/a${String(i).padStart(3, '0')}`] = { numero: `55869${String(10000000 + i)}@c.us`, status: 'pendente' };
        const t = montar({ 'clientes/c1': { nome: 'M', status: 'promessa', dia_vencimento: 10, telefones: ['86999112233'] }, ...muitas, 'promessas/zz': { numero: '5586999112233@c.us', status: 'pendente' } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'M' });
        assert.strictEqual((await desistir(t.app, r.body.id)).body.status_cliente, 'promessa');
    });

    test('legado (sem marcador): recria com o id original, no mesmo commit; duplo clique nao duplica', async () => {
        const t = montar({
            'cancelamentos/k1': { cliente_id: 'sumiu', base_id: 1, nome: 'Velho', status: 'solicitado', dia_vencimento: 20 },
            'clientes/sumiu/historico_pagamentos/01-2026': { status: 'pago' },
        });
        // Segundo clique: o pedido ja fechou no mesmo commit da recriacao -> 409.
        // (Corrida real entre os dois e a transacao do Firestore que resolve.)
        const d1 = await desistir(t.app, 'k1');
        const d2 = await desistir(t.app, 'k1');
        assert.deepStrictEqual([d1.status, d2.status], [200, 409]);
        const novos = t.db.caminhos('clientes/').filter((k) => k.split('/').length === 2);
        assert.deepStrictEqual(novos, ['clientes/sumiu']);
        assert.strictEqual(t.db.ler('clientes/sumiu').status, 'pendente');
        assert.strictEqual(t.db.ler('cancelamentos/k1').status, 'desistiu');
        assert.strictEqual(t.db.ler('cancelamentos/k1').cliente_recriado_id, 'sumiu');
    });

    test('legado sem cliente_id: id fixo legado-<pedido>; quem ja voltou pelo nome nao e recriado', async () => {
        const t = montar({ 'cancelamentos/k2': { base_id: 1, nome: 'Bot', status: 'solicitado' } });
        assert.strictEqual((await desistir(t.app, 'k2')).body.status_cliente, 'pendente');
        assert.ok(t.db.ler('clientes/legado-k2'));
        const o = montar({ 'cancelamentos/k3': { base_id: 1, nome: 'Voltou', status: 'solicitado' } }, { porNome: [{ id: 'x', nome: 'Voltou' }] });
        const d = await desistir(o.app, 'k3');
        assert.strictEqual(d.body.status_cliente, null);
        assert.strictEqual(o.db.caminhos('clientes/').length, 0);
        assert.strictEqual(o.db.ler('cancelamentos/k3').status, 'desistiu');
    });

    test('legado com o doc do cliente existindo e cancelado por este pedido: volta pelo historico, nao recria', async () => {
        const t = montar({
            'cancelamentos/k4': { cliente_id: 'c1', base_id: 1, nome: 'Ze', status: 'solicitado' },
            'clientes/c1': { nome: 'Ze', status: 'cancelado', status_antes_cancelamento: 'pago', cancelamento_id: 'k4', dia_vencimento: 10 },
        });
        const d = await desistir(t.app, 'k4');
        assert.strictEqual(d.body.status_cliente, 'pendente');   // 'pago' sem registro do ciclo
        assert.strictEqual(d.body.cliente_recriado_id, undefined);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
        assert.strictEqual(t.db.ler('clientes/c1').cancelamento_id, null);
    });

    test('legado: nome que so casa por prefixo nao impede recriar ("Maria" x "Maria Jose")', async () => {
        const t = montar({ 'cancelamentos/k5': { base_id: 1, nome: 'Maria', status: 'solicitado' } }, { porNome: [{ id: 'x', nome: 'Maria José' }] });
        assert.strictEqual((await desistir(t.app, 'k5')).body.status_cliente, 'pendente');
        assert.ok(t.db.ler('clientes/legado-k5'));
        const o = montar({ 'cancelamentos/k6': { base_id: 1, nome: 'joão  silva', status: 'solicitado' } }, { porNome: [{ id: 'x', nome: 'Joao Silva' }] });
        assert.strictEqual((await desistir(o.app, 'k6')).body.status_cliente, null);
        assert.strictEqual(o.db.ler('clientes/legado-k6'), undefined);
    });

    test('pedido NOVO sem cliente_id (ou cliente sumido) nunca recria ninguem', async () => {
        const t = montar({});
        const r = await pedir(t.app, { nome: 'Sem Id', base_id: 1 });
        const d = await desistir(t.app, r.body.id);
        assert.strictEqual(d.status, 200);
        assert.strictEqual(d.body.status_cliente, null);
        assert.strictEqual(t.db.caminhos('clientes/').length, 0);
    });
});

describe('confirmar e excluir', () => {
    test('confirmar mantem o cliente cancelado; nao confirma duas vezes', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        assert.strictEqual((await confirmar(t.app, r.body.id)).status, 200);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
        assert.strictEqual(t.db.ler(`cancelamentos/${r.body.id}`).status, 'confirmado');
        assert.strictEqual((await confirmar(t.app, r.body.id)).status, 409);
        // Confirmado nao "desiste" por aqui (cliente que volta: reativar pela ficha).
        assert.strictEqual((await desistir(t.app, r.body.id)).status, 409);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
    });

    test('confirmar depois do desistiu e recusado (nao re-cancela quem voltou)', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        await desistir(t.app, r.body.id);
        assert.strictEqual((await confirmar(t.app, r.body.id)).status, 409);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
    });

    test('excluir pedido aberto e recusado; pedido fechado sai e o cliente fica', async () => {
        const t = montar({ 'clientes/c1': { nome: 'Joao', status: 'pendente', dia_vencimento: 10 } });
        const r = await pedir(t.app, { cliente_id: 'c1', nome: 'Joao' });
        const del = await request(t.app).delete(`/api/cancelamentos/${r.body.id}`);
        assert.strictEqual(del.status, 409);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
        await confirmar(t.app, r.body.id);
        assert.strictEqual((await request(t.app).delete(`/api/cancelamentos/${r.body.id}`)).status, 200);
        assert.strictEqual(t.db.ler(`cancelamentos/${r.body.id}`), undefined);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
    });
});

describe('cancelado fica fora dos totais', () => {
    beforeEach(() => cacheLeituras.invalidar());

    test('dashboard e planilha: cancelado nao conta como pendente nem no total', async () => {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const ciclo = getCicloAtual(10, agoraBR).docId;
        const db = criarFirestoreFalso({
            bases: { 1: { nome: 'JME', criado_em: '2026-01-01' } },
            clientes: {
                a: { nome: 'A', base_id: 1, dia_vencimento: 10, status: 'pago' },
                b: { nome: 'B', base_id: 1, dia_vencimento: 10, status: 'pendente' },
                c: { nome: 'C', base_id: 1, dia_vencimento: 10, status: 'cancelado' },
            },
            [`clientes/a/historico_pagamentos`]: { [ciclo]: { status: 'pago' } },
            [`clientes/c/historico_pagamentos`]: { [ciclo]: { status: 'pago' } },
        });
        const app = express();
        const ctx = { db, banco: {}, sseService: null, ADMINISTRADORES: [] };
        require('../routes/dashboard')(app, ctx);
        require('../routes/relatorios')(app, ctx);

        const rb = (await request(app).get('/api/dashboard/resumo-bases')).body;
        const jme = rb.bases[0];
        assert.deepStrictEqual({ total: jme.total, pagos: jme.pagos, pendentes: jme.pendentes, cancelados: jme.cancelados }, { total: 2, pagos: 1, pendentes: 1, cancelados: 1 });
        assert.strictEqual(rb.totalPendentes, 1);

        const p = (await request(app).get('/api/planilha/resumo')).body['10'];
        assert.deepStrictEqual({ total: p.total, pagos: p.pagos, pendentes: p.pendentes, fora: p.fora_do_ciclo, cancelados: p.cancelados }, { total: 2, pagos: 1, pendentes: 1, fora: 1, cancelados: 1 });
        // Continua na lista, marcado (mesmo com registro pago no ciclo).
        assert.strictEqual(p.clientes.find(x => x.nome === 'C').status, 'cancelado');
    });
});
