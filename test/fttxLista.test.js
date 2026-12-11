// test/fttxLista.test.js — filtro, ordem e pagina da lista de ONUs.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { lerFiltros, paginarOnus, faixaSinal, casaPop, casaFora } = require('../services/fttxLista');

const onu = (id, extra = {}) => ({
    id, slot: 7, pon: 0, onuid: id, phy_addr: `SN${id}`, login: `cli${id}`,
    info_rx: '-20.0', date_created: `2025-01-${String(id).padStart(2, '0')} 10:00:00`,
    _cliente: { estado: 'casado', nome: `Cliente ${id}` }, ...extra,
});

test('sem pagina na query: nao pagina (compatibilidade)', () => {
    assert.strictEqual(lerFiltros({}).paginar, false);
    assert.strictEqual(lerFiltros({ pagina: '1' }).paginar, true);
});

test('recentes primeiro, pagina de 2, total e paginas', () => {
    const lista = [onu(1), onu(3), onu(2), onu(4, { date_created: null })];
    const r = paginarOnus(lista, lerFiltros({ pagina: '1', por_pagina: '2' }));
    assert.deepStrictEqual(r.onus.map((o) => o.id), [3, 2]);
    assert.strictEqual(r.total, 4);
    assert.strictEqual(r.paginas, 2);
    const p2 = paginarOnus(lista, lerFiltros({ pagina: '2', por_pagina: '2' }));
    assert.deepStrictEqual(p2.onus.map((o) => o.id), [1, 4], 'sem data vai pro fim');
});

test('pagina alem do fim cai na ultima; por_pagina tem teto', () => {
    const r = paginarOnus([onu(1)], lerFiltros({ pagina: '9' }));
    assert.strictEqual(r.pagina, 1);
    assert.strictEqual(lerFiltros({ pagina: '1', por_pagina: '5000' }).porPagina, 200);
});

test('filtros: busca, PON, sinal e sem cliente', () => {
    const lista = [
        onu(1, { slot: 7, pon: 1 }),
        onu(2, { info_rx: '-29.5' }),
        onu(3, { info_rx: null }),
        onu(4, { _cliente: { estado: 'desconhecido' } }),
    ];
    const ids = (q) => paginarOnus(lista, lerFiltros({ pagina: '1', ...q })).onus.map((o) => o.id).sort();
    assert.deepStrictEqual(ids({ pon: '7/1' }), [1]);
    assert.deepStrictEqual(ids({ sinal: 'critico' }), [2]);
    assert.deepStrictEqual(ids({ sinal: 'sem' }), [3]);
    assert.deepStrictEqual(ids({ cliente: 'sem' }), [4]);
    assert.deepStrictEqual(ids({ busca: 'cliente 2' }), [2]);
    assert.deepStrictEqual(paginarOnus(lista, lerFiltros({ pagina: '1' })).pons, ['7/0', '7/1']);
});

test('ordem por sinal: pior primeiro, sem leitura no fim', () => {
    const lista = [onu(1, { info_rx: '-18' }), onu(2, { info_rx: null }), onu(3, { info_rx: '-30' })];
    const r = paginarOnus(lista, lerFiltros({ pagina: '1', ordem: 'sinal' }));
    assert.deepStrictEqual(r.onus.map((o) => o.id), [3, 1, 2]);
    assert.strictEqual(faixaSinal('-26'), 'atencao');
});

test('busca pelo serial da etiqueta e sinal saturado e critico', () => {
    const lista = [onu(1, { phy_addr: '4442313900000003' }), onu(2)];
    const r = paginarOnus(lista, lerFiltros({ pagina: '1', busca: 'db1900000003' }));
    assert.deepStrictEqual(r.onus.map((o) => o.id), [1]);
    assert.strictEqual(faixaSinal('-5'), 'critico');
    assert.strictEqual(faixaSinal('-8'), 'ok');
});

test('critico abaixo de -27 dBm (padrao da casa desde 08/12/2026, era -28)', () => {
    assert.strictEqual(faixaSinal('-27.5'), 'critico');
    assert.strictEqual(faixaSinal('-27.01'), 'critico');
    assert.strictEqual(faixaSinal('-27'), 'atencao');
    assert.strictEqual(faixaSinal('-25.1'), 'atencao');
    assert.strictEqual(faixaSinal('-25'), 'ok');
});

test('pop e fora: leitura da query e casamento', () => {
    assert.strictEqual(lerFiltros({ pop: ' OURO-PE ' }).pop, 'OURO-PE');
    assert.strictEqual(lerFiltros({ fora: '1' }).fora, true);
    assert.strictEqual(lerFiltros({ fora: '0' }).fora, false);
    const pop = { id: '2', docId: '2', nome: 'OURO-PE' };
    const pops = [{ id: '1', docId: '1', nome: 'JME-PE' }, pop];
    for (const alvo of ['OURO-PE', 'ouro-pe', 'OURO', 'ouro', '2']) assert.strictEqual(casaPop(pop, alvo, pops), true, alvo);
    assert.strictEqual(casaPop(pop, 'JME', pops), false);
    // Issue #11: sem a lista de POPs, o curto nao casa (nao da pra provar que e unico).
    assert.strictEqual(casaPop(pop, 'OURO'), false);
    assert.strictEqual(casaPop(pop, 'OURO-PE'), true);
    // Curto ambiguo: nenhum dos dois.
    const dois = [pop, { id: '3', docId: '3', nome: 'OURO-PB' }];
    assert.strictEqual(casaPop(pop, 'OURO', dois), false);
    assert.strictEqual(casaPop(null, 'OURO'), false, 'sem POP conhecido nao entra no filtro');
    assert.strictEqual(casaPop(null, ''), true, 'sem filtro entra');
    const caidos = new Set(['cli1']);
    assert.strictEqual(casaFora({ login: 'CLI1 ' }, caidos), true);
    assert.strictEqual(casaFora({ login: 'cli2' }, caidos), false);
    assert.strictEqual(casaFora({ login: null }, caidos), false);
});
