// test/oltAllowlist.test.js — issue #28
// A OLT atende 4 POPs: nada que escreva pode chegar nela.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { comandoPermitido, comandoPermitidoNaInterface, exigirPermitido, COMANDOS_PERMITIDOS, COMANDOS_PERMITIDOS_NA_INTERFACE } = require('../services/oltHuawei/allowlist');
const { Operador } = require('../services/oltHuawei/operador');
const { abrirSessaoFalsa } = require('./helpers/oltFalsa');

const ESCRITA = [
    'ont delete 0 0',
    'ont add 0 3 sn-auth 485754434B14D84C omci ont-lineprofile-id 1 ont-srvprofile-id 1',
    'ont reset 0 4',
    'ont modify 0 4 desc X',
    'ont factory-setting-restore 0 4',
    'ont deactivate 0 4',
    'undo service-port 10',
    'service-port 10 vlan 100 gpon 0/1/0 ont 3 gemport 1',
    'interface gpon 0/7',
    'config',
    'save',
    'reload',
    'reset',
    'board reset 0/7',
    'shutdown',
    'quit',
    'enable',
    'scroll 512',
    'undo smart',
    'delete',
    'add',
    '',
    '   ',
];

describe('allowlist da OLT', () => {
    test('todo padrao comeca com "display "', () => {
        for (const re of [...COMANDOS_PERMITIDOS, ...COMANDOS_PERMITIDOS_NA_INTERFACE]) {
            assert.ok(re.source.startsWith('^display '), re.source);
        }
    });

    test('aceita os comandos de leitura validados na OLT real', () => {
        for (const c of [
            'display version', 'display board 0', 'display ont autofind all',
            'display ont info 0 7 0 all', 'display ont info 0/7/0 3', 'display ont info 0 7 0 3',
            'display ont info by-sn 4654544800000007', 'display ont version 0 7 0 3',
            'display alarm active all', 'display alarm active alarmparameter 0 7 0',
        ]) assert.strictEqual(comandoPermitido(c), true, c);
        for (const c of ['display ont optical-info 0 all', 'display ont optical-info 0 3', 'display ont register-info 0 3']) {
            assert.strictEqual(comandoPermitidoNaInterface(c), true, c);
            assert.strictEqual(comandoPermitido(c), false, `${c} so vale dentro da interface`);
        }
    });

    test('recusa qualquer comando de escrita ou de modo', () => {
        for (const c of ESCRITA) {
            assert.strictEqual(comandoPermitido(c), false, c);
            assert.strictEqual(comandoPermitidoNaInterface(c), false, c);
            assert.throws(() => exigirPermitido(c), (e) => e.codigo === 'comando_recusado');
        }
    });

    test('recusa escrita disfarcada de display (encadeamento, quebra de linha, lixo)', () => {

        for (const c of [
            'display version; reset',
            'display version\nreset',
            'display version\ront delete 0 0',
            'display version && ont delete 0 0',
            'display version | include x',
            'display board 0 reset',
            'display ont info 0 7 0 all\nundo service-port 1',
            'display ont info 0 7 0 all ont delete 0 1',
            'display ont info by-sn 465454480B27930',            // 15 hex
            'display ont info by-sn 4654544800000007 extra',
            'display ont info 0 7 0 1000',                        // 4 digitos
            `display ont info 0 7 0 ${'1'.repeat(200)}`,
            'DISPLAY version',
            'displayversion',
            'display current-configuration',                      // fora da allowlist (pode vazar config)
            'display alarm active',                               // sem parametro: nao e o comando validado
            null, undefined, 42, {},
        ]) {
            assert.strictEqual(comandoPermitido(c), false, JSON.stringify(c));
        }
    });

    test('o operador rejeita escrita SEM abrir conexao nem enviar nada', async () => {
        const { abrir, estado } = abrirSessaoFalsa({});
        const op = new Operador({}, { abrirSessao: abrir });
        for (const c of ESCRITA) {
            await assert.rejects(op.executar(c), (e) => e.codigo === 'comando_recusado', c);
            await assert.rejects(op.executarDetalhado(c), (e) => e.codigo === 'comando_recusado', c);
            await assert.rejects(op.executarNaInterface(0, 7, c), (e) => e.codigo === 'comando_recusado', c);
        }
        assert.strictEqual(estado.conexoes, 0, 'recusa acontece antes de conectar');
        op.fechar();
    });

    test('executarNaInterface valida frame/slot (nada de injetar no "interface gpon")', async () => {
        const { abrir, estado } = abrirSessaoFalsa({});
        const op = new Operador({}, { abrirSessao: abrir });
        for (const [f, s] of [['0; reset', 7], [0, '7\nreset'], [-1, 7], [0, 99], [0.5, 7], [0, null], [0, ''], [0, 'a']]) {
            await assert.rejects(op.executarNaInterface(f, s, 'display ont optical-info 0 all'), (e) => e.codigo === 'comando_recusado');
        }
        assert.strictEqual(estado.conexoes, 0);
        op.fechar();
    });
});
