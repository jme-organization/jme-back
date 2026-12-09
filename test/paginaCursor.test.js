'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { TETO_LISTA, lerPagina } = require('../helpers/paginaCursor');

function consultaFalsa(total) {
    const docs = Array.from({ length: total }, (_, i) => ({ id: `d${i}` }));
    return {
        limit(n) { return { get: async () => { const d = docs.slice(0, n); return { docs: d, size: d.length }; } }; },
    };
}

test('ultima pagina cheia (exatamente TETO) nao devolve cursor', async () => {
    const r = await lerPagina(null, 'x', consultaFalsa(TETO_LISTA), { query: { paginar: '1' } }, 'x');
    assert.strictEqual(r.docs.length, TETO_LISTA);
    assert.strictEqual(r.proximoCursor, null);
});

test('sobrou doc alem do teto: devolve TETO docs e cursor do ultimo', async () => {
    const r = await lerPagina(null, 'x', consultaFalsa(TETO_LISTA + 5), { query: { paginar: '1' } }, 'x');
    assert.strictEqual(r.docs.length, TETO_LISTA);
    assert.strictEqual(r.proximoCursor, `d${TETO_LISTA - 1}`);
});
