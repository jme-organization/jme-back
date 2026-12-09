// test/cicloStatus30.test.js
//
// O caso que o dono viu em 07/09/2026: Viviane Soares da Silva, vencimento dia
// 30, agosto pago, aparecendo como inadimplente E pendente ao mesmo tempo.
//
// Ela era a ponta visivel. O levantamento na base mostrou 13 dos 16 clientes de
// dia 30 calculando 'inadimplente' com o mes anterior pago.
//
// A causa: `getCicloAtual(30)` responde "qual boleto esta na agenda hoje" e
// vira pra setembro ja no dia 6. Status e SGP usavam essa resposta pra
// perguntar outra coisa — "qual foi o ultimo vencimento que passou". Como o
// ciclo de setembro so vence dia 30, ele nao tem registro nenhum entre os dias
// 6 e 29, e "sem registro depois do dia 5" era lido como inadimplencia.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
    getCicloAtual,
    getCicloStatus,
    getCicloStatusParaCliente,
    calcularStatusCliente,
} = require('../services/statusService');

// 12:00Z pra ficar longe da borda de BRT (-3h) nos dois sentidos.
const em = (iso) => new Date(`${iso}T12:00:00Z`);

test('as duas perguntas tem respostas diferentes no dia 30', () => {
    // A agenda continua sendo setembro — o test/divergenciaCiclo.test.js
    // depende disso e segue valendo.
    assert.strictEqual(getCicloAtual(30, em('2026-09-07')).docId, '09-2026');
    // O status olha o ultimo vencimento que passou: 30/08.
    assert.strictEqual(getCicloStatus(30, em('2026-09-07')).docId, '08-2026');
});

test('no dia 30 o ciclo de status e sempre o mes anterior', () => {
    for (const dia of ['01', '05', '06', '15', '29', '30']) {
        assert.strictEqual(
            getCicloStatus(30, em(`2026-09-${dia}`)).docId, '08-2026',
            `dia ${dia} devia apontar pra 08-2026`,
        );
    }
    // Virada de mes: em outubro o ciclo de status passa a ser setembro.
    assert.strictEqual(getCicloStatus(30, em('2026-10-01')).docId, '09-2026');
    // Virada de ano.
    assert.strictEqual(getCicloStatus(30, em('2026-01-10')).docId, '12-2025');
});

test('vencimento 10 e 20 nao mudaram', () => {
    for (const dia of [10, 20]) {
        for (const data of ['2026-09-03', '2026-09-17', '2026-09-27']) {
            assert.strictEqual(
                getCicloStatus(dia, em(data)).docId,
                getCicloAtual(dia, em(data)).docId,
                `venc ${dia} em ${data} devia seguir getCicloAtual`,
            );
        }
    }
});

test('o caso da Viviane: venc 30, agosto pago, dia 7 — nao e inadimplente', () => {
    const cliente = { dia_vencimento: 30, status: 'pendente' };
    const historico = { '08-2026': { status: 'pago' }, '07-2026': { status: 'pago' } };
    assert.strictEqual(calcularStatusCliente(cliente, historico, em('2026-09-07')), 'pago');
});

test('quem realmente deve continua inadimplente', () => {
    const cliente = { dia_vencimento: 30, status: 'pendente' };
    const historico = { '08-2026': { status: 'pendente' } };
    assert.strictEqual(calcularStatusCliente(cliente, historico, em('2026-09-07')), 'inadimplente');
});

test('sem registro nenhum depois da tolerancia tambem e inadimplente', () => {
    const cliente = { dia_vencimento: 30, status: 'pendente' };
    // Dia 30: antes o guarda `diaHoje < 30` devolvia 'em_dia' aqui, escondendo
    // quem nao pagou o mes anterior justo no fim do mes.
    assert.strictEqual(calcularStatusCliente(cliente, {}, em('2026-09-30')), 'inadimplente');
});

test('dentro da tolerancia e pendente, nao inadimplente', () => {
    const cliente = { dia_vencimento: 30, status: 'pendente' };
    const historico = { '09-2026': { status: 'pendente' } };
    // 03/10: o vencimento de 30/09 passou, mas a tolerancia vai ate 05/10.
    assert.strictEqual(calcularStatusCliente(cliente, historico, em('2026-10-03')), 'pendente');
});

test('bloqueado e cancelado continuam fora do calculo', () => {
    const historico = { '08-2026': { status: 'pendente' } };
    for (const status of ['bloqueado', 'cancelado']) {
        assert.strictEqual(
            calcularStatusCliente({ dia_vencimento: 30, status }, historico, em('2026-09-07')),
            status,
        );
    }
});

test('cliente sem config_cobranca usa o ciclo de status', () => {
    const cliente = { dia_vencimento: 30 };
    assert.strictEqual(getCicloStatusParaCliente(cliente, em('2026-09-07')).docId, '08-2026');
});
