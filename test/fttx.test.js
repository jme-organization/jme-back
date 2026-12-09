// test/fttx.test.js
//
// Duas coisas do FTTH que so se provam com teste, porque errar nelas e silencioso:
//
// 1. O portao do SGP (`sgpGate`). Ele existe pra impedir que uma consulta FTTH de
//    13 segundos caia em cima da rodada de cobranca, que usa o MESMO token. Se a
//    serializacao vazar, nada quebra na hora — a cobranca so comeca a falhar de
//    vez em quando, no jeito mais dificil de investigar que existe.
//
// 2. O casamento ONU -> cliente. Medido em 07/09/2026: o SGP tem 5 logins
//    repetidos em pessoas diferentes e duas ONUs compartilham login com outra
//    ONU. Mostrar o nome errado numa tela de onde se desautoriza cliente e pior
//    que nao mostrar nome nenhum.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const sgpGate = require('../services/sgpGate');
const { anexarClientes } = require('../services/fttxClientes');

const espera = ms => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────────────
// sgpGate
// ─────────────────────────────────────────────────────

test('sgpGate: duas chamadas nao rodam ao mesmo tempo', async () => {
    let dentro = 0;
    let maxSimultaneo = 0;

    const tarefa = async () => {
        dentro++;
        maxSimultaneo = Math.max(maxSimultaneo, dentro);
        await espera(20);
        dentro--;
        return 'ok';
    };

    await Promise.all([
        sgpGate.entrar('t1', tarefa),
        sgpGate.entrar('t2', tarefa),
        sgpGate.entrar('t3', tarefa),
    ]);

    assert.strictEqual(maxSimultaneo, 1, 'o portao deixou duas chamadas entrarem juntas');
});

test('sgpGate: erro numa chamada nao trava o portao pra sempre', async () => {
    await assert.rejects(
        () => sgpGate.entrar('quebra', async () => { throw new Error('falhou de proposito'); }),
        /falhou de proposito/
    );

    // Se a corrente tivesse ficado rejeitada, esta nunca resolveria.
    const depois = await sgpGate.entrar('depois', async () => 'passou');
    assert.strictEqual(depois, 'passou');
});

test('sgpGate: chamar o portao de dentro do portao nao trava', async () => {
    // A armadilha que este teste guarda: uma fila serial ingenua faria o de
    // dentro esperar o de fora, que espera o de dentro. Trava calada, em
    // producao. A fila de jobs do FTTH vai encostar nisso quando confirmar uma
    // desautorizacao lendo a lista de novo.
    const resultado = await Promise.race([
        sgpGate.entrar('fora', async () => {
            const interno = await sgpGate.entrar('dentro', async () => 'chegou ao fim');
            return interno;
        }),
        espera(1000).then(() => 'TRAVOU'),
    ]);

    assert.strictEqual(resultado, 'chegou ao fim');
});

test('sgpGate: coalescer transforma tres cliques em uma viagem so', async () => {
    let viagens = 0;
    const buscar = async () => { viagens++; await espera(10); return { dado: viagens }; };

    const [a, b, c] = await Promise.all([
        sgpGate.coalescer('mesma-chave', buscar),
        sgpGate.coalescer('mesma-chave', buscar),
        sgpGate.coalescer('mesma-chave', buscar),
    ]);

    assert.strictEqual(viagens, 1, 'foi ao SGP mais de uma vez pro mesmo clique');
    assert.deepStrictEqual(a, b);
    assert.deepStrictEqual(b, c);

    // E depois de terminar, a chave libera pra proxima busca de verdade.
    await sgpGate.coalescer('mesma-chave', buscar);
    assert.strictEqual(viagens, 2);
});

// ─────────────────────────────────────────────────────
// Casamento ONU -> cliente
// ─────────────────────────────────────────────────────

// `anexarClientes` busca o indice do SGP, que aqui nao existe (sem SGP_APP a
// integracao devolve null). Isso ja e o cenario que interessa nos tres primeiros
// testes: o estado tem que sair certo mesmo sem indice nenhum.

test('ONU Bridge, sem login, nunca vira nome de cliente', async () => {
    const [onu] = await anexarClientes([
        { id: 1, phy_addr: 'AAAA', mode: 'Bridge', login: null },
    ]);
    assert.strictEqual(onu._cliente.estado, 'sem_login');
});

test('login repetido entre duas ONUs marca as duas como duplicado', async () => {
    // Caso real da base: 'josefadasilva' e 'martins' aparecem em duas ONUs.
    const onus = await anexarClientes([
        { id: 1, phy_addr: 'AAAA', mode: 'PPPoE', login: 'josefadasilva' },
        { id: 2, phy_addr: 'BBBB', mode: 'PPPoE', login: 'JosefaDaSilva' },   // mesmo login, outra caixa
        { id: 3, phy_addr: 'CCCC', mode: 'PPPoE', login: 'unico' },
    ]);

    assert.strictEqual(onus[0]._cliente.estado, 'duplicado');
    assert.strictEqual(onus[1]._cliente.estado, 'duplicado');
    assert.notStrictEqual(onus[2]._cliente.estado, 'duplicado');
});

test('nenhuma ONU some da lista, qualquer que seja o estado', async () => {
    const entrada = [
        { id: 1, phy_addr: 'A', mode: 'PPPoE', login: 'com-login' },
        { id: 2, phy_addr: 'B', mode: 'PPPoE', login: null },
        { id: 3, phy_addr: 'C', mode: 'Bridge', login: null },
    ];
    const saida = await anexarClientes(entrada);

    assert.strictEqual(saida.length, entrada.length);
    assert.ok(saida.every(o => o._cliente && typeof o._cliente.estado === 'string'),
        'toda ONU precisa sair com _cliente preenchido, pra tela nao ter que testar null');
});

test('lista vazia nao quebra', async () => {
    assert.deepStrictEqual(await anexarClientes([]), []);
    assert.deepStrictEqual(await anexarClientes(null), []);
});

test('indice que falha nao derruba o processo nem trava o aquecimento', async () => {
    // Uma rejeicao sem tratamento encerra o processo no Node 22, e quem chama
    // `aquecer()` no caminho normal nao poe `.catch`. Este teste guarda os dois:
    // o erro tem que morrer dentro do servico, e a proxima tentativa tem que
    // poder acontecer (sem `finally`, `montando` ficaria preso pra sempre).
    const sgp = require('../services/sgpService');
    const fttxClientes = require('../services/fttxClientes');

    const original = sgp.baixarBaseClientes;
    const ativoOriginal = sgp.sgpAtivo;
    sgp.sgpAtivo = () => true;
    sgp.baixarBaseClientes = async () => { throw new Error('SGP explodiu'); };

    try {
        await assert.doesNotReject(() => fttxClientes.indice({ esperar: true }));
        // e a segunda tentativa nao fica travada na promessa morta da primeira
        await assert.doesNotReject(() => fttxClientes.indice({ esperar: true }));
    } finally {
        sgp.baixarBaseClientes = original;
        sgp.sgpAtivo = ativoOriginal;
    }
});

// 07/12/2026: a lista do SGP traz senha do PPPoE, do Wi-Fi e da gerencia da ONU.
test('semSegredo: senha do PPPoE, Wi-Fi e gerencia saem; serial, sinal e data ficam', () => {
    const { semSegredo } = require('../services/fttxService');
    const onu = {
        id: 1, phy_addr: '4442313900000003', login: 'maria', password: 'pppoe',
        wifi_ssid: 'Casa', wifi_password: 'w1', wifi_password5: 'w5',
        onu_login: 'admin', onu_password: 'admin', onu_cmd: ['x'], onu_tl1_cmd: false,
        info_rx: '-17.90', date_created: '2025-04-24 12:38:54', onuid: 0, type: 'ONU-1',
    };
    const l = semSegredo(onu);
    for (const k of ['password', 'wifi_password', 'wifi_password5', 'onu_login', 'onu_password', 'onu_cmd', 'onu_tl1_cmd']) {
        assert.ok(!(k in l), `${k} nao pode sair`);
    }
    assert.deepStrictEqual(
        [l.id, l.phy_addr, l.login, l.wifi_ssid, l.info_rx, l.date_created, l.onuid, l.type],
        [1, '4442313900000003', 'maria', 'Casa', '-17.90', '2025-04-24 12:38:54', 0, 'ONU-1'],
    );
});
