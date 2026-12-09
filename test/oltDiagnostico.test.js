// test/oltDiagnostico.test.js — issue #28
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { diagnosticarQueda, categoriaDaCausa, classificarRx, LIMIARES_RX } = require('../services/oltHuawei/diagnostico');
const { parseOnuDetalhe, parseRegistro } = require('../services/oltHuawei/parsers');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'olt', n), 'utf8');
const off = (causa) => ({ estado: 'offline', ultimaCausaQueda: causa });

describe('diagnosticarQueda', () => {
    test('dying-gasp = energia do cliente', () => {
        const d = diagnosticarQueda(off('dying-gasp'));
        assert.strictEqual(d.causa, 'energia_cliente');
        assert.match(d.acao, /cliente/i);
        assert.strictEqual(diagnosticarQueda(off('ONT dying-gasp')).causa, 'energia_cliente'); // texto do register-info
    });

    test('LOS = fibra do tronco', () => {
        const d = diagnosticarQueda(off('LOS'));
        assert.strictEqual(d.causa, 'fibra_tronco');
        assert.match(d.acao, /rede/i);
    });

    test('LOSi/LOBi = drop/conector/ONU (nao confunde com LOS)', () => {
        for (const c of ['LOSi', 'LOBi', 'ONT LOSi/LOBi alarm']) {
            assert.strictEqual(diagnosticarQueda(off(c)).causa, 'drop_ou_onu', c);
        }
    });

    test('LOFi, rogue, reset, desativada, autenticacao', () => {
        assert.strictEqual(diagnosticarQueda(off('LOFi')).causa, 'atenuacao_ou_onu');
        assert.strictEqual(diagnosticarQueda(off('Rogue ONT')).causa, 'onu_rogue');
        assert.match(diagnosticarQueda(off('Rogue ONT')).acao, /URGENTE/);
        assert.strictEqual(diagnosticarQueda(off('ONT reset')).causa, 'reinicio');
        assert.strictEqual(diagnosticarQueda(off('ONT deactivated')).causa, 'desativada');
        assert.strictEqual(diagnosticarQueda(off('authentication failed')).causa, 'autenticacao_invalida');
    });

    test('offline sem causa ou com causa desconhecida e indeterminada', () => {
        assert.strictEqual(diagnosticarQueda(off(null)).causa, 'indeterminada');
        assert.strictEqual(diagnosticarQueda(off('-')).causa, 'indeterminada');
        const d = diagnosticarQueda(off('algo novo'));
        assert.strictEqual(d.causa, 'indeterminada');
        assert.match(d.explicacao, /algo novo/);
    });

    test('online: classifica o Rx pelos limiares (marcados como nao confirmados)', () => {
        const on = { estado: 'online' };
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -19 }).causa, 'ok');
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -25.5 }).causa, 'sinal_fraco');
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -27.5 }).causa, 'sinal_critico');
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -30.7 }).causa, 'sinal_critico');
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -5 }).causa, 'sinal_saturado');
        assert.strictEqual(diagnosticarQueda(on).causa, 'online_sem_sinal');
        assert.strictEqual(diagnosticarQueda(on, { rxDbm: -19 }).limiaresConfirmados, false);
        assert.strictEqual(LIMIARES_RX.confirmado, false);
        assert.strictEqual(classificarRx(-8), 'ideal');
        assert.strictEqual(classificarRx(null), null);
    });

    test('sem dados da ONU', () => {
        assert.strictEqual(diagnosticarQueda(null).causa, 'indeterminada');
        assert.strictEqual(diagnosticarQueda({}).causa, 'indeterminada');
    });

    test('categoriaDaCausa', () => {
        assert.strictEqual(categoriaDaCausa(null), null);
        assert.strictEqual(categoriaDaCausa('-'), null);
        assert.strictEqual(categoriaDaCausa('LOS'), 'los');
        assert.strictEqual(categoriaDaCausa('LOSi'), 'losi-lobi');
    });

    test('com a saida real: ONU offline por dying-gasp e historico da ONU', () => {
        const onu = parseOnuDetalhe(fx('ont-info-offline.txt'));
        const d = diagnosticarQueda(onu);
        assert.strictEqual(d.causa, 'energia_cliente');
        const ev = parseRegistro(fx('register-info.txt'));
        assert.strictEqual(diagnosticarQueda({ estado: 'offline', ultimaCausaQueda: ev[0].causa }).causa, 'energia_cliente');
    });
});
