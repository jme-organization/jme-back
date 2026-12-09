// test/whatsappResiliencia.test.js
//
// O incidente de dez/2026: o WhatsApp recusou o handshake com 405 por ~5 dias, o
// log so repetia "codigo 405" e o reset do painel nao resolvia. Aqui se prova:
//   - o 405 repetido e reconhecido como versao do protocolo recusada;
//   - o reset funciona SEM socket aberto, na ordem certa, e e idempotente.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { criarDiagnostico } = require('../services/whatsappEngine/diagnosticoConexao');
const { criarResetSessao } = require('../services/resetSessaoWhatsapp');

test('405 repetido sem QR vira "versao recusada" no limite, e pede rebusca a cada limite', () => {
    const d = criarDiagnostico({ limite: 3 });
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).recusaVersao, false);
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).recusaVersao, false);

    const terceira = d.registrarDesconexao('codigo 405', 405);
    assert.strictEqual(terceira.recusaVersao, true);
    assert.strictEqual(terceira.cruzou, true);
    assert.strictEqual(terceira.rebuscarVersao, true);

    const quarta = d.registrarDesconexao('codigo 405', 405);
    assert.strictEqual(quarta.recusaVersao, true);
    assert.strictEqual(quarta.cruzou, false, 'so cruza uma vez');
    assert.strictEqual(quarta.rebuscarVersao, false);
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).seguidas, 5);
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).rebuscarVersao, true, 'rebusca de novo no 6o');
});

test('QR emitido interrompe a serie; outro codigo tambem', () => {
    const d = criarDiagnostico({ limite: 2 });
    d.registrarDesconexao('codigo 405', 405);
    d.registrarHandshakeAceito();
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).recusaVersao, false);

    d.registrarDesconexao('conexao fechada', 428);
    assert.strictEqual(d.registrarDesconexao('codigo 405', 405).seguidas, 1);
});

test('so o 405 conta como versao recusada, mesmo repetido', () => {
    const d = criarDiagnostico({ limite: 2 });
    for (let i = 0; i < 5; i++) d.registrarDesconexao('conexao fechada', 428);
    assert.strictEqual(d.recusaVersao(), false);
});

test('campos do status: motivo e tempo fora; online zera; tolera nunca ter caido', () => {
    let t = 1_000_000;
    const d = criarDiagnostico({ agora: () => t });

    assert.deepStrictEqual(d.camposStatus({ online: false }).ultimoMotivoDesconexao, null);
    assert.strictEqual(d.camposStatus({ online: false }).foraHaMinutos, null);

    d.registrarDesconexao('codigo 405', 405);
    t += 90 * 60000;
    const off = d.camposStatus({ online: false });
    assert.strictEqual(off.ultimoMotivoDesconexao, 'codigo 405');
    assert.strictEqual(off.foraHaMinutos, 90);

    // O inicio persistido pelo alerta (sobrevive a restart) tem prioridade.
    assert.strictEqual(d.camposStatus({ online: false, desde: t - 5 * 60000 }).foraHaMinutos, 5);

    d.registrarConectado();
    const on = d.camposStatus({ online: true });
    assert.strictEqual(on.foraHaMinutos, null);
    assert.strictEqual(on.versaoProtocoloRecusada, false);
});

// ── reset ────────────────────────────────────────────────────────────────────

function montar({ client, apagarFalha = false } = {}) {
    const chamadas = [];
    const reset = criarResetSessao({
        getClient: () => client,
        apagarAuthState: async () => {
            chamadas.push('apagarAuthState');
            await new Promise(r => setTimeout(r, 20));
            if (apagarFalha) throw new Error('firestore fora');
        },
        limparCacheVersao: () => chamadas.push('limparCacheVersao'),
        aoLimparEstado: () => chamadas.push('aoLimparEstado'),
        reiniciar: () => chamadas.push('reiniciar'),
        log: { log() {}, warn() {} },
    });
    return { reset, chamadas };
}

function socketFalso(estado) {
    const evs = [];
    return {
        evs,
        getState: async () => estado,
        logout: async () => evs.push('logout'),
        removeAllListeners: () => evs.push('removeAllListeners'),
        destroy: async () => evs.push('destroy'),
    };
}

test('reset com o WhatsApp preso em 405 (sem conexao aberta): nao faz logout, mas apaga tudo e reinicia', async () => {
    const client = socketFalso('DISCONNECTED');
    const { reset, chamadas } = montar({ client });

    const r = await reset.resetar('teste');

    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(client.evs, ['removeAllListeners', 'destroy']);
    assert.deepStrictEqual(chamadas, ['apagarAuthState', 'limparCacheVersao', 'aoLimparEstado', 'reiniciar']);
});

test('reset sem client nenhum tambem funciona', async () => {
    const { reset, chamadas } = montar({ client: undefined });
    assert.strictEqual((await reset.resetar('teste')).ok, true);
    assert.ok(chamadas.includes('apagarAuthState') && chamadas.includes('reiniciar'));
});

test('reset conectado faz logout ANTES de destruir; logout que falha nao impede o reset', async () => {
    const client = socketFalso('CONNECTED');
    client.logout = async () => { throw new Error('socket morto'); };
    const { reset, chamadas } = montar({ client });

    await reset.resetar('teste');

    assert.deepStrictEqual(client.evs, ['removeAllListeners', 'destroy']);
    assert.ok(chamadas.includes('reiniciar'));
});

test('duas chamadas simultaneas executam o reset uma vez so', async () => {
    const client = socketFalso('DISCONNECTED');
    const { reset, chamadas } = montar({ client });

    const [a, b] = await Promise.all([reset.resetar('a'), reset.resetar('b')]);

    assert.strictEqual(chamadas.filter(c => c === 'apagarAuthState').length, 1);
    assert.strictEqual(chamadas.filter(c => c === 'reiniciar').length, 1);
    assert.strictEqual([a, b].filter(r => r.jaEmAndamento).length, 1);
    assert.strictEqual(reset.emAndamento(), false, 'trava solta no fim');
});

test('falha ao apagar a sessao propaga o erro, NAO reinicia e solta a trava', async () => {
    const { reset, chamadas } = montar({ client: socketFalso('DISCONNECTED'), apagarFalha: true });

    await assert.rejects(() => reset.resetar('teste'), /firestore fora/);
    assert.ok(!chamadas.includes('reiniciar'));
    assert.strictEqual(reset.emAndamento(), false);
});
