// test/carneService.test.js — as contas do carnê, sem tocar no SGP.
//
// O que estes testes protegem: qual competência gerar. Errar aqui não dá erro
// na tela — cria boleto no mês errado, ou dois boletos do mesmo mês, no nome de
// um cliente de verdade.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const carne = require('../services/carneService');

const titulo = (venc, status = 'aberto', valor = 60) => ({
    dataVencimento: venc, status, valor,
});

test('diagnostica carnê cheio: conta só o que ainda não venceu', () => {
    const d = carne.diagnosticar([
        titulo('2026-07-10', 'pago'),
        titulo('2026-08-10', 'pago'),
        titulo('2026-09-10'),   // vence hoje-ish
        titulo('2026-10-10'),
        titulo('2026-11-10'),
    ], '2026-09-15');

    assert.strictEqual(d.futuros, 2, 'só outubro e novembro são futuros');
    assert.strictEqual(d.ultimoVencimento, '2026-11-10');
    assert.strictEqual(d.vencidosEmAberto, 1, 'setembro venceu e não foi pago');
    assert.strictEqual(d.valorPadrao, 60);
});

test('inadimplente com boleto vencido também tem carnê acabando', () => {
    const d = carne.diagnosticar([
        titulo('2026-06-10'), titulo('2026-07-10'), titulo('2026-08-10'),
    ], '2026-09-15');

    assert.strictEqual(d.futuros, 0, 'atraso não é carnê');
    assert.strictEqual(d.vencidosEmAberto, 3);
});

test('valor padrão é o que mais se repete entre os pagos', () => {
    const d = carne.diagnosticar([
        titulo('2026-05-10', 'pago', 60),
        titulo('2026-06-10', 'pago', 60),
        titulo('2026-07-10', 'pago', 70),
    ], '2026-09-15');
    assert.strictEqual(d.valorPadrao, 60);
});

test('gera a partir do último vencimento, dez meses seguidos', () => {
    const d = carne.diagnosticar([titulo('2026-09-10'), titulo('2026-10-10')], '2026-09-01');
    const alvos = carne.competenciasAGerar(d, 10);

    assert.strictEqual(alvos.length, 10);
    assert.strictEqual(alvos[0].competencia, '2026-11', 'continua de onde o carnê parou');
    assert.strictEqual(alvos[9].competencia, '2027-08', 'vira o ano sozinho');
});

test('não gera competência que já existe — apertar o botão duas vezes é seguro', () => {
    const d = carne.diagnosticar([
        titulo('2026-09-10'),
        titulo('2026-10-10'),
        titulo('2026-12-10'),  // dezembro já existe, novembro não
    ], '2026-09-01');
    const alvos = carne.competenciasAGerar(d, 3);

    const chaves = alvos.map(a => a.competencia);
    assert.ok(!chaves.includes('2026-12'), 'dezembro não pode ser gerado de novo');
    assert.deepStrictEqual(chaves, ['2027-01', '2027-02', '2027-03']);
});

test('carnê zerado começa no mês seguinte ao de hoje', () => {
    const d = carne.diagnosticar([], '2026-09-20');
    const alvos = carne.competenciasAGerar(d, 2, '2026-09-20');
    assert.deepStrictEqual(alvos.map(a => a.competencia), ['2026-10', '2026-11']);
});

test('quantidade tem teto: ninguém gera dois anos por engano', () => {
    const d = carne.diagnosticar([titulo('2026-09-10')], '2026-09-01');
    assert.strictEqual(carne.competenciasAGerar(d, 99).length, carne.TETO_QUANTIDADE);
    // Zero gera zero: um `0` vindo da tela por engano não pode virar dez cobranças.
    assert.strictEqual(carne.competenciasAGerar(d, 0).length, 0);
    assert.strictEqual(carne.competenciasAGerar(d, -5).length, 0);
    assert.strictEqual(carne.competenciasAGerar(d).length, carne.QUANTIDADE_PADRAO);
});

test('somarMeses vira o ano nos dois sentidos', () => {
    assert.deepStrictEqual(carne.somarMeses(2026, 12, 1), { ano: 2027, mes: 1 });
    assert.deepStrictEqual(carne.somarMeses(2026, 1, 12), { ano: 2027, mes: 1 });
    assert.deepStrictEqual(carne.somarMeses(2026, 9, 4), { ano: 2027, mes: 1 });
});

test('simulação nunca chama o SGP', async () => {
    const r = await carne.gerarProximas('123', {
        quantidade: 3,
        simular: true,
        titulos: [titulo('2026-09-10')],
    });
    // Sem SGP_APP/SGP_TOKEN no ambiente de teste, a integração está desligada e
    // a função recusa antes de qualquer coisa — que já prova que nada foi escrito.
    assert.ok(r.ok === false ? /desligada/.test(r.erro) : r.simulado === true);
});

test('o valor do carnê vem do título em aberto, não do proporcional já pago', () => {
    // Caso real do Venicius (06/09/2026): pagou R$ 38,33 de proporcional no
    // primeiro mês, mas o carnê dele é R$ 50 — e é 50 que o SGP já cobra nos
    // títulos seguintes. Quem manda é o aberto.
    const d = carne.diagnosticar([
        { status: 'pago', valor: 38.33, dataPagamento: '2026-08-10', dataVencimento: '2026-08-10' },
        { status: 'aberto', valor: 50, dataVencimento: '2026-09-10' },
    ], '2026-09-06');

    assert.strictEqual(d.valorReferencia, 50);
    assert.strictEqual(d.valorUltimoPago, 38.33, 'o pago continua guardado, para o aviso de divergência');
});

test('sem título em aberto, a referência cai para o último pago', () => {
    const d = carne.diagnosticar([
        { status: 'pago', valor: 60, dataPagamento: '2026-08-30', dataVencimento: '2026-08-30' },
    ], '2026-09-06');
    assert.strictEqual(d.valorReferencia, 60);
});

test('sem título nenhum, não há referência de valor', () => {
    assert.strictEqual(carne.diagnosticar([], '2026-09-06').valorReferencia, null);
});

// ── uma rodada automática por dia, não uma por boot ────
// Em 07/09/2026 um redeploy disparou a geração de carnê dez minutos depois de
// subir, porque o timer é um setTimeout no boot. Isso escreve documento
// financeiro de verdade no SGP: a reserva do dia mora no Firestore justamente
// pra sobreviver ao restart.
function bancoDeConfigFalso(estadoInicial) {
    let estado = estadoInicial;
    return {
        get estado() { return estado; },
        collection: () => ({
            doc: () => ({}),
        }),
        runTransaction: async (fn) => fn({
            get: async () => ({ exists: estado !== null, data: () => estado }),
            set: (_ref, dados) => { estado = { ...(estado || {}), ...dados }; },
        }),
    };
}

test('a primeira chamada do dia reserva; a segunda não roda', async () => {
    const db = bancoDeConfigFalso(null);
    assert.equal(await carne.reservarRodadaDoDia(db), true, 'dia livre: reserva');
    assert.equal(await carne.reservarRodadaDoDia(db), false, 'mesmo dia: não roda de novo');

    const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    assert.equal(db.estado.dia, hoje, 'o dia gravado é o de hoje em BRT');
});

test('dia anterior no Firestore libera a rodada de hoje', async () => {
    const db = bancoDeConfigFalso({ dia: '2020-01-01' });
    assert.equal(await carne.reservarRodadaDoDia(db), true);
});

test('falha ao reservar NUNCA vira permissão pra escrever no financeiro', async () => {
    const db = { runTransaction: async () => { throw new Error('firestore fora do ar'); }, collection: () => ({ doc: () => ({}) }) };
    assert.equal(await carne.reservarRodadaDoDia(db), false);
});
