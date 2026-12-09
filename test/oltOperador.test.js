// test/oltOperador.test.js — issue #28
// O operador contra uma OLT de mentira (sem rede, sem ssh2).
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { Operador, limpar } = require('../services/oltHuawei/operador');
const { abrirSessaoFalsa, MORE } = require('./helpers/oltFalsa');

const CFG = { host: 'x', port: 1, user: 'u', pass: 'p' };
const criar = (resp, opOltFalsa, opOperador = {}) => {
    const { abrir, estado } = abrirSessaoFalsa(resp, opOltFalsa);
    return { op: new Operador(CFG, { abrirSessao: abrir, timeoutComandoMs: 200, timeoutConexaoMs: 200, timeoutTotalMs: 1000, ...opOperador }), estado };
};

describe('operador da OLT', () => {
    test('conecta, sobe com enable e devolve a saida sem eco nem prompt', async () => {
        const { op, estado } = criar({ 'display version': '  VERSION : MA5600V800R018C00\r\n  PRODUCT : MA5680T' });
        const out = await op.executar('display version');
        assert.strictEqual(out, '  VERSION : MA5600V800R018C00\n  PRODUCT : MA5680T');
        assert.deepStrictEqual(estado.olts[0].enviados, ['enable\r', 'display version\r']);
        op.fechar();
    });

    test('--More--: responde espaco e junta todas as paginas, sem travar', async () => {
        const { op, estado } = criar({ 'display ont info 0 7 0 all': ['linha1\r\nlinha2', 'linha3\r\nlinha4', 'linha5'] });
        const out = await op.executar('display ont info 0 7 0 all');
        assert.deepStrictEqual(out.split('\n').map((l) => l.trim()).filter(Boolean), ['linha1', 'linha2', 'linha3', 'linha4', 'linha5']);
        assert.ok(!/More/.test(out));
        assert.deepStrictEqual(estado.olts[0].enviados.filter((x) => x === ' ').length, 2);
        op.fechar();
    });

    test('More partido entre dois pacotes de rede', async () => {
        const { abrir } = abrirSessaoFalsa({});
        const { EventEmitter } = require('node:events');
        const stream = new EventEmitter();
        const escritas = [];
        stream.write = (d) => {
            escritas.push(d);
            const cmd = String(d).replace(/\r$/, '');
            if (cmd === 'enable') setImmediate(() => stream.emit('data', 'enable\r\nMA5680T#'));
            else if (cmd === 'display board 0') {
                setImmediate(() => stream.emit('data', 'display board 0\r\n a1\r\n---- More ( Press '));
                setTimeout(() => stream.emit('data', "'Q' to break ) ----"), 5);
            } else if (d === ' ') setImmediate(() => stream.emit('data', '\u001b[37D     \u001b[37D a2\r\nMA5680T#'));
        };
        stream.end = () => {};
        const op = new Operador(CFG, { abrirSessao: async () => { setImmediate(() => stream.emit('data', 'MA5680T>')); return { stream, fechar() {} }; }, timeoutComandoMs: 300 });
        const out = await op.executar('display board 0');
        assert.deepStrictEqual(out.split('\n').map((l) => l.trim()).filter(Boolean), ['a1', 'a2']);
        assert.strictEqual(escritas.filter((x) => x === ' ').length, 1);
        op.fechar();
    });

    test('maxPaginas: manda "q", devolve o que juntou e marca truncado', async () => {
        const { op, estado } = criar({ 'display alarm active all': ['p1', 'p2', 'p3', 'p4', 'p5'] });
        const r = await op.executarDetalhado('display alarm active all', { maxPaginas: 2 });
        assert.strictEqual(r.truncado, true);
        assert.match(r.texto, /p1/); assert.match(r.texto, /p2/);
        assert.ok(!/p5/.test(r.texto));
        assert.ok(estado.olts[0].enviados.includes('q'));
        // a sessao segue utilizavel
        const r2 = await op.executarDetalhado('display alarm active all', { maxPaginas: 10 });
        assert.strictEqual(r2.truncado, false);
        op.fechar();
    });

    test('pedido de parametro "{ <cr>|...}:" e respondido com Enter (visto em display version)', async () => {
        const { op, estado } = criar({ 'display version': { pedirParametro: true, depois: '  VERSION : MA5600V800R018C00' } });
        const out = await op.executar('display version');
        assert.strictEqual(out, '  VERSION : MA5600V800R018C00');
        assert.ok(!/<cr>/.test(out));
        assert.deepStrictEqual(estado.olts[0].enviados, ['enable\r', 'display version\r', '\r']);
        op.fechar();
    });

    test('um comando por vez: pedidos simultaneos entram em fila', async () => {
        const { op, estado } = criar({
            'display version': 'v', 'display board 0': ['b1', 'b2'], 'display ont autofind all': 'a',
        });
        const [a, b, c] = await Promise.all([
            op.executar('display board 0'),
            op.executar('display version'),
            op.executar('display ont autofind all'),
        ]);
        assert.match(a, /b1/); assert.match(a, /b2/);
        assert.strictEqual(b, 'v'); assert.strictEqual(c, 'a');
        assert.strictEqual(estado.olts[0].maxAtivo, 1, 'nunca dois comandos ao mesmo tempo na OLT');
        assert.strictEqual(estado.conexoes, 1, 'reaproveita a sessao');
        const ordem = estado.olts[0].enviados.filter((x) => x.startsWith('display'));
        assert.deepStrictEqual(ordem, ['display board 0\r', 'display version\r', 'display ont autofind all\r']);
        op.fechar();
    });

    test('um erro na fila nao trava os pedidos seguintes', async () => {
        const { op } = criar({ 'display version': 'ok' }, { mudoPara: ['display board 0'] });
        const [erro, ok] = await Promise.allSettled([op.executar('display board 0'), op.executar('display version')]);
        assert.strictEqual(erro.status, 'rejected');
        assert.strictEqual(erro.reason.codigo, 'timeout');
        assert.strictEqual(ok.status, 'fulfilled');
        assert.strictEqual(ok.value, 'ok');
        op.fechar();
    });

    test('optical-info: entra na interface, le e SEMPRE sai (config -> interface -> display -> quit -> quit)', async () => {
        const { op, estado } = criar({ 'display ont optical-info 0 all': ['r1', 'r2'] });
        const out = await op.executarNaInterface(0, 7, 'display ont optical-info 0 all');
        assert.match(out, /r1/); assert.match(out, /r2/);
        const env = estado.olts[0].enviados.map((x) => x.trim()).filter(Boolean); // o espaco do More some no trim
        assert.deepStrictEqual(env, ['enable', 'config', 'interface gpon 0/7', 'display ont optical-info 0 all', 'quit', 'quit']);
        // depois: volta a aceitar display no modo privilegiado
        await op.executar('display version');
        op.fechar();
    });

    test('so envia comandos de modo fixos alem dos display (nada de escrita)', async () => {
        const { op, estado } = criar({ 'display ont optical-info 3 all': 'x', 'display version': 'v' });
        await op.executarNaInterface(0, 7, 'display ont optical-info 3 all');
        await op.executar('display version');
        const livres = estado.olts[0].enviados.map((x) => x.trim()).filter(Boolean)
            .filter((x) => !/^display /.test(x) && !['enable', 'config', 'quit', 'q'].includes(x) && !/^interface gpon \d\/\d+$/.test(x));
        assert.deepStrictEqual(livres, []);
        op.fechar();
    });

    test('timeout: derruba a sessao e reconecta no proximo comando', async () => {
        const { abrir, estado } = abrirSessaoFalsa({ 'display version': 'v' }, { mudoPara: ['display board 0'] });
        const op = new Operador(CFG, { abrirSessao: abrir, timeoutComandoMs: 50, timeoutTotalMs: 200, timeoutConexaoMs: 200 });
        await assert.rejects(op.executar('display board 0'), (e) => e.codigo === 'timeout');
        assert.strictEqual(await op.executar('display version'), 'v');
        assert.strictEqual(estado.conexoes, 2);
        op.fechar();
    });

    test('circuit breaker: apos N falhas seguidas para de tentar ate o circuito fechar', async () => {
        let t = 1000;
        const { abrir, estado } = abrirSessaoFalsa({}, { falharConexao: true });
        const op = new Operador(CFG, { abrirSessao: abrir, falhasParaAbrir: 3, circuitoMs: 5000, agora: () => t });
        for (let i = 0; i < 3; i++) await assert.rejects(op.executar('display version'), (e) => e.codigo === 'conexao');
        assert.strictEqual(estado.conexoes, 3);
        assert.strictEqual(op.estadoCircuito().aberto, true);
        await assert.rejects(op.executar('display version'), (e) => e.codigo === 'circuito_aberto');
        assert.strictEqual(estado.conexoes, 3, 'circuito aberto nao toca na OLT');
        t += 5001;
        await assert.rejects(op.executar('display version'), (e) => e.codigo === 'conexao');
        assert.strictEqual(estado.conexoes, 4, 'depois do tempo, tenta de novo');
        op.fechar();
    });

    test('sucesso zera a contagem de falhas', async () => {
        const { abrir } = abrirSessaoFalsa({ 'display version': 'v' }, { mudoPara: ['display board 0'] });
        const op = new Operador(CFG, { abrirSessao: abrir, falhasParaAbrir: 3, timeoutComandoMs: 30, timeoutTotalMs: 100 });
        await assert.rejects(op.executar('display board 0'));
        await assert.rejects(op.executar('display board 0'));
        await op.executar('display version');
        assert.strictEqual(op.estadoCircuito().falhas, 0);
        await assert.rejects(op.executar('display board 0'));
        assert.strictEqual(op.estadoCircuito().aberto, false);
        op.fechar();
    });

    test('saida maior que o limite aborta (e nao conta como falha da OLT)', async () => {
        const { op } = criar({ 'display version': 'x'.repeat(5000) }, {}, { maxBytes: 1000 });
        await assert.rejects(op.executar('display version'), (e) => e.codigo === 'saida_grande');
        assert.strictEqual(op.estadoCircuito().falhas, 0);
        op.fechar();
    });

    test('limpar remove ANSI/backspaces e normaliza quebras', () => {
        assert.strictEqual(limpar('a\u001b[37D  \u001b[37Db\r\nc\bd'), 'a  b\ncd');
        assert.ok(MORE.includes('More'));
    });
});
