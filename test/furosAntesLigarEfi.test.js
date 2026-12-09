// test/furosAntesLigarEfi.test.js — #57: cobranca e renovacao seguras antes de ligar a Efi.
'use strict';

const { test, describe, mock } = require('node:test');
const assert = require('node:assert');
const { instalarFirebaseFalso } = require('./helpers/ambienteSeguro');
const { criarFirestoreTx } = require('./helpers/firestoreTx');

instalarFirebaseFalso(null);
const carne = require('../services/carneService');
const { conciliacaoNaoConfirmou } = require('../services/efi/conciliacao');
const { verificarCobrancasAutomaticas } = require('../services/adminService');

describe('alvoComCarneEfi por cpf', () => {
    const db = () => criarFirestoreTx({
        'clientes/a': { cpf: '123.456.789-01', carne_origem: 'efi' },
        'clientes/b': { cpf: '98765432100', carne_origem: 'efi' },
        'clientes/c': { cpf: '11122233344' },
    });
    test('cpf so, formatado ou so digitos, acha o cliente Efi', async () => {
        assert.strictEqual(await carne.alvoComCarneEfi(db(), { cpf: '12345678901' }), true);
        assert.strictEqual(await carne.alvoComCarneEfi(db(), { cpf: '123.456.789-01' }), true);
        assert.strictEqual(await carne.alvoComCarneEfi(db(), { cpf: '987.654.321-00' }), true);
    });
    test('cpf de cliente normal ou desconhecido nao bloqueia', async () => {
        assert.strictEqual(await carne.alvoComCarneEfi(db(), { cpf: '11122233344' }), false);
        assert.strictEqual(await carne.alvoComCarneEfi(db(), { cpf: '00000000000' }), false);
        assert.strictEqual(await carne.alvoComCarneEfi(db(), {}), false);
    });
});

describe('conciliacaoNaoConfirmou', () => {
    test('falha, pulada e espera estourada nao confirmam; rodada normal confirma', () => {
        assert.strictEqual(conciliacaoNaoConfirmou(null), true);
        assert.strictEqual(conciliacaoNaoConfirmou({ pulada: 'efi_sem_configuracao' }), true);
        assert.strictEqual(conciliacaoNaoConfirmou({ esperaEstourou: true }), true);
        assert.strictEqual(conciliacaoNaoConfirmou({ erroNaRodada: true }), true);
        assert.strictEqual(conciliacaoNaoConfirmou({ consultados: 3, aplicadas: 1 }), false);
        assert.strictEqual(conciliacaoNaoConfirmou({ reaproveitado: true, consultados: 0 }), false);
    });
});

describe('aviso de pendentes com Efi sem conciliacao', () => {
    // Terca 15/12/2026: dia 10 / limite.
    const rodar = async (opcoes) => {
        mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 15, 13) });
        const log = console.log; console.log = () => {};
        try {
            const db = criarFirestoreTx({
                'clientes/efi': { nome: 'EFI', dia_vencimento: 10, status: 'pendente', carne_origem: 'efi' },
                'clientes/normal': { nome: 'NORMAL', dia_vencimento: 10, status: 'pendente' },
            });
            const msgs = [];
            const client = { sendMessage: async (_, t) => { msgs.push(t); } };
            await verificarCobrancasAutomaticas(client, db, ['adm@c.us'], 'normal', null, () => true, opcoes);
            return msgs.join('\n');
        } finally { console.log = log; mock.timers.reset(); }
    };
    test('com pularCarneEfi: so o cliente normal e avisado', async () => {
        const t = await rodar({ pularCarneEfi: true });
        assert.ok(t.includes('NORMAL'));
        assert.ok(!t.includes('EFI'));
    });
    test('sem a opcao: todos como sempre', async () => {
        const t = await rodar();
        assert.ok(t.includes('NORMAL') && t.includes('EFI'));
    });
});
