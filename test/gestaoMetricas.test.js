// test/gestaoMetricas.test.js — issue #35
// Metricas do Painel por POP em cima da copia do SGP (Firestore de mentira).
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const metricas = require('../services/gestao/metricas');
const setupRotasGestao = require('../routes/gestao');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

// 05/12/2026 12:00 BRT
const AGORA = Date.parse('2026-12-05T15:00:00Z');

function base() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } },
        sgp_contratos: {
            10: { pop_id: 1, status: 'Ativo' },
            11: { pop_id: 1, status: 'Ativo' },
            12: { pop_id: 1, status: 'Suspenso' },
            13: { pop_id: 1, status: 'Cancelado' },
            20: { pop_id: 2, status: 'Ativo' },
            21: { pop_id: 2, status: 'Ativo' },
        },
        sgp_titulos: {
            // contrato 10: vencido ha 6 dias (conta) e outro ha 10 (mesmo contrato, conta 1x)
            a1: { status: 'aberto', clienteContrato: '10', dataVencimento: '2026-11-29', valor: 100, valorCorrigido: 102 },
            a2: { status: 'aberto', clienteContrato: '10', dataVencimento: '2026-11-25', valor: 100, valorCorrigido: 0 },
            // contrato 11: vencido ha 3 dias (NAO conta) e exatamente 5 dias (NAO conta)
            a3: { status: 'aberto', clienteContrato: '11', dataVencimento: '2026-12-02', valor: 80 },
            a4: { status: 'aberto', clienteContrato: '11', dataVencimento: '2026-11-30', valor: 80 },
            // contrato cancelado vencido: NAO conta
            a5: { status: 'aberto', clienteContrato: '13', dataVencimento: '2026-10-01', valor: 90 },
            // contrato 20 (OURO): vencido, conta
            a6: { status: 'aberto', clienteContrato: '20', dataVencimento: '2026-11-01', valor: 70 },
            // pagos: 2 em dezembro (contam), 1 em novembro (nao), 1 cancelado em dezembro (nao)
            p1: { status: 'pago', clienteContrato: '10', dataPagamento: '2026-12-01', valorPago: 99.9 },
            p2: { status: 'pago', clienteContrato: '20', dataPagamento: '2026-12-04', valorPago: 50 },
            p3: { status: 'pago', clienteContrato: '20', dataPagamento: '2026-11-30', valorPago: 50 },
            p4: { status: 'cancelado', clienteContrato: '21', dataPagamento: '2026-12-03', valorPago: 50 },
        },
        sgp_espelho: {
            sessoes: { total: 5, por_pop: { 'JME-PE': 2, 'OURO-PE': 2, nao_identificado: 1 }, atualizado_em: '2026-12-05T06:30:00.000Z' },
            ultima_rodada: { concluida_em: '2026-12-05T06:31:00.000Z' },
        },
    };
}

const doPop = (r, nome) => r.pops.find((p) => p.nome === nome);

describe('metricas do painel (#35)', () => {
    beforeEach(() => metricas.limparCache());

    test('ativos, suspensos e contratos por POP', async () => {
        const r = await metricas.calcularMetricas(criarFirestoreFalso(base()), { agora: AGORA });
        const jme = doPop(r, 'JME-PE');
        assert.strictEqual(jme.ativos, 2);
        assert.strictEqual(jme.suspensos, 1);
        assert.strictEqual(jme.contratos, 4);
        assert.strictEqual(doPop(r, 'OURO-PE').ativos, 2);
        assert.strictEqual(r.totais.ativos, 4);
    });

    test('inadimplente: mais de 5 dias, contrato nao cancelado, conta o contrato uma vez', async () => {
        const r = await metricas.calcularMetricas(criarFirestoreFalso(base()), { agora: AGORA });
        const jme = doPop(r, 'JME-PE');
        assert.strictEqual(jme.inadimplentes, 1);
        assert.strictEqual(jme.valor_vencido, 202);   // 102 (corrigido) + 100 (corrigido 0 -> valor)
        assert.strictEqual(doPop(r, 'OURO-PE').inadimplentes, 1);
        assert.strictEqual(r.totais.inadimplentes, 2);
        assert.strictEqual(r.totais.valor_vencido, 272);
        assert.strictEqual(r.tolerancia_dias, 5);
    });

    test('recebido no mes: so pago com data no mes corrente', async () => {
        const r = await metricas.calcularMetricas(criarFirestoreFalso(base()), { agora: AGORA });
        assert.strictEqual(doPop(r, 'JME-PE').recebido_mes, 99.9);
        assert.strictEqual(doPop(r, 'OURO-PE').recebido_mes, 50);
        assert.strictEqual(r.totais.recebido_mes, 149.9);
        assert.strictEqual(r.totais.pagamentos_mes, 2);
        assert.strictEqual(r.mes, '2026-12');
    });

    test('online vem da foto das sessoes, com a hora da foto', async () => {
        const r = await metricas.calcularMetricas(criarFirestoreFalso(base()), { agora: AGORA });
        assert.strictEqual(doPop(r, 'JME-PE').online, 2);
        assert.strictEqual(r.totais.online, 5);   // inclui o nao identificado
        assert.strictEqual(r.sessoes_em, '2026-12-05T06:30:00.000Z');
        assert.strictEqual(r.copia_em, '2026-12-05T06:31:00.000Z');
    });

    test('sem foto de sessoes: online fica null, nunca zero', async () => {
        const dados = base();
        delete dados.sgp_espelho.sessoes;
        const r = await metricas.calcularMetricas(criarFirestoreFalso(dados), { agora: AGORA });
        assert.strictEqual(doPop(r, 'JME-PE').online, null);
        assert.strictEqual(r.totais.online, null);
    });

    test('o que nao tem fonte vai em sem_dado', async () => {
        const r = await metricas.calcularMetricas(criarFirestoreFalso(base()), { agora: AGORA });
        assert.deepStrictEqual(r.sem_dado, ['quedas_hoje', 'onus_criticas', 'serie_online_24h']);
        assert.strictEqual(r.truncado, false);
    });

    test('toda consulta tem limit', async () => {
        const db = criarFirestoreFalso(base());
        await metricas.calcularMetricas(db, { agora: AGORA });
        for (const c of db.consultas) assert.ok(c.limite > 0, `consulta sem limit em ${c.colecao}`);
    });

    test('cache: mesma rodada e mesmo dia nao leem os titulos de novo', async () => {
        const db = criarFirestoreFalso(base());
        const r1 = await metricas.metricasPainel(db, { agora: AGORA });
        const antes = db.consultas.length;
        const r2 = await metricas.metricasPainel(db, { agora: AGORA + 60_000 });
        assert.strictEqual(r1.cache, false);
        assert.strictEqual(r2.cache, true);
        assert.strictEqual(db.consultas.filter((c, i) => i >= antes && c.colecao === 'sgp_titulos').length, 0);
        assert.deepStrictEqual(r2.totais, r1.totais);
    });

    test('cache: dia novo recalcula', async () => {
        const db = criarFirestoreFalso(base());
        await metricas.metricasPainel(db, { agora: AGORA });
        const r = await metricas.metricasPainel(db, { agora: AGORA + 24 * 3600_000 });
        assert.strictEqual(r.cache, false);
        assert.strictEqual(r.hoje, '2026-12-06');
    });

    test('rota GET /api/gestao/metricas', async () => {
        const app = express();
        setupRotasGestao(app, { db: criarFirestoreFalso(base()) });
        const res = await request(app).get('/api/gestao/metricas');
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pops.length, 2);
        assert.ok('totais' in res.body);
    });
});
