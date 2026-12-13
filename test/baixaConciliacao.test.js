// test/baixaConciliacao.test.js — issue #44
// Baixa comum (SGP/Efi/manual) e conciliacao periodica dos carnes Efi.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { instalarFirebaseFalso } = require('./helpers/ambienteSeguro');
const { criarFirestoreTx } = require('./helpers/firestoreTx');

// firebase-admin/firestore nao existe no Node 20 do CI: stub antes do sync.
instalarFirebaseFalso(null);
const sgp = require('../services/sgpService');
const sync = require('../services/sgpSyncService');
const baixa = require('../services/baixaService');
const conciliacao = require('../services/efi/conciliacao');
const { getCicloStatusParaCliente } = require('../services/statusService');

const CLIENTE = { nome: 'Ana', base_id: 1, dia_vencimento: 10, status: 'pendente', plano: 'Fibra R$ 60', cpf: '111', sgp_contrato: 10 };
const CICLO = getCicloStatusParaCliente(CLIENTE).docId;            // ciclo de status hoje
const SEGUINTE = sync.cicloSeguinte(CICLO);
const competencia = (ciclo) => `${ciclo.slice(3)}-${ciclo.slice(0, 2)}`;
const vencimento = (ciclo) => `${competencia(ciclo)}-10`;

function base(extra = {}) {
    return criarFirestoreTx({ 'clientes/c1': { ...CLIENTE }, ...extra });
}

function carne(parcelas, extra = {}) {
    return {
        cliente_id: 'c1', carnet_id: 900, valor_centavos: 6000, status: 'ativo',
        parcelas: parcelas.map((ciclo, i) => ({
            parcela: i + 1, charge_id: 5000 + i, competencia: competencia(ciclo), ciclo_id: ciclo,
            vencimento: vencimento(ciclo), status: 'waiting', valor_centavos: 6000,
        })),
        ...extra,
    };
}

// Efi de mentira: devolve o carne com os status pedidos por chargeId.
function efiFalsa(statusPorCharge = {}, { habilitada = true, falhar = false } = {}) {
    const chamadas = [];
    return {
        chamadas,
        habilitada: () => habilitada,
        configCompleta: () => true,
        async consultarCarne(carnetId) {
            chamadas.push(carnetId);
            if (falhar) throw Object.assign(new Error('rede'), { codigo: 'rede' });
            return {
                carnetId,
                parcelas: Object.entries(statusPorCharge).map(([chargeId, s], i) => ({
                    parcela: i + 1, chargeId: Number(chargeId), status: s.status || s, valorCentavos: s.valor ?? 6000,
                    vencimento: s.vencimento || null, pagoEm: s.pagoEm,
                })),
            };
        },
    };
}
const deps = (efi, extra = {}) => ({ efi, pausaMs: 0, ...extra });

describe('baixa comum: aplicarPagamento', () => {
    test('pago no ciclo de status: historico e status juntos, caixa com o valor real', async () => {
        const db = base();
        const r = await baixa.aplicarPagamento(db, {
            clienteId: 'c1', cicloId: CICLO, origem: 'efi', forma: 'efi_boleto',
            valorCentavos: 6150, pagoEm: '2026-12-04T15:00:00-03:00', referencia: '5000',
        });
        assert.strictEqual(r.resultado, 'aplicado');
        assert.strictEqual(r.statusAtualizado, true);
        assert.strictEqual(db.transacoes, 1, 'uma transacao so');
        const h = db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.status, 'pago');
        assert.strictEqual(h.valor_pago_centavos, 6150);
        assert.strictEqual(h.pagamento_ref, '5000');
        assert.strictEqual(h.referencia, CICLO.replace('-', '/'));
        assert.strictEqual(db.ler('clientes/c1').status, 'pago');
        const caixa = db.ler(`pagamentos_hoje/c1_2026-12-04_${CICLO}`);
        assert.ok(caixa, 'caixa do dia gravado com o id da baixa manual (cliente_data_ciclo)');
        assert.strictEqual(caixa.valor_plano, 61.5);
        assert.strictEqual(caixa.data, '2026-12-04');
    });

    test('pago a noite em BRT cai no caixa do dia certo (nao no dia UTC)', async () => {
        const db = base();
        await baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, pagoEm: '2026-12-04T23:30:00-03:00', referencia: 'x' });
        assert.ok(db.ler(`pagamentos_hoje/c1_2026-12-04_${CICLO}`));
    });

    test('cliente bloqueado: so historico, status nao muda', async () => {
        const db = criarFirestoreTx({ 'clientes/c1': { ...CLIENTE, status: 'bloqueado' } });
        const r = await baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, referencia: '1' });
        assert.strictEqual(r.resultado, 'aplicado');
        assert.strictEqual(r.statusAtualizado, false);
        assert.strictEqual(db.ler('clientes/c1').status, 'bloqueado');
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
    });

    test('cliente cancelado tambem nunca vira pago', async () => {
        const db = criarFirestoreTx({ 'clientes/c1': { ...CLIENTE, status: 'cancelado' } });
        await baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, referencia: '1' });
        assert.strictEqual(db.ler('clientes/c1').status, 'cancelado');
    });

    test('pagamento adiantado (ciclo seguinte): so historico, status e promessa intactos', async () => {
        const db = base({ 'promessas/p1': { cliente_id: 'c1', status: 'pendente' } });
        const r = await baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: SEGUINTE, origem: 'efi', valorCentavos: 6000, referencia: '1' });
        assert.strictEqual(r.statusAtualizado, false);
        assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${SEGUINTE}`).status, 'pago');
        assert.strictEqual(db.ler('promessas/p1').status, 'pendente');
    });

    test('promessa pendente e fechada; cliente em promessa vira pago', async () => {
        const db = criarFirestoreTx({
            'clientes/c1': { ...CLIENTE, status: 'promessa' },
            'promessas/p1': { cliente_id: 'c1', status: 'pendente', cobranca_em_voo_em: 'x' },
            'promessas/p2': { cliente_id: 'outro', status: 'pendente' },
        });
        const r = await baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, referencia: '7' });
        assert.strictEqual(r.promessasFechadas, 1);
        const p = db.ler('promessas/p1');
        assert.strictEqual(p.status, 'pago');
        assert.strictEqual(p.cobranca_em_voo_em, null);
        assert.strictEqual(p.pago_por, 'efi');
        assert.strictEqual(db.ler('promessas/p2').status, 'pendente');
        assert.strictEqual(db.ler('clientes/c1').status, 'pago');
        assert.ok(db.consultas.filter(c => c.colecao === 'promessas').every(c => c.limite), 'consulta com limit');
    });

    test('mesma referencia de novo: ja_aplicado, nada escrito', async () => {
        const db = base();
        const p = { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, referencia: '9' };
        await baixa.aplicarPagamento(db, p);
        const antes = JSON.stringify([db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), db.caminhos('pagamentos_hoje')]);
        const r = await baixa.aplicarPagamento(db, { ...p, valorCentavos: 1 });
        assert.strictEqual(r.resultado, 'ja_aplicado');
        assert.strictEqual(JSON.stringify([db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), db.caminhos('pagamentos_hoje')]), antes);
        assert.deepStrictEqual(db.caminhos('alertas_efi'), []);
    });

    test('ciclo ja pago pelo SGP: Efi vira alerta pago_em_dobro, nada sobrescrito', async () => {
        const histSgp = { status: 'pago', origem: 'sgp', forma_pagamento: 'boleto', pago_em: '2026-12-01T12:00:00.000Z', sgp_titulos: [1] };
        const db = base({ [`clientes/c1/historico_pagamentos/${CICLO}`]: histSgp });
        const p = { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 6000, referencia: '5000' };
        const r = await baixa.aplicarPagamento(db, p);
        assert.strictEqual(r.resultado, 'dobro');
        assert.deepStrictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), histSgp);
        assert.deepStrictEqual(db.caminhos('pagamentos_hoje'), []);
        const alertas = db.caminhos('alertas_efi').map(c => db.ler(c));
        assert.strictEqual(alertas.length, 1);
        assert.strictEqual(alertas[0].tipo, 'pago_em_dobro');
        assert.strictEqual(alertas[0].resolvido, false);
        assert.strictEqual(alertas[0].cliente_id, 'c1');
        // De novo: o alerta nao duplica.
        await baixa.aplicarPagamento(db, p);
        assert.strictEqual(db.caminhos('alertas_efi').length, 1);
    });

    test('settled depois da baixa manual: ja_aplicado, forma e data da manual intactas', async () => {
        const manual = { status: 'pago', forma_pagamento: 'Dinheiro', pago_em: '2026-12-02T10:00:00.000Z', referencia: CICLO.replace('-', '/') };
        const db = base({ [`clientes/c1/historico_pagamentos/${CICLO}`]: manual });
        const r = await baixa.aplicarPagamento(db, {
            clienteId: 'c1', cicloId: CICLO, origem: 'efi', forma: 'efi_baixa_manual', valorCentavos: 6000,
            referencia: '5000', liquidacaoPropria: true,
        });
        assert.strictEqual(r.resultado, 'ja_aplicado');
        assert.deepStrictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), manual);
        assert.deepStrictEqual(db.caminhos('alertas_efi'), []);
    });

    test('parametros invalidos sao recusados antes de escrever', async () => {
        const db = base();
        await assert.rejects(baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: '2026-12', origem: 'efi' }), /cicloId/);
        await assert.rejects(baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'pix' }), /origem/);
        await assert.rejects(baixa.aplicarPagamento(db, { clienteId: 'c1', cicloId: CICLO, origem: 'efi', valorCentavos: 60.5 }), /valorCentavos/);
        assert.strictEqual(db.transacoes, 0);
    });
});

describe('conciliacao Efi', () => {
    test('parcela paga vira baixa e a parcela fica marcada aplicada, no mesmo commit', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO, SEGUINTE]) });
        const efi = efiFalsa({ 5000: { status: 'paid', pagoEm: '2026-12-04 09:15:00', valor: 6000 }, 5001: 'waiting' });
        const r = await conciliacao.conciliar(db, deps(efi));
        assert.strictEqual(r.aplicadas, 1);
        assert.strictEqual(db.ler('clientes/c1').status, 'pago');
        const h = db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
        assert.strictEqual(h.origem, 'efi');
        assert.strictEqual(h.origem_pagamento, 'efi_paid');
        assert.strictEqual(h.pago_em, '2026-12-04T12:15:00.000Z', 'hora da Efi lida como BRT');
        const p = db.ler('efi_carnes/k1').parcelas[0];
        assert.ok(p.aplicada_em);
        assert.strictEqual(p.pago_em, '2026-12-04T12:15:00.000Z');
        assert.strictEqual(p.valor_pago_centavos, 6000);
        assert.strictEqual(p.origem_pagamento, 'efi_paid');
        assert.ok(db.ler(`pagamentos_hoje/c1_2026-12-04_${CICLO}`));
        const cfg = db.ler('config/efi_conciliacao');
        assert.strictEqual(cfg.aplicadas, 1);
        assert.strictEqual(cfg.carnes, 1);
        assert.ok(cfg.ultima_em);
        assert.ok(db.consultas.every(c => c.limite), 'toda consulta com limit');
    });

    test('mesma parcela em duas rodadas: aplicada uma vez so', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO]) });
        const efi = efiFalsa({ 5000: 'paid' });
        await conciliacao.conciliar(db, deps(efi));
        const caixa = JSON.stringify(db.caminhos('pagamentos_hoje').map(c => db.ler(c)));
        const r2 = await conciliacao.conciliar(db, deps(efi));
        assert.strictEqual(r2.aplicadas, 0);
        assert.strictEqual(efi.chamadas.length, 1, 'carne todo aplicado nem consulta a Efi de novo');
        assert.strictEqual(JSON.stringify(db.caminhos('pagamentos_hoje').map(c => db.ler(c))), caixa);
    });

    test('queda antes do commit: nada aplicado, a proxima rodada aplica uma vez', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO]) });
        const efi = efiFalsa({ 5000: 'paid' });
        db.falharProximoCommit = true;
        const r1 = await conciliacao.conciliar(db, deps(efi));
        assert.strictEqual(r1.erros, 1);
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), undefined);
        assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
        assert.ok(!db.ler('efi_carnes/k1').parcelas[0].aplicada_em);
        const r2 = await conciliacao.conciliar(db, deps(efi));
        assert.strictEqual(r2.aplicadas, 1);
        assert.strictEqual(db.ler('clientes/c1').status, 'pago');
    });

    test('cliente bloqueado: historico e parcela aplicada, status intacto', async () => {
        const db = criarFirestoreTx({ 'clientes/c1': { ...CLIENTE, status: 'bloqueado' }, 'efi_carnes/k1': carne([CICLO]) });
        await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'paid' })));
        assert.strictEqual(db.ler('clientes/c1').status, 'bloqueado');
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
    });

    test('adiantado: parcela do ciclo seguinte so entra no historico', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO, SEGUINTE]) });
        await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'waiting', 5001: 'paid' })));
        assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${SEGUINTE}`).status, 'pago');
        assert.strictEqual(db.ler('efi_carnes/k1').parcelas[0].status, 'waiting');
    });

    test('settled depois da baixa manual: nao sobrescreve, parcela marcada', async () => {
        const manual = { status: 'pago', forma_pagamento: 'PIX', pago_em: '2026-12-02T10:00:00.000Z' };
        const db = base({ [`clientes/c1/historico_pagamentos/${CICLO}`]: manual, 'efi_carnes/k1': carne([CICLO]) });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'settled' })));
        assert.strictEqual(r.ja_aplicadas, 1);
        assert.deepStrictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), manual);
        const p = db.ler('efi_carnes/k1').parcelas[0];
        assert.strictEqual(p.resultado_baixa, 'ja_aplicado');
        assert.strictEqual(p.origem_pagamento, 'efi_settled');
    });

    test('SGP ja pagou o mesmo ciclo: alerta de dobro, nada sobrescrito', async () => {
        const histSgp = { status: 'pago', origem: 'sgp', forma_pagamento: 'boleto', sgp_titulos: [1] };
        const db = base({ [`clientes/c1/historico_pagamentos/${CICLO}`]: histSgp, 'efi_carnes/k1': carne([CICLO]) });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'paid' })));
        assert.strictEqual(r.dobro, 1);
        assert.deepStrictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), histSgp);
        assert.strictEqual(db.caminhos('alertas_efi').length, 1);
        assert.strictEqual(db.ler('efi_carnes/k1').parcelas[0].resultado_baixa, 'dobro');
    });

    test('carne substituido com parcela paga: alerta pago_em_dobro (e a baixa vale)', async () => {
        const db = base({ 'efi_carnes/k0': carne([CICLO], { status: 'substituido' }) });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'paid' })));
        assert.strictEqual(r.dobro, 1);
        const alertas = db.caminhos('alertas_efi').map(c => db.ler(c));
        assert.strictEqual(alertas.length, 1);
        assert.strictEqual(alertas[0].tipo, 'pago_em_dobro');
        assert.match(alertas[0].detalhe.motivo, /substituido/);
        assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`).status, 'pago');
    });

    test('doc sem status (gravado antes do campo existir) tambem e conciliado', async () => {
        const doc = carne([CICLO]);
        delete doc.status;
        const db = base({ 'efi_carnes/k1': doc });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'paid' })));
        assert.strictEqual(r.aplicadas, 1);
    });

    test('ciclo_id e competencia em desacordo: nao aplica, conta erro', async () => {
        const doc = carne([CICLO]);
        doc.parcelas[0].competencia = competencia(SEGUINTE);
        const db = base({ 'efi_carnes/k1': doc });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'paid' })));
        assert.strictEqual(r.aplicadas, 0);
        assert.strictEqual(r.erros, 1);
        assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
    });

    test('Efi desligada: nao faz nada', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO]) });
        const efi = efiFalsa({ 5000: 'paid' }, { habilitada: false });
        const r = await conciliacao.conciliar(db, deps(efi));
        assert.deepStrictEqual(r, { pulada: 'efi_desligada' });
        assert.strictEqual(efi.chamadas.length, 0);
        assert.strictEqual(db.ler('config/efi_conciliacao'), undefined);
        assert.deepStrictEqual(await conciliacao.verificarParada(db, deps(efi)), { pulada: 'efi_desligada' });
    });

    test('Efi fora do ar: ultima_em nao anda', async () => {
        const db = base({ 'efi_carnes/k1': carne([CICLO]), 'config/efi_conciliacao': { ultima_em: '2026-01-01T00:00:00.000Z' } });
        const r = await conciliacao.conciliar(db, deps(efiFalsa({}, { falhar: true })));
        assert.strictEqual(r.erros, 1);
        const cfg = db.ler('config/efi_conciliacao');
        assert.strictEqual(cfg.ultima_em, '2026-01-01T00:00:00.000Z');
        assert.ok(cfg.tentativa_em);
    });
});

describe('conciliacao parada', () => {
    const AGORA = new Date('2026-06-15T12:00:00-03:00').getTime();
    const agora = () => AGORA;
    const vencida = () => carne(['06-2026']);
    const efi = efiFalsa({});

    test('parcela vencida e ultima conferencia velha: um alerta, sem duplicar', async () => {
        const db = base({ 'efi_carnes/k1': vencida(), 'config/efi_conciliacao': { ultima_em: new Date(AGORA - 3 * 3600e3).toISOString() } });
        const r1 = await conciliacao.verificarParada(db, deps(efi, { agora }));
        assert.deepStrictEqual(r1, { parada: true, alertaNovo: true });
        const r2 = await conciliacao.verificarParada(db, deps(efi, { agora }));
        assert.deepStrictEqual(r2, { parada: true, alertaNovo: false });
        const alertas = db.caminhos('alertas_efi').map(c => db.ler(c));
        assert.strictEqual(alertas.length, 1);
        assert.strictEqual(alertas[0].tipo, 'conciliacao_parada');
        // Resolvido o alerta, a proxima parada abre outro.
        await db.doc(db.caminhos('alertas_efi')[0]).update({ resolvido: true });
        assert.deepStrictEqual(await conciliacao.verificarParada(db, deps(efi, { agora })), { parada: true, alertaNovo: true });
    });

    test('conferencia recente: sem alerta', async () => {
        const db = base({ 'efi_carnes/k1': vencida(), 'config/efi_conciliacao': { ultima_em: new Date(AGORA - 30 * 60e3).toISOString() } });
        assert.deepStrictEqual(await conciliacao.verificarParada(db, deps(efi, { agora })), { parada: false });
        assert.deepStrictEqual(db.caminhos('alertas_efi'), []);
    });

    test('nada vencido: sem alerta mesmo sem conferencia', async () => {
        const db = base({ 'efi_carnes/k1': carne(['07-2026']) });
        assert.deepStrictEqual(await conciliacao.verificarParada(db, deps(efi, { agora })), { parada: false });
    });
});

describe('sync do SGP pela baixa comum (comportamento de antes)', () => {
    const orig = {};
    const chaves = ['sgpAtivo', 'baixarBaseClientes', 'indexarBase', 'resolverIdentidade', 'listarTitulos'];
    function mock(titulos) {
        for (const k of chaves) orig[k] = sgp[k];
        sgp.sgpAtivo = () => true;
        sgp.baixarBaseClientes = async () => ({});
        sgp.indexarBase = () => ({});
        sgp.resolverIdentidade = (c) => ({ confiavel: true, cpfSgp: c.cpf, cliente: { nome: c.nome }, contrato: { id: c.sgp_contrato, status: 'Ativo' } });
        sgp.listarTitulos = async () => titulos;
    }
    const restaurar = () => { for (const k of chaves) sgp[k] = orig[k]; };
    const titulo = (id, ciclo, extra = {}) => ({
        id, status: 'pago', dataVencimento: vencimento(ciclo), dataPagamento: `${competencia(ciclo)}-08`,
        formaPagamento: 'Boleto', valorPago: 60, usuario_baixa: 'gerencianet', clienteContrato: 10, ...extra,
    });

    test('titulo pago: historico no formato de sempre + status, sem caixa e sem mexer na promessa', async () => {
        mock([titulo(77, CICLO)]);
        try {
            const db = base({ 'bases/1': {}, 'promessas/p1': { cliente_id: 'c1', status: 'pendente' } });
            const r = await sync.sincronizarBaixas(db);
            assert.strictEqual(r.baixados, 1);
            const h = db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
            assert.deepStrictEqual(Object.keys(h).sort(), ['data_vencimento', 'forma_pagamento', 'origem', 'pago_em', 'referencia',
                'sgp_titulos', 'sgp_usuario_baixa', 'sincronizado_em', 'status', 'valor_pago'].sort());
            assert.strictEqual(h.forma_pagamento, 'boleto');
            assert.strictEqual(h.valor_pago, 60);
            assert.strictEqual(h.pago_em, `${competencia(CICLO)}-08T12:00:00.000Z`);
            assert.deepStrictEqual(h.sgp_titulos, [77]);
            const c = db.ler('clientes/c1');
            assert.strictEqual(c.status, 'pago');
            assert.strictEqual(c.sgp_contrato, 10);
            assert.ok(c.sgp_sync_em);
            assert.deepStrictEqual(db.caminhos('pagamentos_hoje'), []);
            assert.strictEqual(db.ler('promessas/p1').status, 'pendente');
        } finally { restaurar(); }
    });

    test('segundo titulo no mesmo ciclo acumula; baixa manual e sobrescrita (eco do liquidarNoSgp)', async () => {
        mock([titulo(77, CICLO), titulo(78, CICLO)]);
        try {
            const db = base({ 'bases/1': {}, [`clientes/c1/historico_pagamentos/${CICLO}`]: { status: 'pago', forma_pagamento: 'Dinheiro', sgp_titulos: [77] } });
            await sync.sincronizarBaixas(db);
            const h = db.ler(`clientes/c1/historico_pagamentos/${CICLO}`);
            assert.deepStrictEqual(h.sgp_titulos, [77, 78]);
            assert.strictEqual(h.forma_pagamento, 'boleto');
            assert.deepStrictEqual(db.caminhos('alertas_efi'), []);
        } finally { restaurar(); }
    });

    test('titulo do ciclo seguinte (adiantado, caso Karen): so historico', async () => {
        mock([titulo(80, SEGUINTE)]);
        try {
            const db = base({ 'bases/1': {} });
            await sync.sincronizarBaixas(db);
            assert.strictEqual(db.ler(`clientes/c1/historico_pagamentos/${SEGUINTE}`).status, 'pago');
            assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
        } finally { restaurar(); }
    });

    test('ciclo ja pago pela Efi: SGP vira alerta de dobro, nada sobrescrito', async () => {
        mock([titulo(77, CICLO)]);
        try {
            const histEfi = { status: 'pago', origem: 'efi', pagamento_ref: '5000', forma_pagamento: 'efi_boleto' };
            const db = base({ 'bases/1': {}, [`clientes/c1/historico_pagamentos/${CICLO}`]: histEfi });
            const r = await sync.sincronizarBaixas(db);
            assert.strictEqual(r.baixados, 0);
            assert.deepStrictEqual(db.ler(`clientes/c1/historico_pagamentos/${CICLO}`), histEfi);
            assert.strictEqual(db.caminhos('alertas_efi').length, 1);
        } finally { restaurar(); }
    });
});

describe('#55 parcela cancelada por nos (cancelado_*)', () => {
    test('conciliacao nao reabre cancelado_* com status da Efi que nao seja canceled', async () => {
        const c = carne([CICLO, SEGUINTE]);
        c.parcelas[1].status = 'cancelado_substituicao';
        const db = base({ 'efi_carnes/k1': c });
        await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'waiting', 5001: 'waiting' })));
        assert.strictEqual(db.ler('efi_carnes/k1').parcelas[1].status, 'cancelado_substituicao');
    });

    test('Efi dizendo canceled substitui a marca local', async () => {
        const c = carne([CICLO, SEGUINTE]);
        c.parcelas[1].status = 'cancelado_cliente';
        const db = base({ 'efi_carnes/k1': c });
        await conciliacao.conciliar(db, deps(efiFalsa({ 5000: 'waiting', 5001: 'canceled' })));
        assert.strictEqual(db.ler('efi_carnes/k1').parcelas[1].status, 'canceled');
    });

    test('parcelaAberta (baixa manual e boas-vindas) trata cancelado_* como fechada', () => {
        const { parcelaAberta: abertaBaixa } = require('../services/baixaManual');
        const { parcelaAberta: abertaBV } = require('../services/efi/boasVindasEfi');
        for (const f of [abertaBaixa, abertaBV]) {
            assert.strictEqual(f({ status: 'cancelado_substituicao' }), false);
            assert.strictEqual(f({ status: 'cancelado_cliente' }), false);
            assert.strictEqual(f({ status: 'cancelado_pago_no_antigo' }), false);
            assert.strictEqual(f({ status: 'waiting' }), true);
        }
    });
});
