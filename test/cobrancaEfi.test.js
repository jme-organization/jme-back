// test/cobrancaEfi.test.js — issue #49: cobranca de cliente Efi usa a parcela do carne.
'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { instalarFirebaseFalso } = require('./helpers/ambienteSeguro');
const { criarFirestoreTx } = require('./helpers/firestoreTx');

instalarFirebaseFalso(null);
const { dispararCobrancaReal } = require('../services/cobrancaService');
const { getCicloCobranca } = require('../services/statusService');

const cicloAtual = getCicloCobranca(10, 'atraso').docId;   // 'MM-AAAA'
const hoje = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const dias = (n) => new Date(Date.parse(hoje + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const parcela = (n, extra) => ({ parcela: n, charge_id: 100 + n, status: 'waiting', valor_centavos: 8000, vencimento: dias(-1), ciclo_id: '01-2020', link: `https://efi.test/p${n}`, pix: { copia_e_cola: `PIX${n}` }, ...extra });
const cliente = (extra) => ({ id: 'c1', nome: 'ANA SOUZA', status: 'pendente', telefone: '81999990000', dia_vencimento: 10, plano: { valor: 79.9 }, ...extra });

let origTimeout, origLog;
beforeEach(() => {
    origLog = console.log; console.log = () => {};
    origTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...a) => origTimeout(fn, ms >= 1000 ? 0 : ms, ...a);
});
afterEach(() => { global.setTimeout = origTimeout; console.log = origLog; });

async function disparar(db, cli) {
    const enviadas = [];
    const client = {
        getNumberId: async (n) => ({ _serialized: `${n}@c.us` }),
        sendMessage: async (id, t) => { enviadas.push(t); },
    };
    await dispararCobrancaReal(client, db, '10', 'atraso', [cli], [], false);
    return enviadas;
}

describe('cobranca com carne Efi', () => {
    test('usa a parcela do ciclo cobrado (ciclo_id), nao a mais antiga', async () => {
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [
                parcela(1), parcela(2, { ciclo_id: cicloAtual, vencimento: dias(3), link: 'https://efi.test/certa' }),
            ] },
        });
        const env = await disparar(db, cliente({ carne_origem: 'efi' }));
        assert.ok(env[0].includes('https://efi.test/certa'));
        assert.ok(!env[0].includes('https://efi.test/p1'));
    });

    test('sem ciclo igual: pega a aberta mais antiga ate hoje+5d', async () => {
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [
                parcela(1, { status: 'paid' }), parcela(2, { vencimento: dias(-2) }), parcela(3, { vencimento: dias(40) }),
            ] },
        });
        const env = await disparar(db, cliente({ carne_origem: 'efi' }));
        assert.ok(env[0].includes('https://efi.test/p2'));
    });

    test('#53 fallback nunca pega parcela de ciclo POSTERIOR ao cobrado: segue sem boleto', async () => {
        const [mm, aa] = cicloAtual.split('-').map(Number);
        const prox = mm === 12 ? `01-${aa + 1}` : `${String(mm + 1).padStart(2, '0')}-${aa}`;
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [
                parcela(1, { ciclo_id: prox, vencimento: dias(2), link: 'https://efi.test/futura' }),
            ] },
        });
        const env = await disparar(db, cliente({ carne_origem: 'efi' }));
        assert.strictEqual(env.length, 1);
        assert.ok(!env[0].includes('https://efi.test/futura'));
        assert.strictEqual(db.caminhos('log_cobrancas/').map((k) => db.ler(k))[0].boleto_efi, false);
    });

    test('#53 fallback compara por data (MM-AAAA), nao por texto: 12-2025 e anterior a 01-2026', async () => {
        const { tituloEfiParaCobranca } = require('../services/efi/boasVindasEfi');
        const agora = Date.UTC(2026, 0, 8, 15);   // 08/01/2026
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [
                { parcela: 1, charge_id: 1, status: 'waiting', valor_centavos: 8000, vencimento: '2025-12-10', ciclo_id: '12-2025', link: 'https://efi.test/dez' },
            ] },
        });
        const t = await tituloEfiParaCobranca(db, 'c1', '01-2026', agora);
        assert.strictEqual(t.maisAntigo.link, 'https://efi.test/dez');
        const t2 = await tituloEfiParaCobranca(db, 'c1', '11-2025', agora);
        assert.strictEqual(t2, null);
    });

    test('sem parcela aberta: cobranca sem boleto e log marca boleto_efi false', async () => {
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [parcela(1, { status: 'paid' })] },
        });
        const env = await disparar(db, cliente({ carne_origem: 'efi' }));
        assert.strictEqual(env.length, 1);
        assert.ok(!env[0].includes('SEU BOLETO'));
        const log = db.caminhos('log_cobrancas/').map((k) => db.ler(k))[0];
        assert.strictEqual(log.boleto_efi, false);
        assert.strictEqual(log.com_titulo_sgp, false);
    });

    test('cliente sem carne_origem efi segue o caminho do SGP, sem campos novos', async () => {
        const db = criarFirestoreTx({
            'efi_carnes/k1': { cliente_id: 'c1', status: 'ativo', parcelas: [parcela(1)] },
            'clientes/c1/sgp/titulo_aberto': {
                lido_em: new Date().toISOString(), quantidade: 1, vencidos: 1, total: 79.9,
                maisAntigo: { id: 9, valor: 79.9, vencimento: dias(-1), link: 'https://sgp.test/boleto' },
            },
        });
        const env = await disparar(db, cliente());
        assert.ok(env[0].includes('https://sgp.test/boleto'));
        assert.ok(!env[0].includes('efi.test'));
        const log = db.caminhos('log_cobrancas/').map((k) => db.ler(k))[0];
        assert.ok(!('boleto_efi' in log));
    });
});

// PR #100: o envio rele o cliente antes de cada mensagem. A lista aprovada pode
// ter sido montada antes de um cancelamento/bloqueio.
describe('disparo rele o cliente antes de enviar', () => {
    for (const st of ['cancelado', 'bloqueado']) {
        test(`lista diz pendente, banco diz ${st}: nao envia`, async () => {
            const db = criarFirestoreTx({ 'clientes/c1': { nome: 'ANA SOUZA', status: st, dia_vencimento: 10 } });
            const env = await disparar(db, cliente());
            assert.strictEqual(env.length, 0);
            assert.strictEqual(db.caminhos('log_cobrancas/').length, 0);
        });
    }

    test('banco diz pendente: envia normalmente', async () => {
        const db = criarFirestoreTx({ 'clientes/c1': { nome: 'ANA SOUZA', status: 'pendente', dia_vencimento: 10 } });
        const env = await disparar(db, cliente());
        assert.strictEqual(env.length, 1);
    });
});
