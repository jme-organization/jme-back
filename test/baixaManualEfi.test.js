// test/baixaManualEfi.test.js — issue #47
// Baixa manual (pagar, promessa paga, retroativa) pela funcao comum e liquidacao
// da parcela na Efi. Firestore com transacao de verdade e Efi falsa: nada de rede.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

const { instalarFirebaseFalso, criarDbFalso } = require('./helpers/ambienteSeguro');
instalarFirebaseFalso(criarDbFalso());   // routes/cobranca puxa config/firebase (sem credencial no CI)

// O SGP roda FORA do request (setImmediate): troca por um no-op antes de carregar a rota.
const sgpSync = require('../services/sgpSyncService');
const sgpChamadas = [];
sgpSync.liquidarNoSgp = async (...a) => { sgpChamadas.push(a); return { ok: true, tituloId: 't1' }; };

const { criarFirestoreTx } = require('./helpers/firestoreTx');
const { ErroEfi } = require('../services/efi');
const { getCicloAtual } = require('../services/statusService');
const conciliacao = require('../services/efi/conciliacao');

const CICLO = getCicloAtual(10).docId;             // 'MM-AAAA' do ciclo atual do dia 10
const REF = CICLO.replace('-', '/');
const [MM, AAAA] = CICLO.split('-');
const OUTRO = `${MM === '01' ? '12' : String(Number(MM) - 1).padStart(2, '0')}-${MM === '01' ? Number(AAAA) - 1 : AAAA}`;

// efiCli: c1 e c2 com carne Efi (carne_origem 'efi') -> baixa pela funcao comum.
// Sem ele, cliente normal -> codigo de producao (origin/main) intacto (#55).
function montar({ efiErro = null, efiCli = false } = {}) {
    const origem = efiCli ? { carne_origem: 'efi' } : {};
    const db = criarFirestoreTx({
        'clientes/c1': { nome: 'Maria', plano: 'Fibra R$ 60', dia_vencimento: 10, status: 'pendente', forma_pagamento: 'boleto', ...origem },
        'clientes/c2': { nome: 'Outro', plano: 'Cabo', dia_vencimento: 10, status: 'pendente', ...origem },
        'efi_carnes/k1': {
            cliente_id: 'c1', carnet_id: 77, status: 'ativo',
            parcelas: [
                { parcela: 1, charge_id: 501, status: 'waiting', valor_centavos: 6000, vencimento: '2026-12-10', ciclo_id: CICLO, competencia: `${AAAA}-${MM}` },
                { parcela: 2, charge_id: 502, status: 'waiting', valor_centavos: 6000, vencimento: '2027-01-10', ciclo_id: '01-2099', competencia: '2099-01' },
            ],
        },
        'efi_carnes/k2': { cliente_id: 'c2', carnet_id: 88, parcelas: [{ parcela: 1, charge_id: 601, status: 'waiting', valor_centavos: 5000, ciclo_id: CICLO }] },
    });
    const efi = {
        liquidadas: [],
        habilitada: () => true,
        configCompleta: () => true,
        async liquidarParcela(carnet, parcela) {
            if (efiErro) throw efiErro;
            efi.liquidadas.push([carnet, parcela]);
            return { ok: true };
        },
        consultarCarne: async (carnet) => ({
            parcelas: carnet === 77
                ? [{ parcela: 1, chargeId: 501, status: 'settled', valorCentavos: 6000, pagoEm: '2026-12-05 10:00:00' }]
                : [{ parcela: 1, chargeId: 601, status: 'waiting', valorCentavos: 5000 }],
        }),
    };
    const app = express();
    app.use(express.json());
    const ctx = { db, efi, banco: {}, sseService: null, botAtivo: true };
    require('../routes/clientes')(app, ctx);
    require('../routes/cobranca')(app, ctx);
    require('../routes/admin')(app, ctx);
    require('../routes/efi-baixa')(app, ctx);
    return { app, db, efi };
}

const pagar = (app, corpo, ref = REF, id = 'c1') =>
    request(app).post(`/api/clientes/${id}/historico/${encodeURIComponent(ref)}/pagar`).send(corpo);
const PARCELA = { carne_id: 'k1', parcela: 1 };
const alertas = (db, tipo) => db.caminhos('alertas_efi/').map((c) => db.ler(c)).filter((a) => a.tipo === tipo);

describe('baixa manual pela funcao comum (#47)', () => {
    let t;
    beforeEach(() => { t = montar(); sgpChamadas.length = 0; });

    test('pagar (cliente Efi): escreve origem manual, status, caixa e nao chama a Efi sem efi_parcela', async () => {
        t = montar({ efiCli: true });
        const r = await pagar(t.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.ok, true);
        assert.strictEqual(r.body.resultado, 'aplicado');
        assert.strictEqual(r.body.status_cliente, 'pago');
        assert.strictEqual(r.body.efi, undefined);
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.status, 'pago');
        assert.strictEqual(h.origem, 'manual');
        assert.strictEqual(h.forma_pagamento, 'PIX');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        const caixa = t.db.caminhos('pagamentos_hoje/').map((c) => t.db.ler(c));
        assert.strictEqual(caixa.length, 1);
        assert.strictEqual(caixa[0].valor_plano, 60);
        assert.strictEqual(caixa[0].forma_baixa, 'PIX');
        assert.deepStrictEqual(t.efi.liquidadas, []);
        assert.strictEqual(t.db.ler('efi_carnes/k1').parcelas[0].aplicada_em, undefined);
    });

    test('pagar: ciclo diferente do atual entra so no historico (status do cliente intacto)', async () => {
        const r = await pagar(t.app, { forma_pagamento: 'PIX' }, OUTRO.replace('-', '/'));
        assert.strictEqual(r.status, 200);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${OUTRO}`).status, 'pago');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
    });

    test('pagar (cliente Efi): repetir o clique e idempotente; ciclo pago pelo SGP nao vira alerta de dobro', async () => {
        t = montar({ efiCli: true });
        await pagar(t.app, { forma_pagamento: 'PIX' });
        const r2 = await pagar(t.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(r2.body.resultado, 'ja_aplicado');
        assert.strictEqual(t.db.caminhos('pagamentos_hoje/').length, 1);

        const o = montar({ efiCli: true });
        await o.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'sgp', pagamento_ref: 'x' });
        const r3 = await pagar(o.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(r3.body.resultado, 'dobro');
        assert.strictEqual(alertas(o.db, 'pago_em_dobro').length, 0);   // #53: SGP nao e dobro
    });

    test('#53 pagar de novo ciclo atual ja pago (cliente Efi): sem alerta, status volta a pago', async () => {
        t = montar({ efiCli: true });
        await pagar(t.app, { forma_pagamento: 'PIX' });
        await t.db.collection('clientes').doc('c1').set({ status: 'pendente' }, { merge: true });
        const r = await pagar(t.app, { forma_pagamento: 'Dinheiro' });
        assert.strictEqual(r.body.resultado, 'ja_aplicado');
        assert.strictEqual(r.body.status_cliente, 'pago');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        assert.strictEqual(alertas(t.db, 'pago_em_dobro').length, 0);
    });

    test('#53 pagar ciclo atual pago pelo SGP (ou legado), cliente Efi: sem alerta (registro nao Efi), status pago, registro intacto', async () => {
        for (const reg of [{ status: 'pago', origem: 'sgp', pagamento_ref: 'x', forma_pagamento: 'Boleto' }, { status: 'pago', forma_pagamento: 'Boleto' }]) {
            const o = montar({ efiCli: true });
            await o.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO).set(reg);
            const r = await pagar(o.app, { forma_pagamento: 'PIX' });
            assert.strictEqual(r.body.resultado, 'dobro');
            assert.strictEqual(alertas(o.db, 'pago_em_dobro').length, 0, JSON.stringify(reg));
            assert.strictEqual(o.db.ler('clientes/c1').status, 'pago');
            assert.strictEqual(o.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).forma_pagamento, 'Boleto');
        }
    });

    test('#53 pagar ciclo atual pago pela Efi (cliente Efi): alerta de dobro, registro Efi intacto, status pago', async () => {
        t = montar({ efiCli: true });
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'efi', pagamento_ref: '501', forma_pagamento: 'efi' });
        const r = await pagar(t.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(r.body.resultado, 'dobro');
        assert.strictEqual(alertas(t.db, 'pago_em_dobro').length, 1);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).origem, 'efi');
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).forma_pagamento, 'efi');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
    });

    test('#53 pagar ciclo antigo ja pago: status do cliente nao muda', async () => {
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(OUTRO).set({ status: 'pago', origem: 'sgp' });
        await pagar(t.app, { forma_pagamento: 'PIX' }, OUTRO.replace('-', '/'));
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
    });

    test('pagar (cliente Efi): referencia invalida e 400', async () => {
        t = montar({ efiCli: true });
        const r = await pagar(t.app, {}, 'abc');
        assert.strictEqual(r.status, 400);
    });

    test('promessa paga (cliente normal): codigo de producao, ciclo atual pago, fecha a promessa e NAO entra no caixa', async () => {
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente', nome: 'Maria' });
        const r = await request(t.app).post('/api/promessas/p1/pago').send({});
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { ok: true });
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.origem, undefined);
        assert.strictEqual(h.referencia, REF);
        assert.strictEqual(h.status, 'pago');
        assert.strictEqual(h.data_vencimento, 10);
        assert.strictEqual(h.forma_pagamento, 'Promessa');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        assert.strictEqual(t.db.ler('promessas/p1').status, 'pago');
        assert.strictEqual(t.db.caminhos('pagamentos_hoje/').length, 0);
        assert.deepStrictEqual(t.efi.liquidadas, []);
    });

    test('#53 pagar mes antigo de cliente em promessa: promessa pendente NAO e fechada', async () => {
        await t.db.collection('clientes').doc('c1').set({ status: 'promessa' }, { merge: true });
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente', nome: 'Maria' });
        const r = await pagar(t.app, { forma_pagamento: 'PIX' }, OUTRO.replace('-', '/'));
        assert.strictEqual(r.status, 200);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${OUTRO}`).status, 'pago');
        assert.strictEqual(t.db.ler('promessas/p1').status, 'pendente');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'promessa');
    });

    test('#53 pagar o ciclo atual tambem nao mexe em promessa (a rota nunca mexeu)', async () => {
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente', nome: 'Maria' });
        await pagar(t.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(t.db.ler('promessas/p1').status, 'pendente');
    });

    test('#53 promessa paga com ciclo ja pago (cliente normal): sai de promessa, sem alerta, forma vira Promessa (como origin/main)', async () => {
        await t.db.collection('clientes').doc('c1').set({ status: 'promessa' }, { merge: true });
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'manual', pagamento_ref: 'manual:x', forma_pagamento: 'PIX' });
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente', nome: 'Maria' });
        const r = await request(t.app).post('/api/promessas/p1/pago').send({});
        assert.strictEqual(r.status, 200);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        assert.strictEqual(t.db.ler('promessas/p1').status, 'pago');
        assert.strictEqual(alertas(t.db, 'pago_em_dobro').length, 0);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).forma_pagamento, 'Promessa');
        assert.strictEqual(t.db.caminhos('pagamentos_hoje/').length, 0);
    });

    test('#53 promessa paga com ciclo isento ou registro sem origem (legado/SGP): sai de promessa, sem alerta', async () => {
        for (const reg of [{ status: 'isento' }, { status: 'pago', origem: 'sgp', pagamento_ref: 't9' }, { status: 'pago' }]) {
            const o = montar();
            await o.db.collection('clientes').doc('c1').set({ status: 'promessa' }, { merge: true });
            await o.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO).set(reg);
            await o.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
            await request(o.app).post('/api/promessas/p1/pago').send({});
            assert.strictEqual(o.db.ler('clientes/c1').status, 'pago', JSON.stringify(reg));
            assert.strictEqual(alertas(o.db, 'pago_em_dobro').length, 0, JSON.stringify(reg));
        }
    });

    test('#53 promessa paga sobre ciclo ja pago pela Efi (cliente Efi): alerta de dobro continua (dinheiro de verdade em dobro)', async () => {
        t = montar({ efiCli: true });
        await t.db.collection('clientes').doc('c1').set({ status: 'promessa' }, { merge: true });
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'efi', pagamento_ref: '501' });
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
        const r = await request(t.app).post('/api/promessas/p1/pago').send({});
        assert.strictEqual(r.body.resultado, 'dobro');
        assert.strictEqual(r.body.status_cliente, 'pago');
        assert.strictEqual(alertas(t.db, 'pago_em_dobro').length, 1);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
    });

    test('#53 promessa paga nao fecha OUTRAS promessas pendentes do cliente', async () => {
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
        await t.db.collection('promessas').doc('p2').set({ cliente_id: 'c1', status: 'pendente' });
        await request(t.app).post('/api/promessas/p1/pago').send({});
        assert.strictEqual(t.db.ler('promessas/p1').status, 'pago');
        assert.strictEqual(t.db.ler('promessas/p2').status, 'pendente');
    });

    test('promessa paga: 404 e promessa sem cliente resolvido segue ok', async () => {
        assert.strictEqual((await request(t.app).post('/api/promessas/nada/pago').send({})).status, 404);
    });

    test('retroativa (cliente Efi): pela funcao comum, sem caixa, sem status, e pula quem ja tem registro', async () => {
        t = montar({ efiCli: true });
        await t.db.collection('clientes').doc('c2').collection('historico_pagamentos').doc(OUTRO).set({ status: 'pago' });
        // o fake de consulta so filtra por igualdade: dia_vencimento numerico
        const [mm, aa] = OUTRO.split('-');
        const r = await request(t.app).post('/api/admin/baixa-retroativa').send({ dia_vencimento: 10, mes: Number(mm), ano: Number(aa) });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.processados, 1);
        assert.strictEqual(r.body.pulados, 1);
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${OUTRO}`);
        assert.strictEqual(h.status, 'pago');
        assert.strictEqual(h.origem, 'manual');
        assert.strictEqual(h.forma_pagamento, 'Retroativo');
        assert.strictEqual(t.db.caminhos('pagamentos_hoje/').length, 0);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
    });
});

describe('status de cliente fora do ciclo (#47)', () => {
    // Cancelado mudou em 08/12/2026 (PR #100): o pagamento entra, o status fica
    // 'cancelado' (reativar e pela ficha ou pelo "desistiu"). Bloqueado: como antes.
    test('baixa manual (pagar e promessa): bloqueado volta a pago; cancelado fica cancelado', async () => {
        for (const [st, espera] of [['bloqueado', 'pago'], ['cancelado', 'cancelado']]) {
            const t = montar();
            await t.db.collection('clientes').doc('c1').set({ status: st }, { merge: true });
            assert.strictEqual((await pagar(t.app, { forma_pagamento: 'PIX' })).status, 200);
            assert.strictEqual(t.db.ler('clientes/c1').status, espera, st);
            assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago', st);
            const p = montar();
            await p.db.collection('clientes').doc('c1').set({ status: st }, { merge: true });
            await p.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
            await request(p.app).post('/api/promessas/p1/pago').send({});
            assert.strictEqual(p.db.ler('clientes/c1').status, espera, st);
            assert.strictEqual(p.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago', st);
        }
    });

    test('conciliacao Efi em bloqueado: historico entra, status do cliente nao muda', async () => {
        const t = montar();
        await t.db.collection('clientes').doc('c1').set({ status: 'bloqueado' }, { merge: true });
        const rel = await conciliacao.conciliar(t.db, { efi: t.efi, env: {}, pausaMs: 0 });
        assert.strictEqual(rel.aplicadas, 1);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
        assert.strictEqual(t.db.ler('clientes/c1').status, 'bloqueado');
    });
});

describe('liquidacao da parcela na Efi (#47)', () => {
    let t;
    beforeEach(() => { t = montar(); sgpChamadas.length = 0; });

    test('com efi_parcela: baixa primeiro, liquida na Efi e marca a parcela', async () => {
        const r = await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.efi, { liquidada: true });
        assert.deepStrictEqual(t.efi.liquidadas, [[77, 1]]);
        const p = t.db.ler('efi_carnes/k1').parcelas[0];
        assert.ok(p.aplicada_em && p.liquidada_na_efi_em);
        assert.strictEqual(p.origem_pagamento, 'manual');
        assert.strictEqual(p.status, 'settled');
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.ok(h.liquidada_na_efi_em);
        assert.strictEqual(h.valor_pago_centavos, 6000);
    });

    test('parcela de outro ciclo, de outro cliente ou inexistente: 409 e nada e escrito', async () => {
        for (const ep of [{ carne_id: 'k1', parcela: 2 }, { carne_id: 'k2', parcela: 1 }, { carne_id: 'k1', parcela: 9 }, { carne_id: 'nao', parcela: 1 }]) {
            const r = await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: ep });
            assert.strictEqual(r.status, 409, JSON.stringify(ep));
            assert.strictEqual(r.body.erro, 'parcela_nao_confere');
        }
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), undefined);
        assert.deepStrictEqual(t.efi.liquidadas, []);
        assert.strictEqual((await pagar(t.app, { efi_parcela: { carne_id: 'k1' } })).status, 400);
    });

    test('Efi diz ja_pago: alerta pago_em_dobro, baixa do painel fica', async () => {
        t = montar({ efiErro: new ErroEfi('ja_pago', 'ja pago') });
        const r = await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.efi, { liquidada: false, motivo: 'ja_pago' });
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
        const a = alertas(t.db, 'pago_em_dobro');
        assert.strictEqual(a.length, 1);
        assert.strictEqual(a[0].cliente_id, 'c1');
        assert.strictEqual(t.db.ler('efi_carnes/k1').parcelas[0].aplicada_em, undefined);
    });

    test('Efi fora do ar (ou desligada): alerta baixa_pendente_efi, baixa fica, parcela segue aberta', async () => {
        for (const erro of [new ErroEfi('efi_desligada', 'off'), new Error('timeout')]) {
            t = montar({ efiErro: erro });
            const r = await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.efi.liquidada, false);
            assert.ok(r.body.efi.motivo);
            assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
            const a = alertas(t.db, 'baixa_pendente_efi');
            assert.strictEqual(a.length, 1);
            assert.strictEqual(a[0].carne_id, 'k1');
            assert.strictEqual(a[0].parcela, 1);
            assert.strictEqual(a[0].cliente_id, 'c1');
            assert.strictEqual(t.db.ler('efi_carnes/k1').parcelas[0].aplicada_em, undefined);
        }
    });

    test('promessa paga com efi_parcela liquida a parcela; sem, nao chama a Efi', async () => {
        await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
        const r = await request(t.app).post('/api/promessas/p1/pago').send({ efi_parcela: PARCELA });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.efi, { liquidada: true });
        assert.deepStrictEqual(t.efi.liquidadas, [[77, 1]]);

        const o = montar();
        await o.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
        const r2 = await request(o.app).post('/api/promessas/p1/pago').send({ efi_parcela: { carne_id: 'k1', parcela: 2 } });
        assert.strictEqual(r2.status, 409);
        assert.strictEqual(o.db.ler('promessas/p1').status, 'pendente');
    });

    test('conciliacao depois: o eco settled ve a parcela aplicada e nao aplica de novo', async () => {
        await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        const antes = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        const rel = await conciliacao.conciliar(t.db, { efi: t.efi, env: {}, pausaMs: 0 });
        assert.strictEqual(rel.aplicadas, 0);
        assert.strictEqual(rel.dobro, 0);
        assert.strictEqual(rel.erros, 0);
        assert.deepStrictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), antes);
        assert.strictEqual(alertas(t.db, 'pago_em_dobro').length, 0);
    });

    test('conciliacao: se a marcacao local se perdeu, o settled vira ja_aplicado (nunca sobrescreve a baixa)', async () => {
        await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        const c = t.db.ler('efi_carnes/k1');
        delete c.parcelas[0].aplicada_em;
        await t.db.collection('efi_carnes').doc('k1').set(c);
        const antes = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        const rel = await conciliacao.conciliar(t.db, { efi: t.efi, env: {}, pausaMs: 0 });
        assert.strictEqual(rel.aplicadas, 0);
        assert.strictEqual(rel.ja_aplicadas, 1);
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).forma_pagamento, antes.forma_pagamento);
    });

    test('reverter (cliente Efi): bloqueado (409) quando a parcela foi liquidada na Efi; normal caso contrario', async () => {
        t = montar({ efiCli: true });
        await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        const r = await request(t.app).post(`/api/clientes/c1/historico/${encodeURIComponent(REF)}/reverter`).send({});
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.erro, 'liquidada_na_efi');
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');

        const o = montar({ efiCli: true });
        await o.db.collection('clientes').doc('c2').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'efi', origem_pagamento: 'efi_paid' });
        const r2 = await request(o.app).post(`/api/clientes/c2/historico/${encodeURIComponent(REF)}/reverter`).send({});
        assert.strictEqual(r2.status, 409);

        // #53: baixado direto no painel da Efi (settled, sem baixa nossa) tambem nao reverte.
        const e = montar({ efiCli: true });
        await e.db.collection('clientes').doc('c2').collection('historico_pagamentos').doc(CICLO)
            .set({ status: 'pago', origem: 'efi', origem_pagamento: 'efi_settled' });
        const r4 = await request(e.app).post(`/api/clientes/c2/historico/${encodeURIComponent(REF)}/reverter`).send({});
        assert.strictEqual(r4.status, 409);
        assert.strictEqual(e.db.ler(`clientes/c2/historico_pagamentos/${CICLO}`).status, 'pago');

        const n = montar();
        await pagar(n.app, { forma_pagamento: 'PIX' });
        const r3 = await request(n.app).post(`/api/clientes/c1/historico/${encodeURIComponent(REF)}/reverter`).send({});
        assert.strictEqual(r3.status, 200);
        assert.strictEqual(n.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pendente');
    });
});

describe('GET /api/efi/cliente/:id/parcela-do-ciclo (#47)', () => {
    test('devolve so a parcela aberta do ciclo, para o dono confirmar', async () => {
        const t = montar();
        const r = await request(t.app).get(`/api/efi/cliente/c1/parcela-do-ciclo?ciclo=${CICLO}`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.parcelas.length, 1);
        assert.deepStrictEqual(
            { c: r.body.parcelas[0].carne_id, p: r.body.parcelas[0].parcela, t: r.body.parcelas[0].total_parcelas, v: r.body.parcelas[0].valor_centavos },
            { c: 'k1', p: 1, t: 2, v: 6000 });
        assert.strictEqual((await request(t.app).get('/api/efi/cliente/c1/parcela-do-ciclo?ciclo=x')).status, 400);
        await pagar(t.app, { efi_parcela: PARCELA });
        const depois = await request(t.app).get(`/api/efi/cliente/c1/parcela-do-ciclo?ciclo=${CICLO}`);
        assert.deepStrictEqual(depois.body.parcelas, []);
    });
});

// ===================== #55: cliente sem Efi = codigo de producao (origin/main) =====================
describe('#55 cliente sem carne Efi roda o codigo de producao', () => {
    const hojeBRT = () => new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    const caixa = (db) => db.caminhos('pagamentos_hoje/').map((c) => [c, db.ler(c)]);

    test('pagar ciclo atual pendente: historico, status pago e caixa do dia como no main; resposta igual', async () => {
        const t = montar();
        const antes = new Date().toISOString();
        const r = await pagar(t.app, { forma_pagamento: 'PIX' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { ok: true, sgp: 'em_andamento' });
        // sgp_baixa_* vem da subida pro SGP (fora do request, SGP falso).
        const h = Object.fromEntries(Object.entries(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`)).filter(([k]) => !k.startsWith('sgp_baixa')));
        assert.deepStrictEqual(Object.keys(h).sort(), ['data_vencimento', 'forma_pagamento', 'pago_em', 'referencia', 'status']);
        assert.deepStrictEqual({ ...h, pago_em: undefined }, { referencia: REF, status: 'pago', forma_pagamento: 'PIX', pago_em: undefined, data_vencimento: 10 });
        assert.ok(h.pago_em >= antes);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        const cx = caixa(t.db);
        assert.strictEqual(cx.length, 1);
        assert.strictEqual(cx[0][0], `pagamentos_hoje/c1_${hojeBRT()}_${CICLO}`);
        assert.deepStrictEqual({ ...cx[0][1], pago_em: undefined }, {
            data: hojeBRT(), cliente_id: 'c1', nome: 'Maria', plano: 'Fibra R$ 60', referencia: REF,
            forma_pagamento: 'boleto', forma_baixa: 'PIX', pago_em: undefined, valor_plano: 60,
        });
        assert.strictEqual(t.db.transacoes, 0, 'sem funcao comum (sem transacao)');
        assert.strictEqual(t.db.caminhos('alertas_efi/').length, 0);
    });

    test('pagar ciclo ja pago: reescreve forma/pago_em, grava o caixa e poe status pago, como no main (sem resultado/dobro)', async () => {
        const t = montar();
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO)
            .set({ referencia: REF, status: 'pago', origem: 'sgp', forma_pagamento: 'Boleto', pago_em: '2020-01-01T00:00:00.000Z' });
        const r = await pagar(t.app, { forma_pagamento: 'Dinheiro' });
        assert.deepStrictEqual(r.body, { ok: true, sgp: 'em_andamento' });
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.forma_pagamento, 'Dinheiro');
        assert.notStrictEqual(h.pago_em, '2020-01-01T00:00:00.000Z');
        assert.strictEqual(h.origem, 'sgp');   // merge: o resto do registro fica
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        assert.strictEqual(caixa(t.db).length, 1);
        assert.strictEqual(caixa(t.db)[0][1].forma_baixa, 'Dinheiro');
        assert.strictEqual(t.db.caminhos('alertas_efi/').length, 0);
    });

    test('pagar sem forma_pagamento: forma null no historico e "Painel" no caixa (main)', async () => {
        const t = montar();
        await pagar(t.app, {});
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).forma_pagamento, null);
        assert.strictEqual(caixa(t.db)[0][1].forma_baixa, 'Painel');
    });

    test('promessa paga, cliente pendente ou bloqueado, ciclo ja pago ou isento: vira pago como no main', async () => {
        for (const st of ['pendente', 'bloqueado']) {
            for (const reg of [{ status: 'pago', forma_pagamento: 'PIX', origem: 'sgp' }, { status: 'isento' }]) {
                const t = montar();
                await t.db.collection('clientes').doc('c1').set({ status: st }, { merge: true });
                await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO).set(reg);
                await t.db.collection('promessas').doc('p1').set({ cliente_id: 'c1', status: 'pendente' });
                const r = await request(t.app).post('/api/promessas/p1/pago').send({});
                const caso = `${st} ${JSON.stringify(reg)}`;
                assert.deepStrictEqual(r.body, { ok: true }, caso);
                assert.strictEqual(t.db.ler('clientes/c1').status, 'pago', caso);
                const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
                assert.strictEqual(h.status, 'pago', caso);
                assert.strictEqual(h.forma_pagamento, 'Promessa', caso);
                assert.strictEqual(h.referencia, REF, caso);
                assert.strictEqual(t.db.ler('promessas/p1').status, 'pago', caso);
                assert.strictEqual(t.db.ler('promessas/p1').cobranca_em_voo_em, null, caso);
                assert.strictEqual(caixa(t.db).length, 0, caso);
                assert.strictEqual(t.db.caminhos('alertas_efi/').length, 0, caso);
            }
        }
    });

    test('baixa-retroativa: mesmo registro do main, pula quem ja tem, sem caixa e sem status', async () => {
        const t = montar();
        const [mm, aa] = OUTRO.split('-');
        await t.db.collection('clientes').doc('c2').collection('historico_pagamentos').doc(OUTRO).set({ status: 'pendente' });
        const r = await request(t.app).post('/api/admin/baixa-retroativa').send({ dia_vencimento: 10, mes: Number(mm), ano: Number(aa) });
        assert.deepStrictEqual(r.body, { ok: true, processados: 1, pulados: 1, cancelados: 0, total: 2, mensagem: `1 clientes com baixa em ${OUTRO.replace('-', '/')}. 1 já tinham registro.` });
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${OUTRO}`);
        assert.deepStrictEqual(Object.keys(h).sort(), ['data_vencimento', 'forma_pagamento', 'pago_em', 'referencia', 'status']);
        assert.strictEqual(h.forma_pagamento, 'Retroativo');
        assert.strictEqual(h.data_vencimento, 10);
        assert.strictEqual(t.db.ler(`clientes/c2/historico_pagamentos/${OUTRO}`).status, 'pendente');
        assert.strictEqual(caixa(t.db).length, 0);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
    });

    test('baixa-retroativa: bloqueado nao ganha pago Retroativo (nao conta em cancelados)', async () => {
        const t = montar();
        await t.db.collection('clientes').doc('c2').update({ status: 'bloqueado' });
        const [mm, aa] = OUTRO.split('-');
        const r = await request(t.app).post('/api/admin/baixa-retroativa').send({ dia_vencimento: 10, mes: Number(mm), ano: Number(aa) });
        assert.strictEqual(r.body.processados, 1);
        assert.strictEqual(r.body.cancelados, 0);
        assert.strictEqual(t.db.ler(`clientes/c2/historico_pagamentos/${OUTRO}`), undefined);
    });

    test('baixa-retroativa: cliente cancelado (fica na base desde 08/12) nao ganha pago em lote', async () => {
        const t = montar();
        await t.db.collection('clientes').doc('c2').update({ status: 'cancelado' });
        const [mm, aa] = OUTRO.split('-');
        const r = await request(t.app).post('/api/admin/baixa-retroativa').send({ dia_vencimento: 10, mes: Number(mm), ano: Number(aa) });
        assert.strictEqual(r.body.processados, 1);
        assert.strictEqual(r.body.cancelados, 1);
        assert.strictEqual(t.db.ler(`clientes/c2/historico_pagamentos/${OUTRO}`), undefined);
        assert.strictEqual(t.db.ler('clientes/c2').status, 'cancelado');
    });

    test('reverter: pendente no historico e no cliente, caixa de hoje apagado, resposta { ok: true }', async () => {
        const t = montar();
        await pagar(t.app, { forma_pagamento: 'PIX' });
        await t.db.collection('pagamentos_hoje').doc(`c1_${hojeBRT()}`).set({ antigo: true });
        const r = await request(t.app).post(`/api/clientes/c1/historico/${encodeURIComponent(REF)}/reverter`).send({});
        assert.deepStrictEqual(r.body, { ok: true });
        const h = t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.status, 'pendente');
        assert.strictEqual(h.pago_em, null);
        assert.strictEqual(h.forma_pagamento, null);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'pendente');
        assert.strictEqual(caixa(t.db).length, 0);
    });

    test('cliente sem Efi com efi_parcela no pedido vai pela funcao comum (resultado + status_cliente)', async () => {
        const t = montar();
        const r = await pagar(t.app, { forma_pagamento: 'PIX', efi_parcela: PARCELA });
        assert.strictEqual(r.body.resultado, 'aplicado');
        assert.strictEqual(r.body.status_cliente, 'pago');
        assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).origem, 'manual');
    });
});

// PR #100: o cliente cancelado agora fica na base. Baixa registra o pagamento
// mas nao tira de 'cancelado'; reverter nao devolve fora-do-ciclo pra cobranca;
// cobrar-individual recusa fora-do-ciclo.
describe('cliente cancelado na base (PR #100)', () => {
    const reverter = (app, ref = REF, id = 'c1') =>
        request(app).post(`/api/clientes/${id}/historico/${encodeURIComponent(ref)}/reverter`).send({});

    for (const efiCli of [false, true]) {
        const rot = efiCli ? 'Efi' : 'legado';
        test(`pagar (${rot}): cancelado registra pagamento e continua cancelado`, async () => {
            const t = montar({ efiCli });
            await t.db.collection('clientes').doc('c1').update({ status: 'cancelado' });
            const r = await pagar(t.app, { forma_pagamento: 'PIX' });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
            assert.strictEqual(t.db.caminhos('pagamentos_hoje/').length, 1, 'caixa do dia registra');
            assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
        });

        test(`pagar (${rot}): bloqueado continua voltando a pago (como sempre)`, async () => {
            const t = montar({ efiCli });
            await t.db.collection('clientes').doc('c1').update({ status: 'bloqueado' });
            await pagar(t.app, { forma_pagamento: 'PIX' });
            assert.strictEqual(t.db.ler('clientes/c1').status, 'pago');
        });

        for (const st of ['cancelado', 'bloqueado']) {
            test(`reverter (${rot}): ${st} nao volta pra pendente`, async () => {
                const t = montar({ efiCli });
                await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO).set({ status: 'pago', origem: 'manual' });
                await t.db.collection('clientes').doc('c1').update({ status: st });
                const r = await reverter(t.app);
                assert.strictEqual(r.status, 200);
                assert.strictEqual(t.db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pendente');
                assert.strictEqual(t.db.ler('clientes/c1').status, st);
            });
        }
    }

    test('marcarPagoSeQuitado nao tira de cancelado', async () => {
        const baixaManual = require('../services/baixaManual');
        const t = montar();
        await t.db.collection('clientes').doc('c1').update({ status: 'cancelado' });
        await t.db.collection('clientes').doc('c1').collection('historico_pagamentos').doc(CICLO).set({ status: 'pago' });
        assert.strictEqual(await baixaManual.marcarPagoSeQuitado(t.db, { clienteId: 'c1', cicloId: CICLO }), false);
        assert.strictEqual(t.db.ler('clientes/c1').status, 'cancelado');
    });

    for (const st of ['cancelado', 'bloqueado']) {
        test(`cobrar-individual recusa ${st} (409 fora_do_ciclo)`, async () => {
            const t = montar();
            await t.db.collection('clientes').doc('c1').update({ status: st, telefone: '86999112233' });
            const r = await request(t.app).post('/api/clientes/c1/cobrar-individual').send({});
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.body.codigo, 'fora_do_ciclo');
            assert.strictEqual(t.db.caminhos('log_cobrancas/').length, 0);
        });
    }
});
