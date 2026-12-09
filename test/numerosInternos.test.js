// test/numerosInternos.test.js
//
// Pedido do dono em 07/09/2026: a caixa de entrada tinha que parar de listar
// numero da casa (admin, tecnico, atendente). O teste que importa e o do nono
// digito — o WhatsApp mostra '+55 81 9000-0001' e o JID pode chegar
// '5581990000001'. Comparar string crua deixaria metade da lista passar.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { chaveInterna, carregarChaves } = require('../services/numerosInternos');

const ENV = {
    ADMIN_PHONE: '558190000001,558190000002',
    EQUIPE_PHONE: '558190000003,558190000004,558190000005,558190000006',
};
const interno = (n) => carregarChaves(ENV).has(chaveInterna(n));

test('as duas variaveis somam na mesma lista', () => {
    assert.strictEqual(carregarChaves(ENV).size, 6);
});

test('o mesmo telefone casa com e sem o nono digito', () => {
    assert.strictEqual(chaveInterna('558190000001'), chaveInterna('5581990000001'));
    assert.ok(interno('558190000001'));
    assert.ok(interno('5581990000001'));
    assert.ok(interno('8190000001'));
});

test('aceita o formato que o WhatsApp mostra na tela', () => {
    assert.ok(interno('+55 81 9000-0003'));
    assert.ok(interno('(81) 99000-0004'));
});

test('cliente de verdade nao e interno', () => {
    assert.strictEqual(interno('5581999998888'), false);
    assert.strictEqual(interno(''), false);
    assert.strictEqual(interno(null), false);
});

test('LID nao vira interno — na duvida, grava a conversa', () => {
    // Sumir com mensagem de cliente e pior que listar uma da equipe.
    assert.strictEqual(interno('100000000000001@lid'), false);
});

test('lista vazia nao marca ninguem como interno', () => {
    const vazio = carregarChaves({});
    assert.strictEqual(vazio.size, 0);
    assert.strictEqual(vazio.has(chaveInterna('558190000001')), false);
});
