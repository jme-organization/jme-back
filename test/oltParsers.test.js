// test/oltParsers.test.js — issue #28
// Parsers calibrados com saida CRUA capturada da MA5680T real (test/fixtures/olt/).
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../services/oltHuawei/parsers');

const fx = (nome) => fs.readFileSync(path.join(__dirname, 'fixtures', 'olt', nome), 'utf8');

describe('parsers da OLT (fixtures reais)', () => {
    test('display version', () => {
        const v = P.parseVersao(fx('version.txt'));
        assert.strictEqual(v.produto, 'MA5680T');
        assert.strictEqual(v.versao, 'MA5600V800R018C00');
        assert.strictEqual(v.patch, 'SPH102');
        assert.strictEqual(v.uptimeSegundos, ((579 * 24 + 5) * 60 + 2) * 60 + 17);
    });

    test('display board 0: so as placas presentes, GPON marcada', () => {
        const placas = P.parsePlacas(fx('board.txt'));
        const porSlot = Object.fromEntries(placas.map((p) => [p.slot, p]));
        assert.deepStrictEqual(Object.keys(porSlot).map(Number).sort((a, b) => a - b), [7, 9, 10, 19, 20]);
        assert.deepStrictEqual(porSlot[7], { slot: 7, placa: 'H806GPFD', estado: 'Normal', gpon: true });
        assert.strictEqual(porSlot[10].estado, 'Active_normal');
        assert.strictEqual(porSlot[10].gpon, false);
        // slot 20 veio com o residuo de paginacao na frente da linha
        assert.strictEqual(porSlot[20].placa, 'H802X2CS');
    });

    test('display ont info 0 7 0 all: estado + descricao, mesmo com residuo de pagina', () => {
        const onus = P.parseOnusDaPon(fx('ont-info-pon.txt'));
        assert.strictEqual(onus.length, 54); // ids 0..54 menos o 30, que nao existe
        const o0 = onus[0];
        assert.deepStrictEqual(
            { frame: o0.frame, slot: o0.slot, pon: o0.pon, id: o0.id, serial: o0.serial, estado: o0.estado, config: o0.config, match: o0.match },
            { frame: 0, slot: 7, pon: 0, id: 0, serial: '4442313900000003', estado: 'online', config: 'normal', match: 'match' });
        // ONU 19 e a 44 estavam coladas no residuo do "More"
        assert.ok(onus.find((o) => o.id === 19 && o.serial === '4954425300000018'));
        assert.ok(onus.find((o) => o.id === 44 && o.estado === 'offline'));
        assert.ok(!onus.find((o) => o.id === 30));
        const off = onus.find((o) => o.id === 3);
        assert.strictEqual(off.estado, 'offline');
        assert.strictEqual(off.config, 'initial');
        assert.strictEqual(onus.find((o) => o.id === 2).descricao, 'NNN - cliente');
        assert.strictEqual(onus.find((o) => o.id === 7).descricao, '414C434C00000001'); // descricao igual ao serial nao confunde as tabelas
        const online = onus.filter((o) => o.estado === 'online').length;
        const offline = onus.filter((o) => o.estado === 'offline').length;
        assert.strictEqual(online + offline, 54);
        assert.ok(offline > 10);
    });

    test('display ont info 0 7 0 <id>: ONU online', () => {
        const o = P.parseOnuDetalhe(fx('ont-info-online.txt'));
        assert.strictEqual(o.frame, 0); assert.strictEqual(o.slot, 7); assert.strictEqual(o.pon, 0); assert.strictEqual(o.id, 2);
        assert.strictEqual(o.estado, 'online');
        assert.strictEqual(o.serial, '4654544800000007');
        assert.strictEqual(o.serialLegivel, 'FTTH-00000007');
        assert.strictEqual(o.distanciaM, 477);
        assert.strictEqual(o.ultimaCausaQueda, 'dying-gasp');
        assert.strictEqual(o.ultimoOnline, '2026-11-23T21:43:01+08:00');
        assert.ok(!Number.isNaN(new Date(o.ultimoOffline).getTime()));
        assert.ok(/day\(s\)/.test(o.tempoOnline));
    });

    test('display ont info 0 7 0 <id>: ONU offline (horario quebrado pelo More)', () => {
        const o = P.parseOnuDetalhe(fx('ont-info-offline.txt'));
        assert.strictEqual(o.id, 3);
        assert.strictEqual(o.estado, 'offline');
        assert.strictEqual(o.config, 'initial');
        assert.strictEqual(o.distanciaM, null);          // "-"
        assert.strictEqual(o.tempoOnline, null);
        assert.strictEqual(o.ultimaCausaQueda, 'dying-gasp');
        assert.strictEqual(o.ultimoOffline, '2026-08-08T06:32:59+08:00');
        assert.strictEqual(o.ultimoDyingGasp, '2026-08-08T06:32:59+08:00'); // linha com 40 espacos de residuo na frente
    });

    test('display ont info: falha vira null', () => {
        assert.strictEqual(P.parseOnuDetalhe('  Failure: The ONT does not exist'), null);
        assert.ok(/Failure/.test(P.falhaDaOlt('  Failure: The ONT does not exist')));
    });

    test('optical-info all: rx/tx/olt-rx em dBm, so ONUs online', () => {
        const s = P.parseSinais(fx('optical-info-pon.txt'));
        assert.ok(s.length >= 30);
        assert.deepStrictEqual(s[0], { id: 0, rxDbm: -17.82, txDbm: 2.84, oltRxDbm: -21.37, temperaturaC: 32, tensaoV: 3.34, correnteMa: 14 });
        const o45 = s.find((x) => x.id === 45);
        assert.strictEqual(o45.txDbm, -0.1);             // tx negativo
        const o22 = s.find((x) => x.id === 22);
        assert.strictEqual(o22.rxDbm, -30.7);
        const o28 = s.find((x) => x.id === 28);          // linha depois do residuo de pagina
        assert.strictEqual(o28.rxDbm, -20.13);
        const ids = s.map((x) => x.id);
        assert.strictEqual(new Set(ids).size, ids.length);
        assert.ok(!ids.includes(3), 'ONU offline nao tem sinal');
    });

    test('optical-info de ONU offline: "Failure" e nenhuma linha', () => {
        const t = fx('optical-info-offline.txt');
        assert.deepStrictEqual(P.parseSinais(t), []);
        assert.ok(/not online/.test(P.falhaDaOlt(t)));
    });

    test('optical-info de UMA ONU vem em "Chave : valor" (nao em tabela)', () => {
        const s = P.parseSinais(fx('optical-info-onu.txt'));
        assert.deepStrictEqual(s, [{ id: null, rxDbm: -30.7, txDbm: 2.7, oltRxDbm: -31.55, temperaturaC: 48, tensaoV: 3.26, correnteMa: 16 }]);
    });

    test('register-info: historico do mais novo pro mais antigo', () => {
        const ev = P.parseRegistro(fx('register-info.txt'));
        assert.ok(ev.length >= 8);
        assert.deepStrictEqual(ev[0], {
            indice: 10, serial: '444C4E4B00000005',
            subiu: '2026-08-06T21:17:23+08:00', caiu: '2026-08-08T06:32:59+08:00', causa: 'ONT dying-gasp',
        });
        assert.ok(ev.every((e) => e.causa === 'ONT dying-gasp' && e.serial));
        assert.ok(ev.find((e) => e.indice === 8), 'bloco cortado pelo More tambem entra');
    });

    test('alarmes ativos: cabecalho com fuso quebrado, nome em 2 linhas, tipos', () => {
        const a = P.parseAlarmes(fx('alarmes.txt'));
        assert.ok(a.length >= 10);
        assert.deepStrictEqual(
            { id: a[0].id, nivel: a[0].nivel, alarmId: a[0].alarmId, tipo: a[0].tipo, quando: a[0].quando },
            { id: 1390967, nivel: 'WARNING', alarmId: '0x2e112002', tipo: 'lcdgi', quando: '2026-12-06T04:58:05+08:00' });
        assert.deepStrictEqual(
            { frame: a[0].parametros.frame, slot: a[0].parametros.slot, pon: a[0].parametros.pon, ontId: a[0].parametros.ontId },
            { frame: 0, slot: 7, pon: 3, ontId: 100 });
        const los = a.find((x) => x.tipo === 'los');
        assert.strictEqual(los.nivel, 'MAJOR');
        assert.strictEqual(los.nome, 'The feeder fiber is broken or OLT can not receive any expected optical signals(LOS)');
        assert.strictEqual(los.parametros.pon, 15);
        assert.strictEqual(los.parametros.afetadas, 1);
        assert.ok(a.find((x) => x.tipo === 'dying-gasp' && x.nivel === 'MINOR'));
        assert.ok(a.find((x) => x.tipo === 'losi-lobi'));
        assert.ok(a.find((x) => x.tipo === 'ranging' && x.parametros.ontId === null));
        assert.ok(a.find((x) => x.tipo === 'config-ont'));
        assert.ok(a.every((x) => x.quando && !Number.isNaN(new Date(x.quando).getTime())));
    });

    test('autofind vazio', () => {
        assert.deepStrictEqual(P.parseAutofind(fx('autofind-vazio.txt')), []);
    });

    test('texto vazio/nulo nao quebra nenhum parser', () => {
        for (const f of [P.parseVersao, P.parsePlacas, P.parseOnusDaPon, P.parseOnuDetalhe, P.parseSinais, P.parseRegistro, P.parseAlarmes, P.parseAutofind]) {
            assert.doesNotThrow(() => f(''));
            assert.doesNotThrow(() => f(null));
        }
    });
});
