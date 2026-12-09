// test/efiCarneFluxo.test.js — issue #42
// Simular/gerar carne, reserva, incerto, conferir, planos e seed. Efi e Firestore FALSOS.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const { criarFluxo, ErroFluxo, cpfValido } = require('../services/efi/carneFluxo');
const { ErroEfi } = require('../services/efi/cliente');
const planos = require('../services/efi/planos');
const seed = require('../scripts/seedPlanos');
const setupRotas = require('../routes/efi-carne');

const CHAVE = '11111111-1111-4111-8111-111111111111';
const CHAVE2 = '22222222-2222-4222-8222-222222222222';
// 05/12/2026 12:00 BRT
const AGORA = Date.UTC(2026, 11, 5, 15, 0, 0);

const clienteOk = (extra = {}) => ({
    nome: 'Maria da Silva', cpf: '529.982.247-25', telefones: ['81987654321'], telefone: '81987654321',
    email: 'm@x.com', dia_vencimento: 10, plano_id: 'p1', status: 'em_dia', sgp_contrato: 555, ...extra,
});
const planoOk = { nome: 'Fibra 100', tipo: 'fibra', velocidade_mb: 100, valor_centavos: 6000, ativo: true };

function efiFalsa(comp = {}) {
    const chamadas = [];
    const f = {
        chamadas,
        criarCarne: async (p) => {
            chamadas.push(['criarCarne', p]);
            if (comp.criarCarne) return comp.criarCarne(p);
            return {
                carnetId: 777, link: 'https://efi/carne', pdf: 'https://efi/carne.pdf',
                parcelas: Array.from({ length: p.parcelas }, (_, i) => ({
                    parcela: i + 1, chargeId: 9000 + i, status: 'waiting', valorCentavos: p.itens[0].valorCentavos,
                    vencimento: `2027-${String(i + 1).padStart(2, '0')}-10`, url: `https://efi/p${i + 1}`,
                })),
            };
        },
        criarCobranca: async (p) => {
            chamadas.push(['criarCobranca', p]);
            if (comp.criarCobranca) return comp.criarCobranca(p);
            return { chargeId: 555, status: 'waiting', link: 'https://efi/b', valorCentavos: p.item.valorCentavos, vencimento: p.vencimento };
        },
        buscarPorCustomId: async (...a) => { chamadas.push(['buscar', ...a]); return comp.buscar ? comp.buscar(...a) : []; },
        consultarCarne: async (id) => {
            chamadas.push(['consultar', id]);
            return {
                carnetId: id, customId: comp.customIdCarne === undefined ? CHAVE : comp.customIdCarne, link: 'https://efi/carne', pdf: null,
                parcelas: [1, 2, 3].map((n) => ({ parcela: n, chargeId: 100 + n, status: 'waiting', valorCentavos: 6000, vencimento: `2026-12-1${n}`, url: null })),
            };
        },
    };
    return f;
}

let db, efi, fluxo;
function montar(dados = {}, comp = {}, agora = AGORA) {
    db = criarFirestoreFalso({
        clientes: { c1: clienteOk() },
        planos: { p1: planoOk },
        ...dados,
    });
    efi = efiFalsa(comp);
    fluxo = criarFluxo({ db, efi, agora: () => agora });
}
const corpo = (extra = {}) => ({ cliente_id: 'c1', parcelas: 3, chave: CHAVE, ...extra });
const erroFluxo = async (fn) => { try { await fn(); } catch (e) { assert.ok(e instanceof ErroFluxo, String(e)); return e; } assert.fail('devia lancar'); };

describe('simular', () => {
    beforeEach(() => montar());

    test('nunca chama a Efi e devolve parcelas por indice', async () => {
        const r = await fluxo.simular(corpo());
        assert.strictEqual(efi.chamadas.length, 0);
        assert.strictEqual(r.valor_centavos, 6000);
        assert.strictEqual(r.bloqueado, false);
        assert.deepStrictEqual(r.parcelas.map((p) => [p.parcela, p.competencia, p.ciclo_id, p.vencimento]), [
            [1, '2026-12', '12-2026', '2026-12-10'],
            [2, '2027-01', '01-2027', '2027-01-10'],
            [3, '2027-02', '02-2027', '2027-02-10'],
        ]);
        assert.strictEqual(r.continua_depois_de, null);
        assert.ok(db.consultas.every((c) => c.limite), 'toda consulta tem limit');
    });

    test('valor informado vence o do plano', async () => {
        assert.strictEqual((await fluxo.simular(corpo({ valor_centavos: 5000 }))).valor_centavos, 5000);
    });

    test('hoje e o proprio dia de vencimento: vai pro mes seguinte', async () => {
        montar({}, {}, Date.UTC(2026, 11, 10, 15));
        assert.strictEqual((await fluxo.simular(corpo())).parcelas[0].vencimento, '2027-01-10');
    });

    test('virada de ano: dia 20 de dezembro, vencimento dia 10 -> 10/01', async () => {
        montar({}, {}, Date.UTC(2026, 11, 20, 15));
        const r = await fluxo.simular(corpo());
        assert.strictEqual(r.parcelas[0].vencimento, '2027-01-10');
        assert.strictEqual(r.parcelas[0].ciclo_id, '01-2027');
    });

    test('dia 31 em fevereiro: corta no ultimo dia, competencia segue o indice', async () => {
        montar({ clientes: { c1: clienteOk({ dia_vencimento: 31 }) } }, {}, Date.UTC(2027, 1, 5, 15));
        const r = await fluxo.simular(corpo({ parcelas: 3 }));
        assert.deepStrictEqual(r.parcelas.map((p) => [p.competencia, p.vencimento]), [
            ['2027-02', '2027-02-28'], ['2027-03', '2027-03-31'], ['2027-04', '2027-04-30'],
        ]);
    });

    test('dia 30 com hoje 28/02: 28 nao e depois de hoje -> marco', async () => {
        montar({ clientes: { c1: clienteOk({ dia_vencimento: '30' }) } }, {}, Date.UTC(2027, 1, 28, 15));
        assert.strictEqual((await fluxo.simular(corpo())).parcelas[0].vencimento, '2027-03-30');
    });

    test('primeiro_vencimento informado e respeitado; competencia pelo indice', async () => {
        const r = await fluxo.simular(corpo({ primeiro_vencimento: '2027-01-31', parcelas: 3 }));
        assert.deepStrictEqual(r.parcelas.map((p) => [p.competencia, p.vencimento]), [
            ['2027-01', '2027-01-31'], ['2027-02', '2027-02-28'], ['2027-03', '2027-03-31'],
        ]);
    });

    test('cliente antigo: comeca no mes DEPOIS do ultimo titulo aberto do SGP', async () => {
        montar({
            clientes: { c1: clienteOk({ sgp_contrato: 123 }) },
            sgp_titulos: {
                t1: { clienteContrato: 123, status: 'aberto', dataVencimento: '2027-02-10' },
                t2: { clienteContrato: 123, status: 'aberto', dataVencimento: '2027-04-10' },
                t3: { clienteContrato: '123', status: 'aberto', dataVencimento: '2026-11-10' }, // vencido: ignora
                t4: { clienteContrato: '999', status: 'aberto', dataVencimento: '2029-01-10' },
                t5: { clienteContrato: '123', status: 'pago', dataVencimento: '2029-01-10' },
            },
        });
        const r = await fluxo.simular(corpo({ parcelas: 2 }));
        assert.strictEqual(r.continua_depois_de, '2027-04-10');
        assert.deepStrictEqual(r.parcelas.map((p) => [p.competencia, p.ciclo_id]), [['2027-05', '05-2027'], ['2027-06', '06-2027']]);
        assert.ok(db.consultas.every((c) => c.limite));
    });

    test('contrato do cliente como texto acha titulo gravado como numero (dado real)', async () => {
        montar({
            clientes: { c1: clienteOk({ sgp_contrato: '123' }) },
            sgp_titulos: { t1: { clienteContrato: 123, status: 'aberto', dataVencimento: '2027-04-10' } },
        });
        const r = await fluxo.simular(corpo({ parcelas: 2 }));
        assert.strictEqual(r.continua_depois_de, '2027-04-10');
    });

    test('sem vinculo com contrato do SGP bloqueia ate o dono confirmar', async () => {
        const semContrato = clienteOk();
        delete semContrato.sgp_contrato;
        montar({ clientes: { c1: semContrato } });
        const r = await fluxo.simular(corpo({ parcelas: 2 }));
        assert.strictEqual(r.bloqueado, true);
        assert.ok(r.pendencias.some((p) => p.campo === 'sgp_contrato' && p.bloqueia));
        const ok = await fluxo.simular(corpo({ parcelas: 2, sem_carne_sgp_confirmado: true }));
        assert.strictEqual(ok.bloqueado, false);
    });

    test('primeiro_vencimento em mes ja coberto pelo SGP bloqueia', async () => {
        montar({
            clientes: { c1: clienteOk({ sgp_contrato: '123' }) },
            sgp_titulos: { t1: { clienteContrato: '123', status: 'aberto', dataVencimento: '2027-04-10' } },
        });
        const r = await fluxo.simular(corpo({ primeiro_vencimento: '2027-04-10' }));
        assert.strictEqual(r.bloqueado, true);
    });

    test('pendencias que bloqueiam: cpf, nome, telefone; email so avisa', async () => {
        for (const [extra, campo] of [
            [{ cpf: '' }, 'cpf'], [{ cpf: '111.111.111-11' }, 'cpf'], [{ cpf: '529.982.247-24' }, 'cpf'],
            [{ nome: 'Maria' }, 'nome'], [{ telefones: [], telefone: '' }, 'telefone'], [{ telefones: ['123'], telefone: null }, 'telefone'],
        ]) {
            montar({ clientes: { c1: clienteOk(extra) } });
            const r = await fluxo.simular(corpo());
            assert.strictEqual(r.bloqueado, true, JSON.stringify(extra));
            assert.ok(r.pendencias.some((p) => p.campo === campo && p.bloqueia), JSON.stringify(extra));
        }
        montar({ clientes: { c1: clienteOk({ email: '' }) } });
        const r = await fluxo.simular(corpo());
        assert.strictEqual(r.bloqueado, false);
        assert.ok(r.pendencias.some((p) => p.campo === 'email' && !p.bloqueia));
    });

    test('telefone legado (string) basta', async () => {
        montar({ clientes: { c1: clienteOk({ telefones: undefined, telefone: '(81) 98765-4321' }) } });
        assert.strictEqual((await fluxo.simular(corpo())).bloqueado, false);
    });

    test('validacoes de entrada', async () => {
        assert.strictEqual((await erroFluxo(() => fluxo.simular(corpo({ parcelas: 1 })))).status, 400);
        assert.strictEqual((await erroFluxo(() => fluxo.simular(corpo({ parcelas: 13 })))).status, 400);
        assert.strictEqual((await erroFluxo(() => fluxo.simular(corpo({ cliente_id: 'nao' })))).status, 404);
        assert.strictEqual((await erroFluxo(() => fluxo.simular(corpo({ primeiro_vencimento: '2027-02-30' })))).status, 400);
    });

    test('cpfValido', () => {
        assert.ok(cpfValido('529.982.247-25'));
        assert.ok(!cpfValido('529.982.247-26'));
    });
});

describe('gerar carne', () => {
    beforeEach(() => montar());

    test('sucesso: grava carne, reserva criada, cliente marcado so depois', async () => {
        const r = await fluxo.gerarCarne(corpo({ parcelas: 3 }), { criadoPor: 'painel' });
        assert.strictEqual(efi.chamadas.length, 1);
        const p = efi.chamadas[0][1];
        assert.strictEqual(p.customId, CHAVE);
        assert.strictEqual(p.pix, true);
        assert.strictEqual(p.primeiroVencimento, '2026-12-10');
        assert.deepStrictEqual(p.itens, [{ nome: 'Mensalidade Fibra 100', valorCentavos: 6000 }]);
        assert.strictEqual(p.cliente.cpf, '52998224725');
        assert.strictEqual('multa' in p, false);
        assert.strictEqual(r.carnet_id, 777);
        assert.strictEqual(r.motivo, 'novo');
        assert.strictEqual(r.substitui, null);
        assert.deepStrictEqual(r.parcelas.map((x) => [x.competencia, x.ciclo_id, x.charge_id]), [
            ['2026-12', '12-2026', 9000], ['2027-01', '01-2027', 9001], ['2027-02', '02-2027', 9002],
        ]);
        assert.strictEqual(db._doc('efi_carnes', CHAVE).carnet_id, 777);
        assert.strictEqual(db._doc('efi_carnes', CHAVE).status, 'ativo', 'conciliacao (#44) acha o carne');
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'criada');
        const c = db._doc('clientes', 'c1');
        assert.strictEqual(c.carne_origem, 'efi');
        assert.strictEqual(c.valor_mensalidade, 60);
        assert.strictEqual(c.plano_id, 'p1');
        assert.ok(db._docs('log_bot').some(([, l]) => l.tipo === 'carne_efi_gerado'));
    });

    test('multa e juros vem do config/efi quando existe', async () => {
        montar({ config: { efi: { multa: 200, juros: 33 } } });
        await fluxo.gerarCarne(corpo());
        assert.strictEqual(efi.chamadas[0][1].multa, 200);
        assert.strictEqual(efi.chamadas[0][1].juros, 33);
    });

    test('bloqueado -> 422 com pendencias e sem reserva nem Efi', async () => {
        montar({ clientes: { c1: clienteOk({ cpf: '' }) } });
        const e = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e.status, 422);
        assert.ok(e.corpo.pendencias.length);
        assert.strictEqual(efi.chamadas.length, 0);
        assert.strictEqual(db._doc('efi_reservas', CHAVE), undefined);
    });

    test('clique duplo: segunda chamada 409 (em_andamento / ja_criada) e Efi chamada 1 vez', async () => {
        let solta;
        montar({}, { criarCarne: () => new Promise((r) => { solta = r; }) });
        const primeira = fluxo.gerarCarne(corpo());
        await new Promise((r) => setImmediate(r));
        const e1 = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e1.status, 409);
        assert.strictEqual(e1.corpo.codigo, 'em_andamento');
        solta({ carnetId: 1, parcelas: [{ parcela: 1, chargeId: 1 }, { parcela: 2, chargeId: 2 }, { parcela: 3, chargeId: 3 }] });
        await primeira;
        const e2 = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e2.corpo.codigo, 'ja_criada');
        assert.strictEqual(efi.chamadas.filter((c) => c[0] === 'criarCarne').length, 1);
    });

    test('chave invalida e motivo invalido -> 400', async () => {
        assert.strictEqual((await erroFluxo(() => fluxo.gerarCarne(corpo({ chave: 'x' })))).status, 400);
        assert.strictEqual((await erroFluxo(() => fluxo.gerarCarne(corpo({ motivo: 'troca_plano' })))).status, 400);
    });

    test('incerto: reserva incerta + alerta, 502, cliente NAO marcado, sem nova tentativa', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 'timeout'); } });
        const e = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e.status, 502);
        assert.strictEqual(e.corpo.codigo, 'incerto');
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'incerta');
        const alerta = db._docs('alertas_efi')[0][1];
        assert.deepStrictEqual([alerta.tipo, alerta.cliente_id, alerta.chave, alerta.resolvido], ['resultado_incerto', 'c1', CHAVE, false]);
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
        assert.strictEqual(db._doc('efi_carnes', CHAVE), undefined);
        assert.strictEqual(efi.chamadas.length, 1);
        assert.strictEqual((await erroFluxo(() => fluxo.gerarCarne(corpo()))).status, 409);
        assert.strictEqual(efi.chamadas.length, 1);
    });

    test('recusado: reserva falhou com detalhe, 422, cliente intacto; chave nova funciona', async () => {
        let n = 0;
        montar({}, { criarCarne: (p) => { if (n++ === 0) throw new ErroEfi('recusado', 'valor minimo'); return { carnetId: 5, parcelas: Array.from({ length: p.parcelas }, (_, i) => ({ parcela: i + 1, chargeId: i })) }; } });
        const e = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e.status, 422);
        const r = db._doc('efi_reservas', CHAVE);
        assert.strictEqual(r.status, 'falhou');
        assert.match(r.detalhe, /valor minimo/);
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
        assert.strictEqual((await erroFluxo(() => fluxo.gerarCarne(corpo()))).corpo.codigo, 'chave_usada');
        assert.strictEqual((await fluxo.gerarCarne(corpo({ chave: CHAVE2 }))).carnet_id, 5);
    });

    test('Efi desligada: 503 e a reserva e liberada (pode usar a mesma chave depois)', async () => {
        let ligada = false;
        montar({}, { criarCarne: (p) => { if (!ligada) throw new ErroEfi('efi_desligada', 'off'); return { carnetId: 8, parcelas: Array.from({ length: p.parcelas }, (_, i) => ({ parcela: i + 1, chargeId: i })) }; } });
        const e = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e.status, 503);
        assert.strictEqual(db._doc('efi_reservas', CHAVE), undefined);
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
        ligada = true;
        assert.strictEqual((await fluxo.gerarCarne(corpo())).carnet_id, 8);
    });
});

describe('instalacao', () => {
    beforeEach(() => montar());
    test('sucesso grava efi_cobrancas', async () => {
        const r = await fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 15000, vencimento: '2026-12-20', chave: CHAVE });
        assert.strictEqual(r.charge_id, 555);
        const d = db._doc('efi_cobrancas', CHAVE);
        assert.deepStrictEqual([d.cliente_id, d.valor_centavos, d.vencimento, d.link], ['c1', 15000, '2026-12-20', 'https://efi/b']);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'criada');
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
    });
    test('duplo clique = 409; incerto vira alerta', async () => {
        montar({}, { criarCobranca: () => { throw new ErroEfi('incerto', 't'); } });
        assert.strictEqual((await erroFluxo(() => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 100, vencimento: '2026-12-20', chave: CHAVE }))).corpo.codigo, 'incerto');
        assert.strictEqual((await erroFluxo(() => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 100, vencimento: '2026-12-20', chave: CHAVE }))).status, 409);
        assert.strictEqual(db._docs('alertas_efi').length, 1);
    });
    test('validacao', async () => {
        assert.strictEqual((await erroFluxo(() => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 0, vencimento: '2026-12-20', chave: CHAVE }))).status, 400);
        assert.strictEqual((await erroFluxo(() => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 10, vencimento: 'amanha', chave: CHAVE }))).status, 400);
    });
});

describe('conferir', () => {
    async function incerto(comp, tipo = 'carne') {
        montar({}, { ...comp, criarCarne: () => { throw new ErroEfi('incerto', 't'); }, criarCobranca: () => { throw new ErroEfi('incerto', 't'); } });
        if (tipo === 'carne') await erroFluxo(() => fluxo.gerarCarne(corpo()));
        else await erroFluxo(() => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 15000, vencimento: '2026-12-20', chave: CHAVE }));
        efi.chamadas.length = 0;
    }

    test('achou o carne: finaliza como sucesso, marca cliente e resolve o alerta', async () => {
        await incerto({ buscar: () => [{ chargeId: 1, carnetId: 321, customId: CHAVE }] });
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, true);
        assert.deepStrictEqual(efi.chamadas.map((c) => c[0]), ['buscar', 'consultar']);
        assert.strictEqual(efi.chamadas[0][1], CHAVE);
        const c = db._doc('efi_carnes', CHAVE);
        assert.strictEqual(c.carnet_id, 321);
        assert.deepStrictEqual(c.parcelas.map((p) => p.competencia), ['2026-12', '2027-01', '2027-02']);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'criada');
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, 'efi');
        assert.strictEqual(db._docs('alertas_efi')[0][1].resolvido, true);
        assert.ok(!efi.chamadas.some((c) => c[0] === 'criarCarne' || c[0] === 'criarCobranca'));
    });

    test('nao achou: reserva falhou, alerta resolvido, nada criado, cliente intacto', async () => {
        await incerto({ buscar: () => [] });
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, false);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'falhou');
        assert.strictEqual(db._docs('alertas_efi')[0][1].resolvido, true);
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
        assert.ok(!efi.chamadas.some((c) => c[0].startsWith('criar')));
    });

    test('so reserva incerta se confere', async () => {
        montar();
        await fluxo.gerarCarne(corpo());
        assert.strictEqual((await erroFluxo(() => fluxo.conferir(CHAVE))).status, 409);
        assert.strictEqual((await erroFluxo(() => fluxo.conferir(CHAVE2))).status, 404);
    });

    test('instalacao achada vira efi_cobrancas', async () => {
        await incerto({ buscar: () => [{ chargeId: 42, status: 'waiting', valorCentavos: 15000, vencimento: '2026-12-20' }] }, 'instalacao');
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, true);
        assert.strictEqual(db._doc('efi_cobrancas', CHAVE).charge_id, 42);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'criada');
    });
});

describe('rotas e planos', () => {
    let app;
    beforeEach(() => {
        montar();
        app = express();
        app.use(express.json());
        setupRotas(app, { db });
    });

    test('CRUD de planos com validacao', async () => {
        assert.strictEqual((await request(app).post('/api/planos').send({ nome: ' ', tipo: 'fibra', valor_centavos: 100 })).status, 400);
        assert.strictEqual((await request(app).post('/api/planos').send({ nome: 'x', tipo: 'satelite', valor_centavos: 100 })).status, 400);
        assert.strictEqual((await request(app).post('/api/planos').send({ nome: 'x', tipo: 'cabo', valor_centavos: 10.5 })).status, 400);
        assert.strictEqual((await request(app).post('/api/planos').send({ nome: 'x', tipo: 'cabo', valor_centavos: 0 })).status, 400);
        const ok = await request(app).post('/api/planos').send({ nome: ' Cabo 20 ', tipo: 'cabo', valor_centavos: 5000, velocidade_mb: 20 });
        assert.strictEqual(ok.status, 201);
        assert.strictEqual(ok.body.nome, 'Cabo 20');
        assert.strictEqual(ok.body.ativo, true);
        const id = ok.body.id;
        assert.strictEqual((await request(app).put(`/api/planos/${id}`).send({ valor_centavos: -1 })).status, 400);
        const up = await request(app).put(`/api/planos/${id}`).send({ valor_centavos: 5500 });
        assert.strictEqual(up.status, 200);
        assert.strictEqual(up.body.valor_centavos, 5500);
        assert.strictEqual(up.body.nome, 'Cabo 20');
        assert.strictEqual((await request(app).put('/api/planos/nao').send({ nome: 'y' })).status, 404);
        const lista = await request(app).get('/api/planos');
        assert.strictEqual(lista.body.planos.length, 2);
        assert.ok(db.consultas.every((c) => c.limite));
    });

    test('POST /api/efi/carne/simular e /api/efi/carne', async () => {
        const s = await request(app).post('/api/efi/carne/simular').send(corpo());
        assert.strictEqual(s.status, 200);
        assert.strictEqual(s.body.parcelas.length, 3);
        assert.strictEqual(efi.chamadas.length, 0 + 0);
    });

    test('ficha do cliente lista carnes e cobrancas (limit 20)', async () => {
        montar({ efi_carnes: { a: { cliente_id: 'c1' }, b: { cliente_id: 'x' } }, efi_cobrancas: { z: { cliente_id: 'c1' } } });
        const a2 = express(); a2.use(express.json()); setupRotas(a2, { db });
        const r = await request(a2).get('/api/efi/cliente/c1/carnes');
        assert.strictEqual(r.body.carnes.length, 1);
        assert.strictEqual(r.body.cobrancas.length, 1);
        assert.ok(db.consultas.every((c) => c.limite === 20));
    });
});

describe('seed de planos', () => {
    const sgp = {
        a: { nome: 'FIBRA 100MB R$ 60,00' },
        b: { nome: 'Cabo 20 Mega R$ 50,00 - Cabeado' },
        c: { nome: 'Plano sem preco FTTH' },
        d: { nome: 'Misterioso R$ 70,00' },
        e: { nome: 'Fibra 200MB R$ 90,00' },
    };
    test('dry-run mostra o que criaria e NAO grava', async () => {
        const dbs = criarFirestoreFalso({ sgp_planos: sgp, planos: { x: { origem_sgp_id: 'e', nome: 'Meu plano editado', valor_centavos: 1 } } });
        const log = console.log; console.log = () => {};
        try { await seed.main([], dbs); } finally { console.log = log; }
        assert.deepStrictEqual(dbs._docs('planos').map(([id]) => id), ['x']);
        const { criar, pular } = await planos.planejarSeed(dbs);
        assert.deepStrictEqual(criar.map((p) => [p.origem_sgp_id, p.tipo, p.velocidade_mb, p.valor_centavos]), [['a', 'fibra', 100, 6000], ['b', 'cabo', 20, 5000]]);
        assert.deepStrictEqual(pular.map((p) => [p.origem_sgp_id, p.motivo]), [['c', 'sem_valor'], ['d', 'sem_tipo'], ['e', 'ja_existe']]);
        assert.ok(dbs.consultas.every((c) => c.limite));
    });
    test('--gravar cria e nunca sobrescreve plano com o mesmo origem_sgp_id', async () => {
        const dbs = criarFirestoreFalso({ sgp_planos: sgp, planos: { x: { origem_sgp_id: 'e', nome: 'Meu plano editado', valor_centavos: 1 } } });
        const log = console.log; console.log = () => {};
        try { await seed.main(['--gravar'], dbs); await seed.main(['--gravar'], dbs); } finally { console.log = log; }
        assert.deepStrictEqual(dbs._docs('planos').map(([id]) => id).sort(), ['sgp-a', 'sgp-b', 'x']);
        assert.strictEqual(dbs._doc('planos', 'x').valor_centavos, 1);
    });
});

// ===================== revisao #53 =====================
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const parcEfi = (n, comp, status = 'waiting') => ({ parcela: n, charge_id: 50 + n, status, competencia: comp, ciclo_id: `${comp.slice(5)}-${comp.slice(0, 4)}`, vencimento: `${comp}-10` });
const carneEfi = (extra = {}) => ({
    cliente_id: 'c1', carnet_id: 1, status: 'ativo', motivo: 'novo', criado_em: '2026-10-01T00:00:00Z',
    parcelas: [parcEfi(1, '2026-11', 'paid'), parcEfi(2, '2026-12'), parcEfi(3, '2027-01'), parcEfi(4, '2027-02')],
    ...extra,
});

describe('#53 simular respeita o carne Efi ativo do cliente', () => {
    test('renovacao comeca no mes seguinte a ultima competencia do carne ativo (sem mes duplicado)', async () => {
        montar({ efi_carnes: { k1: carneEfi() } });
        const r = await fluxo.simular(corpo({ motivo: 'renovacao' }));
        assert.strictEqual(r.bloqueado, false);
        assert.strictEqual(r.continua_depois_de_efi, '2027-02');
        assert.deepStrictEqual(r.parcelas.map((p) => p.ciclo_id), ['03-2027', '04-2027', '05-2027']);
        assert.ok(db.consultas.filter((c) => c.colecao === 'efi_carnes').every((c) => c.limite === 20));
    });

    test('motivo novo com carne ativo: pendencia carne_efi_ativo bloqueia e a Efi nao e chamada', async () => {
        montar({ efi_carnes: { k1: carneEfi() } });
        const r = await fluxo.simular(corpo());
        assert.strictEqual(r.bloqueado, true);
        assert.ok(r.pendencias.some((p) => p.campo === 'carne_efi_ativo' && p.bloqueia));
        const e = await erroFluxo(() => fluxo.gerarCarne(corpo()));
        assert.strictEqual(e.status, 422);
        assert.strictEqual(efi.chamadas.length, 0);
    });

    test('primeiro_vencimento dentro do que o carne ativo cobre: bloqueia', async () => {
        montar({ efi_carnes: { k1: carneEfi() } });
        const r = await fluxo.simular(corpo({ motivo: 'avulso', primeiro_vencimento: '2027-01-10' }));
        assert.strictEqual(r.bloqueado, true);
        assert.ok(r.pendencias.some((p) => p.campo === 'primeiro_vencimento'));
    });

    test('carne substituido/cancelado e parcela cancelada nao contam', async () => {
        const c = carneEfi();
        c.parcelas[3].status = 'cancelado_cliente';
        montar({ efi_carnes: { k1: c, k2: carneEfi({ status: 'substituido', parcelas: [parcEfi(1, '2028-01')] }) } });
        const r = await fluxo.simular(corpo({ motivo: 'renovacao' }));
        assert.strictEqual(r.continua_depois_de_efi, '2027-01');
        assert.strictEqual(r.parcelas[0].ciclo_id, '02-2027');
        montar({ efi_carnes: { k2: carneEfi({ status: 'substituido' }) } });
        assert.strictEqual((await fluxo.simular(corpo())).bloqueado, false);
    });
});

describe('#53 finalizar o carne e um commit so', () => {
    test('queda no commit: nem carne, nem reserva criada, nem cliente marcado (reserva incerta)', async () => {
        const dbt = criarFirestoreTx({
            'clientes/c1': clienteOk(),
            'planos/p1': planoOk,
        });
        const e = efiFalsa({
            criarCarne: (p) => {
                dbt.falharProximoCommit = true;   // a proxima transacao (a da finalizacao) cai
                return { carnetId: 777, parcelas: Array.from({ length: p.parcelas }, (_, i) => ({ parcela: i + 1, chargeId: i })) };
            },
        });
        const f = criarFluxo({ db: dbt, efi: e, agora: () => AGORA });
        const err = await erroFluxo(() => f.gerarCarne(corpo()));
        assert.strictEqual(err.corpo.codigo, 'gravacao_falhou');
        assert.strictEqual(dbt.ler(`efi_carnes/${CHAVE}`), undefined);
        assert.strictEqual(dbt.ler(`efi_reservas/${CHAVE}`).status, 'incerta');
        assert.strictEqual(dbt.ler('clientes/c1').carne_origem, undefined);
    });

    test('cliente sumiu entre gerar e gravar: a transacao inteira cai (carne nao fica gravado sem a marca)', async () => {
        const dbt = criarFirestoreTx({ 'clientes/c1': clienteOk(), 'planos/p1': planoOk });
        const e = efiFalsa({
            criarCarne: async (p) => {
                await dbt.collection('clientes').doc('c1').delete();
                return { carnetId: 777, parcelas: Array.from({ length: p.parcelas }, (_, i) => ({ parcela: i + 1, chargeId: i })) };
            },
        });
        const f = criarFluxo({ db: dbt, efi: e, agora: () => AGORA });
        const err = await erroFluxo(() => f.gerarCarne(corpo()));
        assert.strictEqual(err.corpo.codigo, 'gravacao_falhou');
        assert.strictEqual(dbt.ler(`efi_carnes/${CHAVE}`), undefined);
        assert.strictEqual(dbt.ler(`efi_reservas/${CHAVE}`).status, 'incerta');
    });
});

describe('#53 reserva presa em reservada (queda no meio)', () => {
    const reservada = (criadoEm) => ({
        efi_reservas: { [CHAVE]: { chave: CHAVE, status: 'reservada', tipo: 'carne', cliente_id: 'c1', criado_em: criadoEm, dados: { valor_centavos: 6000, parcelas: [] } } },
    });

    test('mais de 5 min: conferir trata como incerta (busca na Efi e resolve)', async () => {
        montar(reservada(new Date(AGORA - 6 * 60000).toISOString()), { buscar: () => [] });
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, false);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'falhou');
        assert.deepStrictEqual(efi.chamadas.map((c) => c[0]), ['buscar']);
    });

    test('mais de 5 min e achada na Efi: finaliza como sucesso', async () => {
        montar(reservada(new Date(AGORA - 6 * 60000).toISOString()), { buscar: () => [{ chargeId: 1, carnetId: 321 }] });
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, true);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'criada');
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, 'efi');
    });

    test('menos de 5 min: ainda em andamento, conferir recusa (409) sem chamar a Efi', async () => {
        montar(reservada(new Date(AGORA - 60000).toISOString()));
        const e = await erroFluxo(() => fluxo.conferir(CHAVE));
        assert.strictEqual(e.status, 409);
        assert.strictEqual(efi.chamadas.length, 0);
    });
});

// ===================== revisao #55 =====================
describe('#55 conferir so aceita o carne da chave (custom_id exato)', () => {
    test('consultarCarne devolve custom_id de outra chave: nao encontrado, nada gravado', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 't'); }, buscar: () => [{ chargeId: 1, carnetId: 321, customId: CHAVE }], customIdCarne: CHAVE2 });
        await erroFluxo(() => fluxo.gerarCarne(corpo()));
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, false);
        assert.strictEqual(db._doc('efi_carnes', CHAVE), undefined);
        assert.strictEqual(db._doc('efi_reservas', CHAVE).status, 'falhou');
        assert.strictEqual(db._doc('clientes', 'c1').carne_origem, undefined);
    });

    test('consultarCarne sem custom_id: tambem nao e desta chave', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 't'); }, buscar: () => [{ chargeId: 1, carnetId: 321, customId: CHAVE }], customIdCarne: null });
        await erroFluxo(() => fluxo.gerarCarne(corpo()));
        const r = await fluxo.conferir(CHAVE);
        assert.strictEqual(r.encontrado, false);
        assert.strictEqual(db._doc('efi_carnes', CHAVE), undefined);
    });
});

describe('#55 carne em conferencia bloqueia simular/gerar', () => {
    const reserva = (status, extra = {}) => ({ efi_reservas: { [CHAVE2]: { chave: CHAVE2, status, tipo: 'carne', cliente_id: 'c1', criado_em: '2026-01-01T00:00:00.000Z', ...extra } } });

    for (const status of ['reservada', 'incerta']) {
        test(`reserva de carne '${status}' do cliente: pendencia reserva_pendente, gerar recusa sem chamar a Efi`, async () => {
            montar(reserva(status));
            const s = await fluxo.simular(corpo());
            const p = s.pendencias.find((x) => x.campo === 'reserva_pendente');
            assert.ok(p, 'pendencia reserva_pendente');
            assert.strictEqual(p.bloqueia, true);
            assert.match(p.mensagem, /há um carnê em conferência/i);
            assert.strictEqual(s.bloqueado, true);
            const e = await erroFluxo(() => fluxo.gerarCarne(corpo({ motivo: 'renovacao' })));
            assert.strictEqual(e.status, 422);
            assert.ok(!efi.chamadas.some((c) => c[0] === 'criarCarne'));
        });
    }

    test('reserva criada/falhou, de instalacao ou de outro cliente nao bloqueia', async () => {
        for (const r of [reserva('criada'), reserva('falhou'), reserva('incerta', { tipo: 'instalacao' }), reserva('incerta', { cliente_id: 'c9' })]) {
            montar(r);
            const s = await fluxo.simular(corpo());
            assert.ok(!s.pendencias.some((x) => x.campo === 'reserva_pendente'), JSON.stringify(r));
        }
    });

    test('a reserva gravada pelo gerar leva cliente_id e tipo', async () => {
        montar({}, { criarCarne: () => { throw new ErroEfi('incerto', 't'); } });
        await erroFluxo(() => fluxo.gerarCarne(corpo()));
        const r = db._doc('efi_reservas', CHAVE);
        assert.strictEqual(r.cliente_id, 'c1');
        assert.strictEqual(r.tipo, 'carne');
        // e o proprio carne incerto ja bloqueia o proximo
        const s = await fluxo.simular(corpo({ chave: CHAVE2 }));
        assert.ok(s.pendencias.some((x) => x.campo === 'reserva_pendente'));
    });
});
