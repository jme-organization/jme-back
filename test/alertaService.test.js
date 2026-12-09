// test/alertaService.test.js
//
// Dez/2026: o bot ficou ~5 dias fora. Os lembretes chegaram ao canal (HTTP 200) a
// cada 6h, mas em prioridade padrao e sem escalada, e ninguem viu. Aqui se prova
// que o alerta sai SEM depender do WhatsApp, repete enquanto durar a queda, escala,
// e tenta de novo quando nenhum canal entrega.
'use strict';

process.env.ALERTA_WEBHOOK_URL = 'https://ntfy.sh/topico-de-teste, https://discord.com/api/webhooks/1/x';
process.env.ALERTA_MINUTOS = '15';
process.env.ALERTA_LEMBRETE_HORAS = '6';
process.env.ALERTA_ESCALA_APOS_HORAS = '24';
process.env.ALERTA_ESCALA_LEMBRETE_HORAS = '1';

const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert');
const alerta = require('../services/alertaService');

const MIN = 60000;
const H = 60 * MIN;
let agora;
let enviados;
let respostaOk;

function dbFalso() {
    return {
        collection: () => ({
            doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }),
            add: async () => {},
        }),
    };
}

beforeEach(async () => {
    agora = 1_800_000_000_000;
    mock.method(Date, 'now', () => agora);
    mock.method(console, 'warn', () => {});
    mock.method(console, 'log', () => {});
    enviados = [];
    respostaOk = true;
    mock.method(globalThis, 'fetch', async (url, opts) => {
        enviados.push({ url, headers: opts.headers, body: opts.body });
        return { ok: respostaOk, status: respostaOk ? 200 : 500 };
    });
    alerta._resetarParaTeste();
    await alerta.iniciar(dbFalso());
});

afterEach(() => mock.restoreAll());

const passar = (ms) => { agora += ms; };
const ntfy = () => enviados.filter(e => e.url.includes('ntfy.sh'));

test('nao alerta antes do limiar, alerta depois, por todos os canais, sem usar WhatsApp', async () => {
    await alerta.reportarEstado(false, 'disconnected: codigo 405', 'disconnected');
    passar(10 * MIN);
    await alerta.reportarEstado(false, 'x', 'watchdog');
    assert.strictEqual(enviados.length, 0);

    passar(6 * MIN);
    await alerta.reportarEstado(false, 'disconnected: codigo 405', 'watchdog');

    assert.strictEqual(enviados.length, 2, 'ntfy + discord');
    assert.strictEqual(ntfy()[0].headers.Priority, 'high');
    assert.match(ntfy()[0].body, /405/);
});

test('repete enquanto estiver fora (6h) e nao antes disso', async () => {
    await alerta.reportarEstado(false, 'm', 'disconnected');
    passar(20 * MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog'); // 1o alerta
    assert.strictEqual(ntfy().length, 1);

    passar(5 * H);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 1, 'ainda dentro das 6h');

    passar(1 * H + MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 2, 'lembrete as 6h');
});

test('depois de 24h fora escala: prioridade urgente e lembrete de hora em hora', async () => {
    await alerta.reportarEstado(false, 'm', 'disconnected');
    passar(25 * H);
    await alerta.reportarEstado(false, 'm', 'watchdog'); // primeiro envio, ja escalado
    assert.strictEqual(ntfy().length, 1);

    passar(1 * H + MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 2, 'a cada hora');
    assert.strictEqual(ntfy()[1].headers.Priority, 'urgent');
});

test('se nenhum canal entrega, tenta de novo em 30min, nao em 6h', async () => {
    respostaOk = false;
    await alerta.reportarEstado(false, 'm', 'disconnected');
    passar(20 * MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 1);

    passar(10 * MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 1, 'cedo demais para retentar');

    respostaOk = true;
    passar(21 * MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    assert.strictEqual(ntfy().length, 2, 'retentou em ~30min');
});

test('voltou: avisa o retorno e zera o estado', async () => {
    await alerta.reportarEstado(false, 'm', 'disconnected');
    passar(30 * MIN);
    await alerta.reportarEstado(false, 'm', 'watchdog');
    const antes = enviados.length;

    await alerta.reportarEstado(true, '', 'ready');
    assert.ok(enviados.length > antes);
    assert.match(enviados.at(-1).body, /voltou/);
    assert.strictEqual(alerta.estado().alertado, false);
});

test('sem webhook configurado nao quebra e nao envia', async () => {
    const anterior = process.env.ALERTA_WEBHOOK_URL;
    process.env.ALERTA_WEBHOOK_URL = '';
    try {
        await alerta.reportarEstado(false, 'm', 'disconnected');
        passar(20 * MIN);
        await alerta.reportarEstado(false, 'm', 'watchdog');
        assert.strictEqual(enviados.length, 0);
        assert.strictEqual(alerta.estado().webhookConfigurado, false);
    } finally {
        process.env.ALERTA_WEBHOOK_URL = anterior;
    }
});
