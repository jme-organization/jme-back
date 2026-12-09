// test/divergenciaCiclo.test.js
//
// O caso que o dono viu em 06/09/2026: cliente com vencimento dia 30, pago
// certinho nos DOIS sistemas, aparecendo como "pago aqui, aberto no SGP".
//
// A causa: em 06/09 o ciclo do dia 30 já virou para setembro, e o boleto de
// 30/09 está aberto porque ainda faltam 24 dias pra vencer. Boleto futuro não é
// dívida — é agenda.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const sgp = require('../services/sgpService');
const { getCicloAtual } = require('../services/statusService');

const titulo = (venc, status = 'aberto') => ({ dataVencimento: venc, status, id: venc });

test('em 06/09 o ciclo do dia 30 já é setembro', () => {
    const hoje = new Date('2026-09-06T12:00:00Z');
    assert.strictEqual(getCicloAtual(30, hoje).docId, '09-2026');
});

test('boleto que ainda não venceu não entra na conta de divergência', () => {
    const titulos = [titulo('2026-09-30')];
    assert.deepStrictEqual(sgp.abertosVencidos(titulos, '2026-09-06'), []);
});

test('boleto vencido e não pago continua sendo divergência de verdade', () => {
    const titulos = [titulo('2026-08-30')];
    assert.strictEqual(sgp.abertosVencidos(titulos, '2026-09-06').length, 1);
});

test('o cenário completo do dia 30: pago em agosto, setembro em aberto', () => {
    const titulos = [titulo('2026-08-30', 'pago'), titulo('2026-09-30', 'aberto')];
    const ciclo = getCicloAtual(30, new Date('2026-09-06T12:00:00Z')).docId;

    // Nada pago no ciclo corrente (setembro) — é aqui que a checagem começava
    // a errar.
    assert.strictEqual(sgp.titulosPagosDoCiclo(titulos, ciclo).length, 0);

    // Há um aberto no ciclo corrente...
    const abertos = sgp.titulosAbertosDoCiclo(titulos, ciclo);
    assert.strictEqual(abertos.length, 1);

    // ...mas ele não venceu, então NÃO é divergência.
    assert.strictEqual(sgp.abertosVencidos(abertos, '2026-09-06').length, 0);
});

test('vencimento exatamente hoje conta como vencido', () => {
    assert.strictEqual(sgp.abertosVencidos([titulo('2026-09-06')], '2026-09-06').length, 1);
});
