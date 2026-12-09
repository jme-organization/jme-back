// test/cadastroValoresTimer.test.js — reprojecao diaria do valor do contrato (revisao do PR #81, item 2)
//
// Prova: a edicao grava `valores_recalcular_em`; o job diario (dia reservado no
// Firestore) pega so os contratos vencidos, leva o valor efetivo a lista de
// cobranca (registro do proprio contrato, sem carne ativo), alerta o resto e anda
// o marcador; so roda com o cadastro proprio ligado; o indice existe.
'use strict';

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const V = require('../services/cadastro/valores');
const E = require('../services/cadastro/edicao');
const J = require('../services/cadastro/recalcularValores');

const AGORA = Date.parse('2026-12-06T15:00:00Z');
const COMP = V.competenciaAtual({ vencimento_dia: 10 }, AGORA);
const ATOR = { id: 'u1', nome: 'Dono' };
const DEPOIS = AGORA + 35 * 86400000;   // a competencia seguinte

function montar() {
    const db = criarFirestoreFalso({
        cad_contratos: {
            100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', valor_centavos: 9990, vencimento_dia: 10, cobranca_cliente_id: 'c100' },
            300: { cliente_id: '30', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', valor_centavos: 9990, vencimento_dia: 10, cobranca_cliente_id: 'c300' },
            400: { cliente_id: '40', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', valor_centavos: 9990, vencimento_dia: 10, cobranca_cliente_id: 'c400' },
        },
        clientes: {
            c100: { nome: 'Ana', dia_vencimento: 10, status: 'pendente', valor_centavos: 9990, contrato_id: '100' },
            c300: { nome: 'Carla', dia_vencimento: 10, status: 'pendente', valor_centavos: 9990, contrato_id: '300' },
            c400: { nome: 'Outro', dia_vencimento: 10, status: 'pendente', valor_centavos: 9990, contrato_id: '999' },
        },
        efi_carnes: { k1: { cliente_id: 'c300', status: 'ativo', parcelas: [{ parcela: 1, vencimento: '2027-03-10', status: 'waiting' }] } },
    }, { exigirLimit: true });
    return { db, ed: E.criarEdicao({ db, agora: () => AGORA }) };
}
const desconto = (chave) => ({ chave, versao: 1, ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 1000, fim: COMP, motivo: 'queda de rede' }] });

afterEach(() => { delete process.env.CADASTRO_PROPRIO_ENABLED; });

describe('reprojecao diaria do valor', () => {
    test('desconto de um mes: com antecedencia do lembrete, a lista volta ao valor cheio antes do mes seguinte; marcador anda', async () => {
        const { db, ed } = montar();
        await ed.editarFinanceiro('100', desconto('tmr-00001'), ATOR);
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 8990);
        assert.strictEqual(db._doc('cad_contratos', '100').valores_recalcular_em, V.somarCompetencia(COMP, 1));
        // 26/11: o lembrete de 2 dias a frente ainda e de novembro -> nada.
        const cedo = await J.rodar(db, { agora: () => AGORA - 10 * 86400000, alertar: async () => {} });
        assert.deepStrictEqual([cedo.atualizados.length, cedo.lidos], [0, 0]);
        // 06/12: o lembrete do dia 10 ja e de dezembro -> valor cheio ja na lista (revisao 2, item 8).
        const r = await J.rodar(db, { agora: () => AGORA, alertar: async () => {} });
        assert.deepStrictEqual(r.atualizados.map((x) => [x.contrato_id, x.valor_centavos]), [['100', 9990]]);
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 9990);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pendente', 'nunca o status');
        assert.strictEqual(db._doc('cad_contratos', '100').valores_recalcular_em, null);
        assert.strictEqual((await J.rodar(db, { agora: () => DEPOIS, alertar: async () => {} })).lidos, 0);
    });

    test('carne ativo e registro de outro contrato: lista intacta, alerta ao dono; marcador anda', async () => {
        const { db, ed } = montar();
        await ed.editarFinanceiro('300', desconto('tmr-00002'), ATOR);
        await ed.editarFinanceiro('400', desconto('tmr-00003'), ATOR);
        const alertas = [];
        const r = await J.rodar(db, { agora: () => DEPOIS, alertar: async (ev, txt) => alertas.push([ev, txt]) });
        assert.deepStrictEqual(r.alertas.map((a) => [a.contrato_id, a.motivo]).sort(), [['300', 'carne_ativo'], ['400', 'cobranca_de_outro_contrato']]);
        assert.strictEqual(alertas.length, 1);
        assert.strictEqual(alertas[0][0], 'valores_contrato');
        // Revisao 2, item 9: um doc por contrato + mes, gravado junto do marcador.
        assert.deepStrictEqual(db._docs(J.COL_ALERTAS).map(([, d]) => [d.contrato_id, d.motivo]).sort(), [['300', 'carne_ativo'], ['400', 'cobranca_de_outro_contrato']]);
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 9990);
        assert.strictEqual(db._doc('clientes', 'c400').valor_centavos, 9990);
        assert.strictEqual(db._doc('cad_contratos', '300').valores_recalcular_em, null);
    });

    test('timer: so com o cadastro ligado; o dia e reservado (deploy nao roda de novo)', async () => {
        const { db } = montar();
        assert.deepStrictEqual(await J.rodarDoTimer(db, { agora: () => DEPOIS }), { pulada: 'cadastro_desligado' });
        process.env.CADASTRO_PROPRIO_ENABLED = 'true';
        const r = await J.rodarDoTimer(db, { agora: () => DEPOIS, alertar: async () => {} });
        assert.strictEqual(r.erros, 0);
        assert.deepStrictEqual(await J.rodarDoTimer(db, { agora: () => DEPOIS }), { pulada: 'ja_reservada' });
        assert.ok(J.msAteProximaRodada(AGORA) > 0 && J.msAteProximaRodada(AGORA) <= 86400000);
    });

    test('isencao que comeca num mes futuro: o status da lista vira isento quando o mes vira o ciclo, e volta depois (item 4)', async () => {
        const { db, ed } = montar();
        const P1 = V.somarCompetencia(COMP, 1);
        await ed.editarFinanceiro('100', { chave: 'tmr-ise01', versao: 1, isencao: { percentual: 100, motivo: 'obra', inicio: P1, fim: P1 } }, ATOR);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pendente', 'o ciclo de hoje nao e isento');
        assert.strictEqual(db._doc('cad_contratos', '100').isencao_status_em, P1);
        const cedo = await J.rodar(db, { agora: () => Date.parse('2026-12-15T15:00:00Z'), alertar: async () => {} });
        assert.deepStrictEqual([cedo.status.length, cedo.ainda_nao], [0, 1], 'em 15/12 o ciclo de status do dia 10 ainda e novembro');
        const DEZ = Date.parse('2026-12-20T15:00:00Z');   // ciclo de status do dia 10 = dezembro
        const r = await J.rodar(db, { agora: () => DEZ, alertar: async () => {} });
        assert.deepStrictEqual(r.status.map((x) => [x.contrato_id, x.de, x.para]), [['100', 'pendente', 'isento']]);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'isento');
        assert.strictEqual(db._doc('cad_contratos', '100').isencao_status_em, V.somarCompetencia(P1, 1));
        const JAN = Date.parse('2027-01-20T15:00:00Z');
        const r2 = await J.rodar(db, { agora: () => JAN, alertar: async () => {} });
        assert.deepStrictEqual(r2.status.map((x) => x.para), ['pendente']);
        assert.strictEqual(db._doc('cad_contratos', '100').isencao_status_em, null);
    });

    test('dia 30: o status usa o ciclo de STATUS (mes anterior), nao o ciclo atual (item 5)', async () => {
        const { db } = montar();
        const NOV = V.competenciaDoCiclo(require('../services/statusService').getCicloStatus(30, new Date(AGORA)).docId);
        await db.collection('clientes').doc('c100').update({ dia_vencimento: 30, status: 'pendente' });
        await db.collection('clientes').doc('c100').collection('historico_pagamentos').doc(V.docIdDaCompetencia(NOV)).set({ status: 'isento', origem: 'isencao_contrato', contrato_id: '100' });
        await db.collection('cad_contratos').doc('100').update({ isencao: { percentual: 100, inicio: NOV, fim: NOV, motivo: 'x' }, isencao_status_em: NOV });
        const r = await J.rodar(db, { agora: () => AGORA, alertar: async () => {} });
        assert.deepStrictEqual(r.status.map((x) => [x.competencia, x.para]), [[NOV, 'isento']]);
    });

    test('o indice de valores_recalcular_em esta no firestore.indexes.json', () => {
        const idx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'firestore.indexes.json'), 'utf8'));
        for (const campo of ['valores_recalcular_em', 'isencao_status_em']) {
            assert.ok(idx.fieldOverrides.some((f) => f.collectionGroup === 'cad_contratos' && f.fieldPath === campo), campo);
        }
    });
});
