// test/redeLeitura.test.js — Fase B: sinal das ONUs e o lado de LEITURA da coleta de rede
// (metricas, agrupar, ficha e as rotas novas). Firestore falso, nada de rede.
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

const sinal = require('../services/redeSinal');
const leitura = require('../services/gestao/rede');
const metricas = require('../services/gestao/metricas');
const gestao = require('../services/gestao/clientes');
const setupRotasGestao = require('../routes/gestao');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

let orig;
before(() => { orig = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {}; });
after(() => { [console.log, console.warn, console.error] = orig; });

const H = 60 * 60 * 1000;
const T11 = Date.parse('2026-12-05T14:00:05Z');   // 11:00:05 BRT

let flagAntes;
const ligar = () => { process.env.REDE_ONLINE_ENABLED = 'true'; };
const desligar = () => { delete process.env.REDE_ONLINE_ENABLED; };
before(() => { flagAntes = process.env.REDE_ONLINE_ENABLED; });
after(() => { if (flagAntes === undefined) delete process.env.REDE_ONLINE_ENABLED; else process.env.REDE_ONLINE_ENABLED = flagAntes; });

// ─────────────────────────────────────────────────────
// Sinal
// ─────────────────────────────────────────────────────

describe('sinal das ONUs: classificacao', () => {
    test('critico, atencao, degradou, ok e sem_sinal', () => {
        assert.strictEqual(sinal.classificar(-27.5), 'critico');
        assert.strictEqual(sinal.classificar(-7.5), 'critico');
        assert.strictEqual(sinal.classificar(-27), 'atencao');
        assert.strictEqual(sinal.classificar(-25.1), 'atencao');
        assert.strictEqual(sinal.classificar(-25), 'ok');
        assert.strictEqual(sinal.classificar(-22, -18.5), 'degradou');
        assert.strictEqual(sinal.classificar(-21, -18.5), 'ok', 'caiu 2,5 dB: nao degradou');
        assert.strictEqual(sinal.classificar(null), 'sem_sinal');
        assert.strictEqual(sinal.numeroDbm('-23,4'), -23.4);
        assert.strictEqual(sinal.numeroDbm(''), null);
        assert.strictEqual(sinal.numeroDbm('n/a'), null);
    });

    test('turnos BRT: atual, anteriores e proximo', () => {
        assert.strictEqual(sinal.turnoAtual(T11), '2026-12-05_11');
        assert.strictEqual(sinal.turnoAtual(Date.parse('2026-12-05T12:00:00Z')), '2026-12-04_23');   // 09h BRT
        assert.strictEqual(sinal.turnoAtual(Date.parse('2026-12-06T02:30:00Z')), '2026-12-05_23');   // 23:30 BRT
        assert.deepStrictEqual(sinal.turnosAnteriores('2026-12-05_11', 3), ['2026-12-04_23', '2026-12-04_11', '2026-12-03_23']);
        assert.strictEqual(sinal.msAteProximoTurno(Date.parse('2026-12-05T13:00:00Z')), H);           // 10h -> 11h
        assert.strictEqual(sinal.msAteProximoTurno(Date.parse('2026-12-05T15:00:00Z')), 11 * H);      // 12h -> 23h
    });
});

describe('sinal das ONUs: coleta', () => {
    const lista = [
        { id: 1, phy_addr: 'AAAA000000000001', login: 'Ana', olt_name: 'OLT1', slot: 7, pon: 1, info_rx: '-28.10', info_tx: '2.1', info_olt_rx: '-30' },
        { id: 2, phy_addr: 'AAAA000000000002', login: 'bia', olt_name: 'OLT1', slot: 7, pon: 1, info_rx: -26 },
        { id: 3, phy_addr: 'AAAA000000000003', login: 'caio', olt_name: 'OLT1', slot: 7, pon: 2, info_rx: -22 },
        { id: 4, phy_addr: 'AAAA000000000004', login: 'dani', info_rx: null },
        { id: 5, phy_addr: 'AAAA000000000005', login: 'edu', info_rx: -19 },
    ];
    const mapa = new Map([['ana', { pop: 'JME' }], ['bia', { pop: 'JME' }], ['caio', { pop: 'OURO' }]]);

    test('grava 1 doc por turno, conta criticas por POP, degradou contra a mediana', async () => {
        const hist = {};
        // caio esteve em -18 nas coletas anteriores: -22 e queda de 4 dB.
        for (const t of sinal.turnosAnteriores('2026-12-05_11', 3)) hist[t] = { dia: t.slice(0, 10), onus: { AAAA000000000003: [-18, null, null, 'caio', 'OLT1/7/2', 'OURO'] } };
        const db = criarFirestoreFalso({ onu_sinal_hist: hist }, { exigirLimit: true });
        let pedidos = 0;
        const r = await sinal.coletarSinal(db, { agora: T11, listarOnus: async (o) => { pedidos++; assert.deepStrictEqual(o, { fresco: true }); return { onus: lista }; }, obterMapa: async () => mapa });
        assert.strictEqual(pedidos, 1);
        assert.strictEqual(r.turno, '2026-12-05_11');
        assert.strictEqual(r.criticas, 1);
        assert.strictEqual(r.atencao, 1);
        assert.strictEqual(r.degradadas, 1);
        assert.strictEqual(r.sem_sinal, 1);
        const doc = db._doc('onu_sinal_hist', '2026-12-05_11');
        assert.deepStrictEqual(doc.onus.AAAA000000000001, [-28.1, 2.1, -30, 'ana', 'OLT1/7/1', 'JME']);
        assert.deepStrictEqual(doc.degradou, ['AAAA000000000003']);
        assert.strictEqual(doc.fonte, 'sgp');
        assert.strictEqual(doc.dia, '2026-12-05');
        const ponteiro = db._doc('config', 'rede_sinal_turno');
        assert.strictEqual(ponteiro.ultimo, '2026-12-05_11');
        assert.deepStrictEqual(ponteiro.criticas_por_pop, { JME: 1 });
    });

    test('reserva impede 2a coleta no mesmo turno', async () => {
        const db = criarFirestoreFalso({}, { exigirLimit: true });
        let pedidos = 0;
        const deps = { agora: T11, listarOnus: async () => { pedidos++; return { onus: lista }; } };
        await sinal.coletarSinal(db, deps);
        const r2 = await sinal.coletarSinal(db, { ...deps, agora: T11 + 60 * 1000 });
        assert.deepStrictEqual(r2, { pulada: 'ja_reservada', turno: '2026-12-05_11' });
        assert.strictEqual(pedidos, 1);
    });

    test('SGP fora: nada gravado no historico', async () => {
        const db = criarFirestoreFalso({}, { exigirLimit: true });
        const r = await sinal.coletarSinal(db, { agora: T11, listarOnus: async () => null });
        assert.strictEqual(r.erro, 'sgp_indisponivel');
        assert.strictEqual(db._docs('onu_sinal_hist').length, 0);
    });
});

// ─────────────────────────────────────────────────────
// Metricas
// ─────────────────────────────────────────────────────

const AGORA = Date.parse('2026-12-05T15:00:00Z');   // 12:00 BRT

function baseMetricas(extra = {}) {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        sgp_contratos: { 10: { pop_id: 1, status: 'Ativo' }, 20: { pop_id: 2, status: 'Ativo' } },
        sgp_titulos: {},
        sgp_espelho: {
            sessoes: { total: 5, por_pop: { JME: 3, OURO: 2 }, atualizado_em: '2026-12-05T06:30:00.000Z' },
            ultima_rodada: { concluida_em: '2026-12-05T06:31:00.000Z' },
        },
        ...extra,
    };
}

describe('/metricas com a coleta de rede', () => {
    beforeEach(() => { metricas.limparCache(); desligar(); });
    after(() => desligar());

    test('flag desligada: resposta identica a de hoje (sem_dado com os 3 itens)', async () => {
        const db = criarFirestoreFalso(baseMetricas({
            sessoes_agora: { atual: { total: 99, por_pop: { JME: 99 }, lido_em: new Date(AGORA).toISOString() } },
        }));
        const r = await metricas.metricasPainel(db, { agora: AGORA });
        assert.deepStrictEqual(r.sem_dado, ['quedas_hoje', 'onus_criticas', 'serie_online_24h']);
        assert.strictEqual(r.totais.online, 5);
        for (const k of ['online_origem', 'online_em', 'quedas_hoje', 'onus_criticas', 'serie_online_24h']) assert.ok(!(k in r), k);
        assert.ok(!db.consultas.some((q) => q.colecao.startsWith('sessoes')));
    });

    test('flag ligada e foto fresca: online ao vivo, quedas, serie 24h (hoje+ontem) e ONUs criticas', async () => {
        ligar();
        const db = criarFirestoreFalso(baseMetricas({
            sessoes_agora: { atual: { total: 7, por_pop: { JME: 4, OURO: 3 }, lido_em: new Date(AGORA - 3 * 60 * 1000).toISOString() } },
            sessoes_serie: {
                '2026-12-04': { b: { 1155: { t: 1, p: {} }, 1205: { t: 2, p: { JME: 2 } }, 2300: { t: 3, p: {} } }, quedas: 9 },
                '2026-12-05': { b: { 1150: { t: 6, p: { JME: 4 } }, 1200: { t: 7, p: { JME: 4 } } }, quedas: 2, quedas_por_pop: { JME: 2 } },
            },
            config: { rede_sinal_turno: { ultimo: '2026-12-05_11', coletado_em: '2026-12-05T14:00:05.000Z', criticas: 3, criticas_por_pop: { OURO: 3 } } },
        }));
        const r = await metricas.metricasPainel(db, { agora: AGORA });
        assert.strictEqual(r.online_origem, 'ao_vivo');
        assert.strictEqual(r.totais.online, 7);
        assert.strictEqual(r.pops.find((p) => p.nome === 'JME').online, 4);
        assert.strictEqual(r.quedas_hoje, 2);
        assert.strictEqual(r.pops.find((p) => p.nome === 'JME').quedas_hoje, 2);
        assert.strictEqual(r.pops.find((p) => p.nome === 'OURO').quedas_hoje, 0);
        assert.strictEqual(r.onus_criticas, 3);
        assert.strictEqual(r.pops.find((p) => p.nome === 'OURO').onus_criticas, 3);
        assert.deepStrictEqual(r.serie_online_24h.map((p) => p.em), [
            '2026-12-04T15:05:00.000Z', '2026-12-05T02:00:00.000Z', '2026-12-05T14:50:00.000Z', '2026-12-05T15:00:00.000Z',
        ], 'ontem 11:55 BRT fica fora das 24h; ontem 12:05 entra');
        assert.deepStrictEqual(r.sem_dado, []);

        // Cache pesado nao fica contaminado: a 2a chamada (cache) traz os mesmos campos ao vivo.
        const r2 = await metricas.metricasPainel(db, { agora: AGORA });
        assert.strictEqual(r2.cache, true);
        assert.strictEqual(r2.totais.online, 7);
        desligar();
        const r3 = await metricas.metricasPainel(db, { agora: AGORA });
        assert.strictEqual(r3.totais.online, 5, 'objeto do cache nao foi mutado');
    });

    test('flag ligada e foto velha: online cai pra copia, quedas seguem', async () => {
        ligar();
        const db = criarFirestoreFalso(baseMetricas({
            sessoes_agora: { atual: { total: 7, por_pop: { JME: 7 }, lido_em: new Date(AGORA - 40 * 60 * 1000).toISOString() } },
        }));
        const r = await metricas.metricasPainel(db, { agora: AGORA });
        assert.strictEqual(r.online_origem, 'copia');
        assert.strictEqual(r.online_em, '2026-12-05T06:30:00.000Z');
        assert.strictEqual(r.totais.online, 5);
        assert.deepStrictEqual(r.sem_dado, ['quedas_hoje', 'onus_criticas', 'serie_online_24h']);
    });
});

// ─────────────────────────────────────────────────────
// Agrupar e ficha
// ─────────────────────────────────────────────────────

function baseClientes(atual) {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' } },
        sgp_contratos: {
            10: { id_contrato: 10, id_cliente: 1, pop_id: 1, status: 'ativo', endereco: { logradouro: 'Rua A', bairro: 'Centro' } },
            11: { id_contrato: 11, id_cliente: 2, pop_id: 1, status: 'ativo', endereco: { logradouro: 'Rua A', bairro: 'Centro' } },
            12: { id_contrato: 12, id_cliente: 3, pop_id: 1, status: 'ativo', endereco: { logradouro: 'Rua A', bairro: 'Centro' } },
            13: { id_contrato: 13, id_cliente: 4, pop_id: 1, status: 'ativo', endereco: { logradouro: 'Rua B', bairro: 'Centro' } },
        },
        sgp_clientes: {
            1: { id: 1, nome: 'Ana', contratos: [{ id: 10, servicos: [{ login: 'Ana' }] }] },
            2: { id: 2, nome: 'Bia', contratos: [{ id: 11, servicos: [{ login: 'bia' }] }] },
            3: { id: 3, nome: 'Caio', contratos: [{ id: 12, servicos: [{ login: 'caio' }] }] },
            4: { id: 4, nome: 'Dani', contratos: [{ id: 13, servicos: [{ login: 'dani' }] }] },
        },
        sgp_onus: { o1: { login: 'Ana', phy_addr: 'AAAA000000000001', olt_name: 'OLT1', slot: 7, pon: 1 } },
        sgp_espelho: { sessoes_ativas: { logins: ['ana'], atualizado_em: '2026-12-05T06:30:00.000Z' } },
        sessoes_agora: { atual },
        sessoes_eventos: {
            e1: { login: 'caio', dia: '2026-12-05', pop: 'JME', pon: 'OLT1/7/1', rua: 'Rua A', bairro: 'Centro', caiu_em: '2026-12-05T13:00:00.000Z', voltou_em: null, duracao_min: null, oscilacoes: 0, em_massa: false },
            e0: { login: 'caio', dia: '2026-12-01', pop: 'JME', caiu_em: '2026-12-01T13:00:00.000Z', voltou_em: '2026-12-01T13:30:00.000Z', duracao_min: 30, em_massa: true },
            e2: { login: 'dani', dia: '2026-12-05', pop: 'JME', pon: null, rua: 'Rua B', bairro: 'Centro', caiu_em: '2026-12-05T12:00:00.000Z', voltou_em: '2026-12-05T12:40:00.000Z', duracao_min: 40, oscilacoes: 2, em_massa: true },
            e3: { login: 'x', dia: '2026-12-05', pop: 'OURO', pon: 'OLT2/1/1', caiu_em: '2026-12-05T11:00:00.000Z', voltou_em: null, em_massa: false },
        },
    };
}

const atualFresco = () => ({
    logins: ['ana', 'dani'], total: 2, por_pop: { JME: 2 },
    ausentes: { bia: '2026-12-05T14:50:00.000Z' },
    eventos: { caio: { id: 'e1', caiu_em: '2026-12-05T13:00:00.000Z', voltou_em: null, oscilacoes: 0 } },
    lido_em: new Date().toISOString(),
});

describe('agrupar com a coleta de rede', () => {
    after(() => desligar());

    test('dado fresco: online e caidos_agora numericos', async () => {
        ligar();
        const db = criarFirestoreFalso(baseClientes(atualFresco()), { exigirLimit: true });
        const r = await gestao.agruparClientes(db, { por: 'rua' });
        const a = r.grupos.find((g) => g.chave === 'Rua A');
        assert.strictEqual(a.total, 3);
        assert.strictEqual(a.online, 1);
        assert.strictEqual(a.caidos_agora, 2, 'bia ausente + caio com evento aberto');
        assert.ok(a.online_em);
        const b = r.grupos.find((g) => g.chave === 'Rua B');
        assert.strictEqual(b.online, 1);
        assert.strictEqual(b.caidos_agora, 0);
        assert.ok(!('_logins' in a.clientes[0]));
    });

    test('dado velho: online null', async () => {
        ligar();
        const atual = { ...atualFresco(), lido_em: new Date(Date.now() - 2 * H).toISOString() };
        const r = await gestao.agruparClientes(criarFirestoreFalso(baseClientes(atual)), { por: 'rua' });
        for (const g of r.grupos) { assert.strictEqual(g.online, null); assert.strictEqual(g.caidos_agora, null); }
    });

    test('flag desligada: igual a antes (online null, sem campos novos)', async () => {
        desligar();
        const r = await gestao.agruparClientes(criarFirestoreFalso(baseClientes(atualFresco())), { por: 'rua' });
        for (const g of r.grupos) { assert.strictEqual(g.online, null); assert.ok(!('caidos_agora' in g)); }
    });
});

describe('ficha com a coleta de rede', () => {
    after(() => desligar());
    const deps = { sgp: { sgpAtivo: () => false }, olt: { habilitada: () => false, configCompleta: () => false } };

    test('fresco: origem ao_vivo, visto_em e ultima_queda (a mais recente)', async () => {
        ligar();
        const db = criarFirestoreFalso(baseClientes(atualFresco()), { exigirLimit: true });
        const caio = await gestao.fichaCliente(db, '12', deps);
        assert.deepStrictEqual(caio.conexao, {
            disponivel: true, origem: 'ao_vivo', conectado: false,
            visto_em: '2026-12-05T13:00:00.000Z', atualizado_em: caio.conexao.atualizado_em,
            ultima_queda: { caiu_em: '2026-12-05T13:00:00.000Z', voltou_em: null, duracao_min: null, em_massa: false },
        });
        const ana = await gestao.fichaCliente(db, '10', deps);
        assert.strictEqual(ana.conexao.conectado, true);
        assert.strictEqual(ana.conexao.visto_em, ana.conexao.atualizado_em);
        assert.strictEqual(ana.conexao.ultima_queda, null);
    });

    test('foto velha: cai na copia e leva a ultima_queda junto', async () => {
        ligar();
        const atual = { ...atualFresco(), lido_em: '2026-01-01T00:00:00.000Z' };
        const r = await gestao.fichaCliente(criarFirestoreFalso(baseClientes(atual)), '13', deps);
        assert.strictEqual(r.conexao.origem, 'copia');
        assert.strictEqual(r.conexao.ultima_queda.duracao_min, 40);
    });

    test('flag desligada: conexao da copia, sem campo novo', async () => {
        desligar();
        const r = await gestao.fichaCliente(criarFirestoreFalso(baseClientes(atualFresco())), '10', deps);
        assert.deepStrictEqual(r.conexao, { disponivel: true, origem: 'copia', conectado: true, atualizado_em: '2026-12-05T06:30:00.000Z' });
    });
});

// ─────────────────────────────────────────────────────
// Rotas novas
// ─────────────────────────────────────────────────────

function app(db) {
    const a = express();
    setupRotasGestao(a, { db });
    return a;
}

describe('rotas /api/gestao/rede/*', () => {
    after(() => desligar());

    test('quedas: agrupa por PON (padrao), rua e pop; filtra POP; valida', async () => {
        const db = criarFirestoreFalso({ ...baseClientes(atualFresco()), sgp_pops: { 1: { id: 1, pop: 'JME' } } }, { exigirLimit: true });
        const r = await request(app(db)).get('/api/gestao/rede/quedas?dia=2026-12-05');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.dia, '2026-12-05');
        assert.strictEqual(r.body.por, 'pon');
        assert.strictEqual(r.body.total, 3);
        assert.strictEqual(r.body.abertos, 2);
        assert.strictEqual(r.body.em_massa, 1);
        assert.deepStrictEqual(r.body.grupos.map((g) => g.chave).sort(), ['OLT1/7/1', 'OLT2/1/1', 'sem_dado']);
        const g = r.body.grupos.find((x) => x.chave === 'OLT1/7/1');
        assert.deepStrictEqual(Object.keys(g), ['chave', 'total', 'abertos', 'em_massa', 'eventos', 'rua_provavel', 'rua_fracao']);
        assert.deepStrictEqual(Object.keys(g.eventos[0]), ['id', 'login', 'contrato_id', 'pop', 'pon', 'rua', 'bairro', 'rua_provavel', 'rua_fracao', 'caiu_em', 'confirmada_em', 'voltou_em', 'duracao_min', 'oscilacoes', 'em_massa']);
        // Evento de antes de 08/12/2026 (sem rua_provavel) e coletor parado: nulos.
        assert.strictEqual(g.rua_provavel, null);
        assert.strictEqual(g.rua_fracao, null);

        const porRua = await request(app(db)).get('/api/gestao/rede/quedas?dia=2026-12-05&por=rua&pop=jme');
        assert.deepStrictEqual(porRua.body.grupos.map((x) => x.chave).sort(), ['Rua A (Centro)', 'Rua B (Centro)']);
        assert.strictEqual(porRua.body.total, 2);
        assert.ok(porRua.body.grupos.every((x) => x.rua_provavel === null && x.rua_fracao === null), 'rua_provavel so no grupo de PON');

        assert.strictEqual((await request(app(db)).get('/api/gestao/rede/quedas?dia=ontem')).status, 400);
        const ruim = await request(app(db)).get('/api/gestao/rede/quedas?por=bairro');
        assert.strictEqual(ruim.status, 400);
        assert.strictEqual(ruim.body.codigo, 'por_quedas_invalido');
        assert.ok(db.consultas.every((q) => q.limite));
    });

    test('onus-criticas: le o ultimo doc, classifica e filtra POP', async () => {
        const db = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
            config: { rede_sinal_turno: { ultimo: '2026-12-05_11', coletado_em: '2026-12-05T14:00:05.000Z' } },
            onu_sinal_hist: {
                '2026-12-05_11': {
                    coletado_em: '2026-12-05T14:00:05.000Z', fonte: 'sgp', degradou: ['S3'],
                    onus: {
                        S1: [-28.1, 2, -30, 'ana', 'OLT1/7/1', 'JME'],
                        S2: [-26, null, null, 'bia', 'OLT1/7/1', 'JME'],
                        S3: [-22, null, null, 'caio', 'OLT1/7/2', 'OURO'],
                        S4: [null, null, null, 'dani', null, 'JME'],
                        S5: [-19, null, null, 'edu', null, 'JME'],
                    },
                },
            },
        }, { exigirLimit: true });
        const r = await request(app(db)).get('/api/gestao/rede/onus-criticas');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual({ ...r.body, onus: undefined }, {
            disponivel: true, turno: '2026-12-05_11', coletado_em: '2026-12-05T14:00:05.000Z', fonte: 'sgp',
            total_onus: 5, criticas: 1, atencao: 1, degradadas: 1, sem_sinal: 1,
            limites: { critico_min: -27, critico_max: -8, atencao_min: -25, degradou_db: 3 }, onus: undefined,
        });
        assert.deepStrictEqual(r.body.onus.map((o) => [o.serial, o.nivel]), [['S1', 'critico'], ['S3', 'degradou'], ['S2', 'atencao']]);
        assert.deepStrictEqual(r.body.onus[0], { serial: 'S1', login: 'ana', pon: 'OLT1/7/1', pop: 'JME', rx: -28.1, tx: 2, olt_rx: -30, nivel: 'critico' });
        const so = await request(app(db)).get('/api/gestao/rede/onus-criticas?pop=ouro');
        assert.strictEqual(so.body.total_onus, 1);
        const vazio = await request(app(criarFirestoreFalso())).get('/api/gestao/rede/onus-criticas');
        assert.strictEqual(vazio.body.disponivel, false);
        assert.strictEqual(vazio.body.motivo, 'sem_coleta');
    });

    test('filtro de POP aceita nome curto, completo, id; desconhecido = 400', async () => {
        const dados = {
            sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } },
            config: { rede_sinal_turno: { ultimo: '2026-12-05_11' } },
            onu_sinal_hist: { '2026-12-05_11': { coletado_em: '2026-12-05T14:00:05.000Z', onus: {
                S1: [-28.1, 2, -30, 'ana', 'OLT1/7/1', 'JME-PE'],
                S2: [-28.5, 2, -30, 'bia', 'OLT1/7/2', 'OURO-PE'],
            } } },
        };
        const base = baseClientes(atualFresco());
        const db = criarFirestoreFalso({ ...base, ...dados, config: { ...(base.config || {}), ...dados.config } }, { exigirLimit: true });
        const evs = Object.values(base.sessoes_eventos || {});
        const jmeEv = evs.filter((e) => e.dia === '2026-12-05' && e.pop === 'JME').length;
        const a = app(db);
        for (const v of ['JME', 'jme-pe', '1']) {
            const o = await request(a).get(`/api/gestao/rede/onus-criticas?pop=${v}`);
            assert.strictEqual(o.status, 200, v);
            assert.deepStrictEqual(o.body.onus.map((x) => x.serial), ['S1'], v);
        }
        const q = await request(a).get('/api/gestao/rede/quedas?dia=2026-12-05&pop=JME-PE');
        assert.strictEqual(q.status, 200);
        assert.strictEqual(q.body.total, jmeEv);
        for (const rota of ['quedas?dia=2026-12-05', 'onus-criticas']) {
            const r = await request(a).get(`/api/gestao/rede/${rota}${rota.includes('?') ? '&' : '?'}pop=XYZ`);
            assert.strictEqual(r.status, 400, rota);
            assert.strictEqual(r.body.codigo, 'pop_desconhecido');
        }
    });

    test('sinal do cliente: ultimas coletas da ONU, por serial', async () => {
        const hist = {};
        const turnos = [sinal.turnoAtual(), ...sinal.turnosAnteriores(sinal.turnoAtual(), 2)];
        turnos.forEach((t, i) => { hist[t] = { coletado_em: `c${i}`, onus: { AAAA000000000001: [-20 - i, null, null, 'ana', 'OLT1/7/1', 'JME'] } }; });
        const db = criarFirestoreFalso({ ...baseClientes(atualFresco()), onu_sinal_hist: hist }, { exigirLimit: true });
        const r = await request(app(db)).get('/api/gestao/cliente/10/sinal');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.disponivel, true);
        assert.strictEqual(r.body.serial, 'AAAA000000000001');
        assert.deepStrictEqual(r.body.pontos.map((p) => p.rx), [-22, -21, -20], 'do mais velho pro mais novo');
        assert.deepStrictEqual(Object.keys(r.body.pontos[0]), ['turno', 'em', 'rx', 'tx', 'olt_rx', 'nivel']);
        const cabo = await request(app(db)).get('/api/gestao/cliente/13/sinal');
        assert.deepStrictEqual(cabo.body.motivo, 'sem_onu');
        assert.strictEqual((await request(app(db)).get('/api/gestao/cliente/999/sinal')).status, 404);
        assert.strictEqual((await request(app(db)).get('/api/gestao/cliente/a%20b/sinal')).status, 400);
    });

    test('estado: saude da coleta', async () => {
        ligar();
        const atual = { ...atualFresco(), ultima_ok_em: new Date().toISOString(), falhas_seguidas: 0, ultima_falha: { em: 'x', motivo: 'http_500' }, gravacoes_hoje: 40, gravacoes_dia: require('../services/sgpEspelho').diaBRT() };
        const db = criarFirestoreFalso({ ...baseClientes(atual), config: { rede_sinal_turno: { ultimo: '2026-12-05_11', coletado_em: 'y', criticas: 2, sem_sinal: 13 } } });
        const r = await request(app(db)).get('/api/gestao/rede/estado');
        assert.deepStrictEqual(Object.keys(r.body), ['habilitado', 'alerta_whatsapp', 'lido_em', 'ultima_ok_em', 'fresco', 'total', 'ausentes', 'quedas_abertas', 'alertas_ativos', 'falhas_seguidas', 'ultima_falha', 'gravacoes_hoje', 'sinal', 'central']);
        assert.deepStrictEqual(r.body.central, { habilitado: false, ok: null, desde: null, ultimo_ping_ms: null, atualizado_em: null, ultimo_evento: null });
        assert.strictEqual(r.body.habilitado, true);
        assert.strictEqual(r.body.fresco, true);
        assert.strictEqual(r.body.ausentes, 1);
        assert.strictEqual(r.body.quedas_abertas, 1);
        assert.strictEqual(r.body.gravacoes_hoje, 40);
        assert.deepStrictEqual(r.body.sinal, { turno: '2026-12-05_11', coletado_em: 'y', criticas: 2, sem_sinal: 13 });
        desligar();
        const off = await request(app(criarFirestoreFalso())).get('/api/gestao/rede/estado');
        assert.strictEqual(off.body.habilitado, false);
        assert.strictEqual(off.body.fresco, false);
    });

    test('quedas: grupo de PON leva rua_provavel/rua_fracao dos eventos (a mais repetida)', async () => {
        const fr = { qtd: 25, total: 31 };
        const ev = (login, extra) => ({ login, dia: '2026-12-05', pop: 'OURO', pon: '7/2', caiu_em: '2026-12-05T11:00:00.000Z', voltou_em: null, em_massa: true, ...extra });
        const db = criarFirestoreFalso({
            sessoes_eventos: {
                a: ev('a', { rua_provavel: 'Rua Lage de Una (Alto José do Pinho)', rua_fracao: fr }),
                b: ev('b', { rua_provavel: 'Rua Lage de Una (Alto José do Pinho)', rua_fracao: fr }),
                c: ev('c', { rua_provavel: 'Rua Velha (Centro)', rua_fracao: { qtd: 3, total: 30 } }),
                d: ev('d', { pon: '9/9' }),
            },
        }, { exigirLimit: true });
        const r = await request(app(db)).get('/api/gestao/rede/quedas?dia=2026-12-05');
        const pon = r.body.grupos.find((g) => g.chave === '7/2');
        assert.strictEqual(pon.rua_provavel, 'Rua Lage de Una (Alto José do Pinho)');
        assert.deepStrictEqual(pon.rua_fracao, fr);
        const outra = r.body.grupos.find((g) => g.chave === '9/9');
        assert.strictEqual(outra.rua_provavel, null);
        const porPop = await request(app(db)).get('/api/gestao/rede/quedas?dia=2026-12-05&por=pop');
        assert.strictEqual(porPop.body.grupos[0].rua_provavel, null);
    });

    test('quedas?abertas=1: so as abertas agora, de qualquer dia (quem caiu 23:50 nao some a meia-noite)', async () => {
        const ev = (login, dia, caiu, extra = {}) => ({ login, dia, pop: 'OURO', pon: '7/2', caiu_em: caiu, voltou_em: null, em_massa: true, rua_provavel: 'Rua Lage de Una (Alto José do Pinho)', rua_fracao: { qtd: 25, total: 31 }, ...extra });
        const db = criarFirestoreFalso({
            sessoes_agora: { atual: {
                lido_em: new Date().toISOString(),
                eventos: {
                    ontem: { id: 'ontem_1', caiu_em: '2026-12-08T02:50:00.000Z', voltou_em: null },
                    hoje: { id: 'hoje_1', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: null },
                    fechado: { id: 'fechado_1', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: '2026-12-08T04:20:00.000Z' },
                    corrida: { id: 'corrida_1', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: null },
                    jme: { id: 'jme_1', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: null },
                },
            } },
            sessoes_eventos: {
                ontem_1: ev('ontem', '2026-12-07', '2026-12-08T02:50:00.000Z'),
                hoje_1: ev('hoje', '2026-12-08', '2026-12-08T04:00:00.000Z'),
                fechado_1: ev('fechado', '2026-12-08', '2026-12-08T04:00:00.000Z', { voltou_em: '2026-12-08T04:20:00.000Z' }),
                // O espelho ainda diz aberto, mas o doc ja voltou: fora.
                corrida_1: ev('corrida', '2026-12-08', '2026-12-08T04:00:00.000Z', { voltou_em: '2026-12-08T04:25:00.000Z' }),
                jme_1: ev('jme', '2026-12-08', '2026-12-08T04:00:00.000Z', { pop: 'JME', pon: '1/1' }),
            },
            sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        }, { exigirLimit: true });
        const r = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1&dia=2026-12-08');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.abertas, true);
        assert.strictEqual(r.body.dia, null, 'dia e ignorado');
        assert.strictEqual(r.body.origem, 'espelho');
        assert.strictEqual(r.body.total, 3);
        assert.strictEqual(r.body.abertos, 3);
        const pon = r.body.grupos.find((g) => g.chave === '7/2');
        assert.deepStrictEqual(pon.eventos.map((e) => e.login).sort(), ['hoje', 'ontem'], 'a de ontem 23:50 BRT continua');
        assert.strictEqual(pon.rua_provavel, 'Rua Lage de Una (Alto José do Pinho)');
        const soOuro = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1&pop=OURO');
        assert.strictEqual(soOuro.body.total, 2);
        // Sem abertas, segue por dia.
        const dia = await request(app(db)).get('/api/gestao/rede/quedas?dia=2026-12-07');
        assert.strictEqual(dia.body.abertas, undefined);
        assert.strictEqual(dia.body.total, 1);

        // Com o coletor neste processo, os ids vem da memoria.
        const redeOnline = require('../services/redeOnline');
        const orig = redeOnline.coletorAtual;
        try {
            redeOnline.coletorAtual = () => ({ _estado: { carregado: true, anteriores: new Set(), ultimaOkMs: Date.now(), eventos: new Map([['hoje', { id: 'hoje_1', voltou_em: null }]]) } });
            const m = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1');
            assert.strictEqual(m.body.origem, 'memoria');
            assert.deepStrictEqual(m.body.grupos.flatMap((g) => g.eventos.map((e) => e.login)), ['hoje']);
        } finally {
            redeOnline.coletorAtual = orig;
        }
        // Sem coleta nenhuma: vazio, com a origem dizendo por que.
        const vazio = await request(app(criarFirestoreFalso({}, { exigirLimit: true }))).get('/api/gestao/rede/quedas?abertas=1');
        assert.strictEqual(vazio.body.origem, 'sem_coleta');
        assert.strictEqual(vazio.body.total, 0);
    });

    test('quedas?abertas=1: dado velho vem marcado (obsoleto) e o resultado e cacheado por foto', async () => {
        leitura._limparCacheAbertas();
        const velho = new Date(Date.now() - 40 * 60 * 1000).toISOString();
        const base = (lido) => criarFirestoreFalso({
            sessoes_agora: { atual: { lido_em: lido, eventos: { a: { id: 'a_1', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: null } } } },
            sessoes_eventos: { a_1: { login: 'a', dia: '2026-12-08', pop: 'OURO', pon: '7/2', caiu_em: '2026-12-08T04:00:00.000Z', voltou_em: null } },
        });
        const v = await request(app(base(velho))).get('/api/gestao/rede/quedas?abertas=1');
        assert.strictEqual(v.body.origem, 'espelho_velho');
        assert.strictEqual(v.body.obsoleto, true);
        assert.strictEqual(v.body.total, 1, 'mostra o que tem, marcado como velho');

        const fresco = new Date().toISOString();
        const db = base(fresco);
        const r1 = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1');
        assert.strictEqual(r1.body.origem, 'espelho');
        assert.strictEqual(r1.body.obsoleto, false);
        const antes = db.leituras.docGets;
        const r2 = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1');
        assert.deepStrictEqual(r2.body, r1.body);
        assert.strictEqual(db.leituras.docGets - antes, 1, 'so a foto (atual); os eventos vem do cache');
        // Foto nova (outra rodada): le de novo.
        await db.collection('sessoes_agora').doc('atual').set({ lido_em: new Date(Date.now() + 1000).toISOString(), eventos: {} });
        const r3 = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1');
        assert.strictEqual(r3.body.total, 0);

        // Memoria: ultima rodada boa ha 40 min = memoria_velha.
        const redeOnline = require('../services/redeOnline');
        const orig = redeOnline.coletorAtual;
        try {
            redeOnline.coletorAtual = () => ({ _estado: { carregado: true, anteriores: new Set(), ultimaOkMs: Date.now() - 40 * 60 * 1000, eventos: new Map() } });
            const m = await request(app(db)).get('/api/gestao/rede/quedas?abertas=1');
            assert.strictEqual(m.body.origem, 'memoria_velha');
            assert.strictEqual(m.body.obsoleto, true);
        } finally {
            redeOnline.coletorAtual = orig;
        }
    });

    test('estado: central vem do espelho rede_vigia/central quando o vigia nao roda aqui', async () => {
        const db = criarFirestoreFalso({ rede_vigia: { central: { ok: false, desde: '2026-12-08T03:00:00.000Z', ultimo_ping_ms: 98, atualizado_em: '2026-12-08T03:02:00.000Z', evento: { caiu_em: '2026-12-08T03:00:00.000Z', voltou_em: null, duracao_min: null, avisado: true } } } });
        const r = await request(app(db)).get('/api/gestao/rede/estado');
        assert.deepStrictEqual(r.body.central, {
            habilitado: false, ok: false, desde: '2026-12-08T03:00:00.000Z', ultimo_ping_ms: 98, atualizado_em: '2026-12-08T03:02:00.000Z',
            ultimo_evento: { caiu_em: '2026-12-08T03:00:00.000Z', voltou_em: null, duracao_min: null },
        });
    });

    test('fresco: limite de 15 min', () => {
        const agora = Date.parse('2026-12-05T15:00:00Z');
        assert.strictEqual(leitura.fresco({ lido_em: '2026-12-05T14:45:00.000Z' }, agora), true);
        assert.strictEqual(leitura.fresco({ lido_em: '2026-12-05T14:44:59.000Z' }, agora), false);
        assert.strictEqual(leitura.fresco(null, agora), false);
    });
});
