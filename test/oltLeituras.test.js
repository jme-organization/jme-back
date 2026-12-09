// test/oltLeituras.test.js — issue #28
// Operador real + OLT falsa respondendo com as saidas CRUAS capturadas na MA5680T:
// prova o caminho inteiro (allowlist -> sessao -> More -> parser -> diagnostico).
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Operador } = require('../services/oltHuawei/operador');
const { criarLeituras } = require('../services/oltHuawei/leituras');
const { abrirSessaoFalsa } = require('./helpers/oltFalsa');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'olt', n), 'utf8').replace(/\n/g, '\r\n');
// quebra a saida em paginas de 40 linhas, como o More da OLT
const paginas = (txt, n = 40) => {
    const l = txt.split('\r\n'); const out = [];
    for (let i = 0; i < l.length; i += n) out.push(l.slice(i, i + n).join('\r\n'));
    return out;
};

const RESPOSTAS = {
    'display version': fx('version.txt'),
    'display board 0': paginas(fx('board.txt'), 12),
    'display ont info 0 7 0 all': paginas(fx('ont-info-pon.txt')),
    'display ont info 0 7 0 2': paginas(fx('ont-info-online.txt'), 30),
    'display ont info 0 7 0 3': paginas(fx('ont-info-offline.txt'), 30),
    'display ont info 0 7 0 99': '  Failure: The ONT does not exist',
    'display ont info by-sn 444C4E4B00000005': paginas(fx('ont-info-offline.txt'), 30),
    'display ont optical-info 0 all': paginas(fx('optical-info-pon.txt'), 20),
    'display ont optical-info 0 2': paginas(fx('optical-info-onu.txt'), 15),
    'display ont info 0 7 0 22': paginas(fx('ont-info-online.txt'), 30),
    'display ont optical-info 0 22': paginas(fx('optical-info-onu.txt'), 15),
    'display ont register-info 0 3': paginas(fx('register-info.txt'), 25),
    'display alarm active all': paginas(fx('alarmes.txt'), 20),
};

function montar() {
    const { abrir, estado } = abrirSessaoFalsa(RESPOSTAS);
    const op = new Operador({}, { abrirSessao: abrir, timeoutComandoMs: 500, timeoutTotalMs: 3000, timeoutConexaoMs: 500 });
    return { op, leituras: criarLeituras(op), estado };
}

describe('leituras da OLT (operador real + OLT falsa com saida real)', () => {
    test('estadoGeral: versao + placas', async () => {
        const { op, leituras } = montar();
        const e = await leituras.estadoGeral();
        assert.strictEqual(e.produto, 'MA5680T');
        assert.ok(e.placas.some((p) => p.slot === 7 && p.gpon));
        op.fechar();
    });

    test('listarOnusDaPon: 54 ONUs, em 1 comando', async () => {
        const { op, leituras, estado } = montar();
        const onus = await leituras.listarOnusDaPon(0, 7, 0);
        assert.strictEqual(onus.length, 54);
        const comandos = estado.olts[0].enviados.filter((x) => x.startsWith('display'));
        assert.deepStrictEqual(comandos, ['display ont info 0 7 0 all\r']);
        op.fechar();
    });

    test('estadoESinalDaPon: 2 comandos para a PON inteira (nunca 1 por ONU)', async () => {
        const { op, leituras, estado } = montar();
        const onus = await leituras.estadoESinalDaPon(0, 7, 0);
        assert.strictEqual(onus.length, 54);
        const com = onus.filter((o) => o.sinal);
        assert.ok(com.length >= 30 && com.every((o) => o.estado === 'online'));
        assert.ok(onus.filter((o) => o.estado === 'offline').every((o) => o.sinal === null));
        assert.strictEqual(onus.find((o) => o.id === 0).sinal.rxDbm, -17.82);
        const display = estado.olts[0].enviados.map((x) => x.trim()).filter((x) => x.startsWith('display'));
        assert.deepStrictEqual(display, ['display ont info 0 7 0 all', 'display ont optical-info 0 all']);
        op.fechar();
    });

    test('sinalDaOnu online: detalhe + sinal + diagnostico', async () => {
        const { op, leituras } = montar();
        const r = await leituras.sinalDaOnu(0, 7, 0, 2);
        assert.strictEqual(r.onu.estado, 'online');
        assert.strictEqual(r.sinal.id, 2);
        assert.strictEqual(r.sinal.rxDbm, -30.7);       // fixture da ONU 22 respondendo pela 2
        assert.strictEqual(r.sinal.oltRxDbm, -31.55);
        assert.strictEqual(r.diagnostico.causa, 'sinal_critico');
        op.fechar();
    });

    test('sinalDaOnu offline por dying-gasp: nao pede sinal e diagnostica energia', async () => {
        const { op, leituras, estado } = montar();
        const r = await leituras.sinalDaOnu(0, 7, 0, 3);
        assert.strictEqual(r.sinal, null);
        assert.strictEqual(r.diagnostico.causa, 'energia_cliente');
        assert.ok(!estado.olts[0].enviados.some((x) => x.includes('optical-info')));
        op.fechar();
    });

    test('sinalDaOnuPorSerial', async () => {
        const { op, leituras } = montar();
        const r = await leituras.sinalDaOnuPorSerial('444c4e4b00000005');
        assert.strictEqual(r.onu.id, 3);
        await assert.rejects(leituras.sinalDaOnuPorSerial('xx'), (e) => e.codigo === 'parametro_invalido');
        op.fechar();
    });

    test('ONU inexistente -> onu_nao_encontrada', async () => {
        const { op, leituras } = montar();
        await assert.rejects(leituras.sinalDaOnu(0, 7, 0, 99), (e) => e.codigo === 'onu_nao_encontrada' && /Failure/.test(e.message));
        op.fechar();
    });

    test('parametros fora da faixa nem chegam na OLT', async () => {
        const { op, leituras, estado } = montar();
        for (const args of [[0, 7, 0, -1], [0, 7, 0, 'a'], [99, 7, 0, 1], [0, 7, 1000, 1], [0, 7, 0, '1; reset']]) {
            await assert.rejects(leituras.sinalDaOnu(...args), (e) => e.codigo === 'parametro_invalido', JSON.stringify(args));
        }
        assert.strictEqual(estado.conexoes, 0);
        op.fechar();
    });

    test('registroDaOnu', async () => {
        const { op, leituras } = montar();
        const ev = await leituras.registroDaOnu(0, 7, 0, 3);
        assert.ok(ev.length >= 8);
        assert.strictEqual(ev[0].causa, 'ONT dying-gasp');
        op.fechar();
    });

    test('alarmesAtivos: parseia e respeita o limite de paginas', async () => {
        const { op, leituras } = montar();
        const r = await leituras.alarmesAtivos({ maxPaginas: 100 });
        assert.strictEqual(r.truncado, false);
        assert.ok(r.alarmes.length >= 12);
        const curto = await leituras.alarmesAtivos({ maxPaginas: 2 });
        assert.strictEqual(curto.truncado, true);
        assert.ok(curto.alarmes.length >= 1 && curto.alarmes.length < r.alarmes.length);
        op.fechar();
    });
});
