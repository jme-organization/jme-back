// test/efiSubstituicao.test.js — issue #48
// Troca de plano/preco/vencimento e cancelamento de parcelas. Efi e Firestore FALSOS.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const { criarFluxo, ErroFluxo } = require('../services/efi/carneFluxo');
const { criarSubstituicao } = require('../services/efi/substituicao');
const { ErroEfi } = require('../services/efi/cliente');
const setupRotas = require('../routes/efi-carne');

const CHAVE = '11111111-1111-4111-8111-111111111111';
const AGORA = Date.UTC(2026, 11, 5, 15, 0, 0);   // 05/12/2026 12:00 BRT

const clienteOk = (extra = {}) => ({
    nome: 'Maria da Silva', cpf: '529.982.247-25', telefones: ['81987654321'], telefone: '81987654321',
    email: 'm@x.com', dia_vencimento: 10, plano_id: 'p1', status: 'em_dia', sgp_contrato: 555, ...extra,
});
const parc = (n, comp, venc, status = 'waiting') => ({
    parcela: n, charge_id: 100 + n, status, valor_centavos: 6000, vencimento: venc, competencia: comp, ciclo_id: `${comp.slice(5)}-${comp.slice(0, 4)}`,
});
// 11 vencida e nao paga (divida) · 12, 01, 02 a vencer
const carneAntigo = (extra = {}) => ({
    cliente_id: 'c1', carnet_id: 500, valor_centavos: 6000, status: 'ativo', motivo: 'novo', substitui: null, chave: 'antigo',
    criado_em: '2026-10-01T00:00:00.000Z',
    parcelas: [
        parc(1, '2026-11', '2026-11-10', 'unpaid'),
        parc(2, '2026-12', '2026-12-10'),
        parc(3, '2027-01', '2027-01-10'),
        parc(4, '2027-02', '2027-02-10'),
    ],
    ...extra,
});

// Efi falsa: `remoto` = status por parcela devolvido por consultarCarne; `falharCancelar` = parcelas que dao erro.
function efiFalsa({ remoto = {}, falharCancelar = [], criarCarne } = {}) {
    const chamadas = [];
    return {
        chamadas,
        consultarCarne: async (id) => {
            chamadas.push(['consultar', id]);
            return {
                carnetId: id,
                parcelas: carneAntigo().parcelas.map((p) => ({ parcela: p.parcela, chargeId: p.charge_id, status: remoto[p.parcela] || p.status, vencimento: p.vencimento, valorCentavos: 6000 })),
            };
        },
        criarCarne: async (p) => {
            chamadas.push(['criarCarne', p]);
            if (criarCarne) return criarCarne(p);
            const [a, m] = p.primeiroVencimento.split('-').map(Number);
            return {
                carnetId: 900, link: 'https://efi/novo', pdf: null,
                parcelas: Array.from({ length: p.parcelas }, (_, i) => {
                    const t = a * 12 + (m - 1) + i;
                    return { parcela: i + 1, chargeId: 9000 + i, status: 'waiting', valorCentavos: p.itens[0].valorCentavos, vencimento: `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}-${p.primeiroVencimento.slice(8)}`, url: null };
                }),
            };
        },
        cancelarParcela: async (carnet, parcela) => {
            chamadas.push(['cancelar', carnet, parcela]);
            if (falharCancelar.includes(parcela)) throw new ErroEfi('rede', 'caiu');
            return { ok: true };
        },
        buscarPorCustomId: async () => [],
    };
}

let db, efi, subst;
function montar(dados = {}, compEfi = {}) {
    db = criarFirestoreFalso({
        clientes: { c1: clienteOk() },
        planos: { p1: { nome: 'Fibra 100', valor_centavos: 6000, ativo: true }, p2: { nome: 'Fibra 200', valor_centavos: 8000, ativo: true } },
        efi_carnes: { antigo: carneAntigo() },
        ...dados,
    });
    efi = efiFalsa(compEfi);
    const fluxo = criarFluxo({ db, efi, agora: () => AGORA });
    subst = criarSubstituicao({ db, efi, fluxo, agora: () => AGORA });
}
const troca = (extra = {}) => ({ motivo: 'troca_plano', plano_id: 'p2', parcelas: 3, chave: CHAVE, ...extra });
const nomes = () => efi.chamadas.map((c) => c[0]);
const cancelamentos = () => efi.chamadas.filter((c) => c[0] === 'cancelar').map((c) => c[2]);
const erroFluxo = async (fn) => { try { await fn(); } catch (e) { assert.ok(e instanceof ErroFluxo, String(e)); return e; } assert.fail('devia lancar'); };
const antigo = () => db._doc('efi_carnes', 'antigo');
const alertas = () => db._docs('alertas_efi').map(([, v]) => v);

describe('troca de plano (substituir)', () => {
    beforeEach(() => montar());

    test('gera o novo ANTES de cancelar; cancela so as futuras; vencida fica', async () => {
        const r = await subst.substituir('antigo', troca());
        assert.deepStrictEqual(nomes(), ['consultar', 'criarCarne', 'cancelar', 'cancelar', 'cancelar']);
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
        assert.strictEqual(efi.chamadas[1][1].primeiroVencimento, '2026-12-10');
        assert.strictEqual(efi.chamadas[1][1].itens[0].valorCentavos, 8000);

        const a = antigo();
        assert.strictEqual(a.status, 'substituido');
        assert.strictEqual(a.substituido_por, CHAVE);
        assert.deepStrictEqual(a.parcelas.map((p) => p.status), ['unpaid', 'cancelado_substituicao', 'cancelado_substituicao', 'cancelado_substituicao']);

        const novo = db._doc('efi_carnes', CHAVE);
        assert.strictEqual(novo.substitui, 'antigo');
        assert.strictEqual(novo.motivo, 'troca_plano');
        assert.strictEqual(novo.status, 'ativo');
        assert.strictEqual(db._doc('clientes', 'c1').plano_id, 'p2');
        assert.strictEqual(r.substituido.cancelados.length, 3);
        assert.strictEqual(r.dia_vencimento_atualizado, false);
        assert.strictEqual(alertas().length, 0);
    });

    test('geracao falhou: antigo intacto, nenhum cancelamento', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('recusado', 'banco recusou'); } });
        const e = await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(e.status, 422);
        assert.deepStrictEqual(cancelamentos(), []);
        assert.deepStrictEqual(antigo(), { ...carneAntigo(), substituicao_em_andamento: null });
        assert.strictEqual(db._doc('efi_carnes', CHAVE), undefined);
        assert.strictEqual(db._doc('clientes', 'c1').plano_id, 'p1');
    });

    test('geracao incerta: antigo intacto, nenhum cancelamento', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); } });
        const e = await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(e.corpo.codigo, 'incerto');
        assert.deepStrictEqual(cancelamentos(), []);
        // #53: a trava FICA e a duvida e marcada (antes liberava a trava).
        const a = antigo();
        assert.deepStrictEqual(a.parcelas, carneAntigo().parcelas);
        assert.strictEqual(a.status, 'ativo');
        assert.strictEqual(a.substituicao_em_andamento.chave, CHAVE);
        assert.strictEqual(a.substituicao_incerta.chave, CHAVE);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'incerta');
    });

    test('competencia paga adiantado (re-lida na Efi) e pulada: novo comeca na seguinte', async () => {
        // Local diz waiting; a Efi diz que a parcela 2 (12/2026) foi paga ha minutos.
        montar({}, { remoto: { 2: 'paid' } });
        await subst.substituir('antigo', troca());
        assert.strictEqual(efi.chamadas.find((c) => c[0] === 'criarCarne')[1].primeiroVencimento, '2027-01-10');
        assert.deepStrictEqual(cancelamentos(), [3, 4]);
        assert.strictEqual(antigo().parcelas[1].status, 'waiting');   // a paga nao e tocada
    });

    test('pagamento no meio (paga depois de uma aberta): bloqueia sem tocar em nada', async () => {
        montar({}, { remoto: { 3: 'settled' } });
        const e = await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(e.corpo.codigo, 'pagamento_intercalado');
        assert.deepStrictEqual(nomes(), ['consultar']);
    });

    test('cancelamento que falha vira alerta (2 boletos no mes) e segue com as demais', async () => {
        montar({}, { falharCancelar: [3] });
        const r = await subst.substituir('antigo', troca());
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
        assert.deepStrictEqual(r.substituido.falhas.map((f) => f.parcela), [3]);
        const al = alertas();
        assert.strictEqual(al.length, 1);
        assert.strictEqual(al[0].tipo, 'cancelamento_pendente');
        assert.strictEqual(al[0].carne_id, 'antigo');
        assert.strictEqual(al[0].parcela, 3);
        assert.match(al[0].mensagem, /2 boletos/);
        assert.deepStrictEqual(antigo().parcelas.map((p) => p.status), ['unpaid', 'cancelado_substituicao', 'waiting', 'cancelado_substituicao']);
        assert.strictEqual(antigo().status, 'substituido');
    });

    test('mesma chave de novo: nao gera nem cancela de novo', async () => {
        await subst.substituir('antigo', troca());
        const antes = efi.chamadas.length;
        const r = await subst.substituir('antigo', troca());
        assert.strictEqual(r.retomado, true);
        // #55: a retomada so rele o carne antigo na Efi (nada gerado, nada cancelado).
        assert.deepStrictEqual(efi.chamadas.slice(antes).map((c) => c[0]), ['consultar']);
        assert.strictEqual(efi.chamadas.filter((c) => c[0] === 'criarCarne').length, 1);
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
    });

    test('mesma chave apos queda no meio: termina so o que faltou', async () => {
        montar({}, { falharCancelar: [3, 4] });
        await subst.substituir('antigo', troca());
        efi.chamadas.length = 0;
        // Efi voltou: a retomada cancela so 3 e 4, sem gerar de novo.
        const fluxo = criarFluxo({ db, efi: Object.assign(efi, { cancelarParcela: async (c, p) => { efi.chamadas.push(['cancelar', c, p]); return { ok: true }; } }), agora: () => AGORA });
        const s2 = criarSubstituicao({ db, efi, fluxo, agora: () => AGORA });
        const r = await s2.substituir('antigo', troca());
        assert.strictEqual(r.retomado, true);
        assert.deepStrictEqual(cancelamentos(), [3, 4]);
        assert.ok(!nomes().includes('criarCarne'));
    });
});

describe('troca de vencimento', () => {
    test('revisao 2 do PR #79, item 6: dia que muda o ciclo leva o status do historico do ciclo novo, junto', async () => {
        // 06/12: o ciclo do dia 10 e 11-2026 e o do dia 30 ja e 12-2026.
        const DIA6 = AGORA + 86400000;
        const montar6 = (dados) => { montar(dados); subst = criarSubstituicao({ db, efi, fluxo: criarFluxo({ db, efi, agora: () => DIA6 }), agora: () => DIA6 }); };
        montar6({ clientes: { c1: clienteOk({ status: 'pago' }) } });
        const r = await subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 30, parcelas: 3, chave: CHAVE });
        assert.strictEqual(db._doc('clientes', 'c1').dia_vencimento, 30);
        assert.strictEqual(db._doc('clientes', 'c1').status, 'pendente', 'ciclo novo sem pagamento registrado');
        assert.deepStrictEqual([r.ciclo.de, r.ciclo.para, r.ciclo.novo], ['11-2026', '12-2026', 'pendente']);
        montar6({ clientes: { c1: clienteOk({ status: 'pendente' }) }, 'clientes/c1/historico_pagamentos': { '12-2026': { status: 'pago' } } });
        await subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 30, parcelas: 3, chave: CHAVE });
        assert.strictEqual(db._doc('clientes', 'c1').status, 'pago', 'promovido pelo historico');
        montar6();
        await subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 30, parcelas: 3, chave: CHAVE });
        assert.strictEqual(db._doc('clientes', 'c1').status, 'em_dia', 'status fora da lista do ciclo nao e mexido');
    });

    test('dia_vencimento do cliente so muda depois do sucesso', async () => {
        montar();
        const r = await subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 20, parcelas: 3, chave: CHAVE });
        assert.strictEqual(efi.chamadas.find((c) => c[0] === 'criarCarne')[1].primeiroVencimento, '2026-12-20');
        assert.strictEqual(efi.chamadas.find((c) => c[0] === 'criarCarne')[1].itens[0].valorCentavos, 6000);   // mantem o valor
        assert.strictEqual(db._doc('clientes', 'c1').dia_vencimento, 20);
        assert.strictEqual(r.dia_vencimento_atualizado, true);
    });

    test('geracao falhou: dia_vencimento NAO muda', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('recusado', 'x'); } });
        await erroFluxo(() => subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 20, parcelas: 3, chave: CHAVE }));
        assert.strictEqual(db._doc('clientes', 'c1').dia_vencimento, 10);
    });

    test('novo dia ja passou neste mes: novo comeca no mes seguinte e a parcela de dezembro fica', async () => {
        montar();
        await subst.substituir('antigo', { motivo: 'troca_vencimento', dia_vencimento: 3, parcelas: 3, chave: CHAVE });
        assert.strictEqual(efi.chamadas.find((c) => c[0] === 'criarCarne')[1].primeiroVencimento, '2027-01-03');
        assert.deepStrictEqual(cancelamentos(), [3, 4]);
    });
});

describe('validacoes da troca', () => {
    beforeEach(() => montar());

    test('carne que nao e ativo, de outro cliente ou motivo invalido', async () => {
        montar({ efi_carnes: { antigo: carneAntigo({ status: 'cancelado' }) } });
        assert.strictEqual((await erroFluxo(() => subst.substituir('antigo', troca()))).status, 409);
        montar();
        assert.strictEqual((await erroFluxo(() => subst.substituir('antigo', troca({ cliente_id: 'outro' })))).status, 403);
        assert.strictEqual((await erroFluxo(() => subst.substituir('antigo', troca({ motivo: 'novo' })))).status, 400);
        assert.strictEqual((await erroFluxo(() => subst.substituir('nao-existe', troca()))).status, 404);
        assert.strictEqual((await erroFluxo(() => subst.substituir('antigo', troca({ plano_id: undefined })))).status, 400);
        assert.deepStrictEqual(efi.chamadas, []);
    });

    test('Efi fora do ar na releitura: nada e gerado nem cancelado', async () => {
        efi.consultarCarne = async () => { throw new ErroEfi('rede', 'x'); };
        const e = await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(e.status, 502);
        assert.ok(!nomes().includes('criarCarne'));
    });

    test('simular nao chama a Efi e diz de quando sao os dados', async () => {
        const r = await subst.simularTroca('antigo', troca());
        assert.deepStrictEqual(efi.chamadas, []);
        assert.strictEqual(r.dados_de, '2026-10-01T00:00:00.000Z');
        assert.deepStrictEqual(r.cancelar.map((p) => p.parcela), [2, 3, 4]);
        assert.deepStrictEqual(r.manter.map((p) => p.parcela), [1]);
        assert.strictEqual(r.competencia_inicio, '2026-12');
        assert.strictEqual(r.gerar.parcelas.length, 3);
        assert.strictEqual(r.gerar.valor_centavos, 8000);
        assert.strictEqual(antigo().status, 'ativo');
        assert.strictEqual(db._doc('efi_reservas', CHAVE), undefined);
    });
});

describe('cancelar parcelas do cliente', () => {
    beforeEach(() => montar());

    test('simular lista so as futuras e nao chama a Efi', async () => {
        const r = await subst.simularCancelamento('c1');
        assert.deepStrictEqual(efi.chamadas, []);
        assert.deepStrictEqual(r.carnes[0].cancelar.map((p) => p.parcela), [2, 3, 4]);
        assert.deepStrictEqual(r.carnes[0].manter_vencidas.map((p) => p.parcela), [1]);
        assert.strictEqual(r.total_a_cancelar, 3);
    });

    test('exige confirmar:true', async () => {
        assert.strictEqual((await erroFluxo(() => subst.cancelarParcelas('c1', {}))).status, 400);
        assert.deepStrictEqual(efi.chamadas, []);
    });

    test('cancela as futuras, mantem a vencida (divida) e o carne segue ativo', async () => {
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
        assert.strictEqual(r.carnes[0].status, 'ativo');
        assert.strictEqual(antigo().status, 'ativo');
        assert.strictEqual(antigo().parcelas[0].status, 'unpaid');
        assert.strictEqual(r.cliente_cancelado_no_painel, false);
        assert.strictEqual(db._doc('clientes', 'c1').status, 'em_dia');
    });

    test('segunda chamada nao cancela de novo', async () => {
        await subst.cancelarParcelas('c1', { confirmar: true });
        efi.chamadas.length = 0;
        await subst.cancelarParcelas('c1', { confirmar: true });
        assert.deepStrictEqual(cancelamentos(), []);
    });

    test('parcela paga na Efi minutos antes nao e cancelada', async () => {
        montar({}, { remoto: { 3: 'paid' } });
        await subst.cancelarParcelas('c1', { confirmar: true });
        assert.deepStrictEqual(cancelamentos(), [2, 4]);
    });

    test('sem nada em aberto sobrando o carne vira cancelado', async () => {
        montar({ efi_carnes: { antigo: carneAntigo({ parcelas: [parc(1, '2026-11', '2026-11-10', 'paid'), parc(2, '2026-12', '2026-12-10'), parc(3, '2027-01', '2027-01-10')] }) } },
            { remoto: { 1: 'paid' } });
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.strictEqual(r.carnes[0].status, 'cancelado');
        assert.strictEqual(antigo().status, 'cancelado');
    });

    test('falha ao cancelar gera alerta e o carne continua ativo', async () => {
        montar({}, { falharCancelar: [3] });
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.deepStrictEqual(r.carnes[0].falhas.map((f) => f.parcela), [3]);
        assert.strictEqual(alertas()[0].tipo, 'cancelamento_pendente');
        assert.strictEqual(antigo().status, 'ativo');
    });

    test('Efi fora na releitura: nao cancela nada daquele carne', async () => {
        efi.consultarCarne = async () => { throw new ErroEfi('rede', 'x'); };
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.deepStrictEqual(cancelamentos(), []);
        assert.ok(r.carnes[0].erro);
    });
});

describe('trava por carne', () => {
    const CH2 = '33333333-3333-4333-8333-333333333333';

    test('segunda troca com outra chave enquanto a primeira segura a trava: 409 e Efi cria 1 vez', async () => {
        montar();
        let liberar;
        const segura = new Promise((r) => { liberar = r; });
        const criarOriginal = efi.criarCarne;
        efi.criarCarne = async (p) => { await segura; return criarOriginal(p); };
        const primeira = subst.substituir('antigo', troca());
        await new Promise((r) => setTimeout(r, 20));
        const e = await erroFluxo(() => subst.substituir('antigo', troca({ chave: CH2 })));
        assert.strictEqual(e.status, 409);
        assert.strictEqual(e.corpo.codigo, 'substituicao_em_andamento');
        liberar();
        await primeira;
        assert.strictEqual(efi.chamadas.filter((c) => c[0] === 'criarCarne').length, 1);
        assert.strictEqual(antigo().substituicao_em_andamento, null);
    });

    test('trava velha (>10 min) pode ser tomada', async () => {
        const velha = new Date(AGORA - 11 * 60 * 1000).toISOString();
        montar({ efi_carnes: { antigo: carneAntigo({ substituicao_em_andamento: { chave: CH2, desde: velha } }) } });
        await subst.substituir('antigo', troca());
        assert.strictEqual(antigo().status, 'substituido');
    });

    test('trava recente de outra chave bloqueia', async () => {
        const nova = new Date(AGORA - 60 * 1000).toISOString();
        montar({ efi_carnes: { antigo: carneAntigo({ substituicao_em_andamento: { chave: CH2, desde: nova } }) } });
        assert.strictEqual((await erroFluxo(() => subst.substituir('antigo', troca()))).status, 409);
        assert.deepStrictEqual(efi.chamadas, []);
    });

    test('falha ao gerar solta a trava', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('recusado', 'x'); } });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(antigo().substituicao_em_andamento, null);
    });

    test('cancelar-parcelas respeita a trava do carne e solta ao fim', async () => {
        const nova = new Date(AGORA - 60 * 1000).toISOString();
        montar({ efi_carnes: { antigo: carneAntigo({ substituicao_em_andamento: { chave: CH2, desde: nova } }) } });
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.strictEqual(r.carnes[0].erro.codigo, 'substituicao_em_andamento');
        assert.deepStrictEqual(cancelamentos(), []);
        montar();
        await subst.cancelarParcelas('c1', { confirmar: true });
        assert.strictEqual(antigo().substituicao_em_andamento, null);
    });
});

describe('rotas', () => {
    test('validacoes que falham antes da Efi', async () => {
        montar();
        const app = express(); app.use(express.json()); setupRotas(app, { db, relogio: () => AGORA });   // relogio fixo: o teste nao depende do dia em que roda
        assert.strictEqual((await request(app).post('/api/efi/cliente/c1/cancelar-parcelas').send({})).status, 400);
        assert.strictEqual((await request(app).post('/api/efi/carne/antigo/substituir').send({ motivo: 'novo' })).status, 400);
        assert.strictEqual((await request(app).post('/api/efi/carne/nao-existe/substituir/simular').send(troca())).status, 404);
        const sim = await request(app).post('/api/efi/carne/antigo/substituir/simular').send(troca());
        assert.strictEqual(sim.status, 200);
        assert.strictEqual(sim.body.cancelar.length, 3);
        const sc = await request(app).post('/api/efi/cliente/c1/cancelar-parcelas/simular').send({});
        assert.strictEqual(sc.body.total_a_cancelar, 3);
    });
});


// ===================== revisao #53 =====================
const CHAVE_B = '33333333-3333-4333-8333-333333333333';

describe('#53 troca incerta: trava fica ate o conferir', () => {
    test('nova troca (outra chave ou a mesma) e cancelar-parcelas dao 409 enquanto incerta', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); } });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        const e1 = await erroFluxo(() => subst.substituir('antigo', troca({ chave: CHAVE_B })));
        assert.strictEqual(e1.status, 409);
        assert.strictEqual(e1.corpo.codigo, 'substituicao_incerta');
        const e2 = await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(e2.status, 409);
        const r = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.strictEqual(r.carnes[0].erro.codigo, 'substituicao_incerta');
        assert.deepStrictEqual(cancelamentos(), []);
        assert.strictEqual(efi.chamadas.filter((c) => c[0] === 'criarCarne').length, 1);
    });

    test('conferir: nao existe na Efi -> antigo destravado e intacto, nova troca volta a funcionar', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); } });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        const r = await subst.conferir(CHAVE);
        assert.strictEqual(r.encontrado, false);
        assert.strictEqual(r.troca.destravado, true);
        const a = antigo();
        assert.strictEqual(a.substituicao_incerta, null);
        assert.strictEqual(a.substituicao_em_andamento, null);
        assert.strictEqual(a.status, 'ativo');
        assert.deepStrictEqual(a.parcelas, carneAntigo().parcelas);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'falhou');
        efi.criarCarne = efiFalsa().criarCarne;   // Efi voltou
        await subst.substituir('antigo', troca({ chave: CHAVE_B }));
        assert.strictEqual(antigo().status, 'substituido');
    });

    test('conferir: existe na Efi -> termina a troca (marca o antigo e cancela as futuras dele)', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); } });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        const consultarOrig = efi.consultarCarne;
        efi.buscarPorCustomId = async () => [{ carnetId: 900, chargeId: 9000, customId: CHAVE }];
        efi.consultarCarne = async (id) => (id === 900
            ? { carnetId: 900, customId: CHAVE, link: null, pdf: null, parcelas: [1, 2, 3].map((n) => ({ parcela: n, chargeId: 9000 + n, status: 'waiting', valorCentavos: 8000, vencimento: `2027-0${n}-10` })) }
            : consultarOrig(id));
        const r = await subst.conferir(CHAVE);
        assert.strictEqual(r.encontrado, true);
        assert.ok(r.troca);
        assert.strictEqual(db._doc('efi_carnes', CHAVE).substitui, 'antigo');
        const a = antigo();
        assert.strictEqual(a.status, 'substituido');
        assert.strictEqual(a.substituido_por, CHAVE);
        assert.strictEqual(a.substituicao_incerta, null);
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
        // conferir de novo: reserva ja criada e troca terminada -> 409 nao_incerta, nada cancelado de novo
        const e = await erroFluxo(() => subst.conferir(CHAVE));
        assert.strictEqual(e.status, 409);
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
    });

    test('queda no meio da troca (reserva presa em reservada > 5 min): conferir acha e termina a troca', async () => {
        const desde = new Date(AGORA - 6 * 60000).toISOString();
        montar({
            efi_carnes: { antigo: carneAntigo({ substituicao_em_andamento: { chave: CHAVE, desde, corpo: { motivo: 'troca_plano', plano_id: 'p2', parcelas: 3 } } }) },
            efi_reservas: { [CHAVE]: { chave: CHAVE, status: 'reservada', tipo: 'carne', cliente_id: 'c1', criado_em: desde,
                dados: { valor_centavos: 8000, plano_id: 'p2', motivo: 'troca_plano', substitui: 'antigo',
                    parcelas: [{ parcela: 1, competencia: '2026-12', ciclo_id: '12-2026' }, { parcela: 2, competencia: '2027-01', ciclo_id: '01-2027' }, { parcela: 3, competencia: '2027-02', ciclo_id: '02-2027' }] } } },
        });
        const consultarOrig = efi.consultarCarne;
        efi.buscarPorCustomId = async () => [{ carnetId: 900, chargeId: 9000, customId: CHAVE }];
        efi.consultarCarne = async (id) => (id === 900
            ? { carnetId: 900, customId: CHAVE, parcelas: [1, 2, 3].map((n) => ({ parcela: n, chargeId: 9000 + n, status: 'waiting', valorCentavos: 8000 })) }
            : consultarOrig(id));
        const r = await subst.conferir(CHAVE);
        assert.strictEqual(r.encontrado, true);
        assert.strictEqual(antigo().status, 'substituido');
        assert.strictEqual(antigo().substituicao_em_andamento, null);
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
    });

    test('erro que nao e incerto (validacao) continua liberando a trava', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('validacao', 'cpf'); } });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(antigo().substituicao_em_andamento, null);
        assert.ok(!antigo().substituicao_incerta);
    });
});

describe('#53 cancelamento grava so a parcela alvo (relida na transacao)', () => {
    // Durante o cancelamento na Efi, outra escrita (ex.: conciliacao) marca a parcela 1.
    const concorrente = () => {
        const orig = efi.cancelarParcela;
        let feito = false;
        efi.cancelarParcela = async (carnet, parcela) => {
            const r = await orig(carnet, parcela);
            if (!feito) {
                feito = true;
                const d = antigo();
                await db.collection('efi_carnes').doc('antigo').update({
                    parcelas: d.parcelas.map((p) => (p.parcela === 1 ? { ...p, status: 'paid', aplicada_em: 'conciliacao' } : { ...p })),
                });
            }
            return r;
        };
    };

    test('troca: a marca da conciliacao na parcela 1 sobrevive', async () => {
        montar();
        concorrente();
        await subst.substituir('antigo', troca());
        const a = antigo();
        assert.strictEqual(a.parcelas[0].aplicada_em, 'conciliacao');
        assert.strictEqual(a.parcelas[0].status, 'paid');
        assert.deepStrictEqual(a.parcelas.slice(1).map((p) => p.status), ['cancelado_substituicao', 'cancelado_substituicao', 'cancelado_substituicao']);
    });

    test('cancelar-parcelas do cliente: idem', async () => {
        montar();
        concorrente();
        await subst.cancelarParcelas('c1', { confirmar: true });
        const a = antigo();
        assert.strictEqual(a.parcelas[0].aplicada_em, 'conciliacao');
        assert.deepStrictEqual(a.parcelas.slice(1).map((p) => p.status), ['cancelado_cliente', 'cancelado_cliente', 'cancelado_cliente']);
    });
});

// ===================== revisao #55 =====================
describe('#55 trava de troca nao expira enquanto a reserva esta em conferencia', () => {
    const CH2 = '33333333-3333-4333-8333-333333333333';
    const velha = new Date(AGORA - 60 * 60 * 1000).toISOString();   // 1 h: bem mais que os 10 min
    const comTrava = (statusReserva) => ({
        efi_carnes: { antigo: carneAntigo({ substituicao_em_andamento: { chave: CH2, desde: velha, corpo: { motivo: 'troca_plano', plano_id: 'p2', parcelas: 3 } } }) },
        ...(statusReserva ? { efi_reservas: { [CH2]: { chave: CH2, status: statusReserva, tipo: 'carne', cliente_id: 'c1', criado_em: velha } } } : {}),
    });

    for (const st of ['reservada', 'incerta']) {
        test(`reserva '${st}': nova troca e cancelar-parcelas dao 409, qualquer que seja a idade`, async () => {
            montar(comTrava(st));
            const e = await erroFluxo(() => subst.substituir('antigo', troca()));
            assert.strictEqual(e.status, 409);
            assert.strictEqual(e.corpo.codigo, 'substituicao_em_andamento');
            assert.strictEqual(e.corpo.chave, CH2);
            const r = await subst.cancelarParcelas('c1', { confirmar: true });
            assert.strictEqual(r.carnes[0].erro.codigo, 'substituicao_em_andamento');
            assert.deepStrictEqual(efi.chamadas, []);
            assert.strictEqual(antigo().substituicao_em_andamento.chave, CH2);
        });
    }

    test('reserva ja resolvida (falhou) ou sem corpo: trava velha pode ser tomada, como antes', async () => {
        montar(comTrava('falhou'));
        await subst.substituir('antigo', troca());
        assert.strictEqual(antigo().status, 'substituido');
    });
});

describe('#55 retomada: mes pago no antigo nao fica aberto no novo', () => {
    // A troca fica incerta; antes do conferir o cliente paga a parcela 2 (2026-12) do antigo.
    async function cenario(falharCancelar = []) {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); }, falharCancelar });
        await erroFluxo(() => subst.substituir('antigo', troca()));
        const consultarOrig = efi.consultarCarne;
        efi.buscarPorCustomId = async () => [{ carnetId: 900, chargeId: 9000, customId: CHAVE }];
        efi.consultarCarne = async (id) => {
            if (id === 900) {
                efi.chamadas.push(['consultar', id]);
                return { carnetId: 900, customId: CHAVE, parcelas: [1, 2, 3].map((n) => ({ parcela: n, chargeId: 9000 + n, status: 'waiting', valorCentavos: 8000 })) };
            }
            const r = await consultarOrig(id);
            return { ...r, parcelas: r.parcelas.map((p) => (p.parcela === 2 ? { ...p, status: 'paid' } : p)) };
        };
        efi.chamadas.length = 0;
        return subst.conferir(CHAVE);
    }

    test('cancela na Efi a parcela do novo daquele mes (gravando a marca) e nao cancela a paga do antigo', async () => {
        const r = await cenario();
        assert.strictEqual(r.encontrado, true);
        const canc = efi.chamadas.filter((c) => c[0] === 'cancelar').map((c) => [c[1], c[2]]);
        assert.deepStrictEqual(canc, [[900, 1], [500, 3], [500, 4]]);
        const novo = db._doc('efi_carnes', CHAVE);
        assert.strictEqual(novo.parcelas[0].competencia, '2026-12');
        assert.strictEqual(novo.parcelas[0].status, 'cancelado_pago_no_antigo');
        assert.deepStrictEqual(novo.parcelas.slice(1).map((p) => p.status), ['waiting', 'waiting']);
        assert.strictEqual(antigo().parcelas[1].status, 'waiting');   // a paga do antigo nao e cancelada (a conciliacao baixa)
        assert.deepStrictEqual(r.troca.novo_pagas_no_antigo.cancelados.map((p) => p.parcela), [1]);
    });

    test('se o cancelamento no novo falha: alerta cancelamento_pendente do carne novo', async () => {
        const r = await cenario([1]);
        assert.strictEqual(r.encontrado, true);
        const al = alertas().filter((a) => a.tipo === 'cancelamento_pendente' && a.carne_id === CHAVE);
        assert.strictEqual(al.length, 1);
        assert.strictEqual(al[0].parcela, 1);
        assert.strictEqual(db._doc('efi_carnes', CHAVE).parcelas[0].status, 'waiting');
    });
});

describe('#55 trava do cancelar-parcelas: uma chave por pedido', () => {
    test('dois cancelamentos ao mesmo tempo: o segundo leva 409 e nada e cancelado 2 vezes', async () => {
        montar();
        let liberar;
        const segura = new Promise((r) => { liberar = r; });
        const orig = efi.cancelarParcela;
        let primeiraVez = true;
        efi.cancelarParcela = async (...a) => { if (primeiraVez) { primeiraVez = false; await segura; } return orig(...a); };
        const p1 = subst.cancelarParcelas('c1', { confirmar: true });
        await new Promise((r) => setTimeout(r, 20));
        const r2 = await subst.cancelarParcelas('c1', { confirmar: true });
        assert.strictEqual(r2.carnes[0].erro.codigo, 'substituicao_em_andamento');
        liberar();
        await p1;
        assert.deepStrictEqual(cancelamentos(), [2, 3, 4]);
        assert.strictEqual(antigo().substituicao_em_andamento, null);
    });

    test('destravar nao apaga a trava que ja e de outro pedido', async () => {
        montar();
        const CH2 = '33333333-3333-4333-8333-333333333333';
        efi.consultarCarne = async () => {
            // Enquanto este pedido le a Efi, outro pedido toma a trava.
            await db.collection('efi_carnes').doc('antigo').update({ substituicao_em_andamento: { chave: CH2, desde: new Date(AGORA).toISOString() } });
            throw new ErroEfi('rede', 'x');
        };
        await erroFluxo(() => subst.substituir('antigo', troca()));
        assert.strictEqual(antigo().substituicao_em_andamento.chave, CH2);
    });
});

// Fatia A4, revisao 2 do PR #81, item 1: isencao do contrato cancela SO os meses isentos.
describe('cancelar parcelas com filtro de competencias (isencao)', () => {
    beforeEach(() => montar());

    test('isencao de 2 meses cancela so as 2 parcelas, com a marca de isencao; carne segue ativo', async () => {
        const s = await subst.simularCancelamento('c1', { competencias: ['2026-12', '2027-01'], motivo: 'isencao' });
        assert.strictEqual(s.total_a_cancelar, 2);
        assert.deepStrictEqual(s.carnes[0].cancelar.map((p) => p.competencia), ['2026-12', '2027-01']);
        const r = await subst.cancelarParcelas('c1', { confirmar: true, competencias: ['2026-12', '2027-01'], motivo: 'isencao' });
        assert.deepStrictEqual(cancelamentos(), [2, 3]);
        assert.strictEqual(r.motivo, 'isencao');
        assert.deepStrictEqual(antigo().parcelas.map((p) => p.status), ['unpaid', 'cancelado_isencao', 'cancelado_isencao', 'waiting']);
        assert.strictEqual(antigo().status, 'ativo');
    });

    test('filtro invalido = 400; motivo isencao sem competencias = 400', async () => {
        assert.strictEqual((await erroFluxo(() => subst.cancelarParcelas('c1', { confirmar: true, competencias: ['12/2026'] }))).status, 400);
        assert.strictEqual((await erroFluxo(() => subst.cancelarParcelas('c1', { confirmar: true, motivo: 'isencao' }))).status, 400);
        assert.strictEqual((await erroFluxo(() => subst.simularCancelamento('c1', { motivo: 'outro' }))).status, 400);
        assert.deepStrictEqual(cancelamentos(), []);
    });
});
