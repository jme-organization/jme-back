// test/cadastroValores.test.js — dinheiro do contrato, planos e reajuste em lote (fatia A4)
//
// Prova (plano cliente-e-contrato, fatia A4):
//   - valorDoContrato: tabela, diferenciado, acrescimo/desconto fixo e temporario,
//     isencao parcial/total, piso 0; sem retroativo; remover encerra o que ja valeu;
//   - bloco de dinheiro: versao/chave/motivo, lista de cobranca com o valor efetivo,
//     carne Efi ativo = marca + oferta troca_preco (valor constante) ou
//     revisar_carne_manual (valor variavel), "Aplicar no SGP" valor/excecoes;
//   - planos: campos novos e politica validada; preco novo NAO muda contrato,
//     conta os contratos e aponta o lote; versao do plano;
//   - reajuste: simular filtra e pula com motivo; aplicar so os ids enviados, uma
//     transacao por contrato, versao/valor mudado = recusado sem parar o resto,
//     mesma chave = mesmo relatorio, so acesso total.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const V = require('../services/cadastro/valores');
const E = require('../services/cadastro/edicao');
const R = require('../services/cadastro/reajuste');
const P = require('../services/efi/planos');

const AGORA = Date.parse('2026-12-06T15:00:00Z');
const COMP = V.competenciaAtual({ vencimento_dia: 10 }, AGORA);
const PROX = (n) => V.somarCompetencia(COMP, n);
const ATOR = { id: 'u1', nome: 'Dono' };

function base() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        planos: {
            p1: { nome: 'Fibra 300', tipo: 'fibra', valor_centavos: 9990, ativo: true, origem_sgp_id: '1', versao: 1 },
            p2: { nome: 'Fibra 500', tipo: 'fibra', valor_centavos: 12990, ativo: true, origem_sgp_id: '2' },
        },
        cad_contratos: {
            100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100', plano_id: 'p1', plano_nome: 'Fibra 300', valor_centavos: 9990, vencimento_dia: 10, cobranca_cliente_id: 'c100', autoridade_rede: 'sgp' },
            300: { cliente_id: '30', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', sgp_contrato_id: null, plano_id: 'p1', plano_nome: 'Fibra 300', valor_centavos: 9990, vencimento_dia: 10, cobranca_cliente_id: 'c300' },
            400: { cliente_id: '40', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '400', plano_id: 'p1', valor_centavos: 9990, valor_diferenciado_centavos: 8000, vencimento_dia: 10 },
            500: { cliente_id: '50', pop_id: '1', status: 'suspenso', versao: 2, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '500', plano_id: 'p1', valor_centavos: 8990, vencimento_dia: 10, cobranca_cliente_id: 'c500' },
            200: { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp', sgp_contrato_id: '200', plano_id: 'p1', valor_centavos: 9990 },
            600: { cliente_id: '60', pop_id: '1', status: 'cancelado', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', plano_id: 'p1', valor_centavos: 9990 },
            700: { cliente_id: '70', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '700', plano_id: 'p2', valor_centavos: 12990, vencimento_dia: 10 },
        },
        clientes: {
            c100: { nome: 'Ana', dia_vencimento: 10, status: 'pago', plano: 'Fibra 300', valor_centavos: 9990, contrato_id: '100' },
            c300: { nome: 'Carla', dia_vencimento: 10, status: 'pendente', plano: 'Fibra 300', valor_centavos: 9990, contrato_id: '300' },
            c500: { nome: 'Edu', dia_vencimento: 10, status: 'bloqueado', plano: 'Fibra 300', valor_centavos: 8990, contrato_id: '500' },
        },
        efi_carnes: {
            k1: { cliente_id: 'c300', status: 'ativo', parcelas: [{ parcela: 1, vencimento: '2027-01-10', status: 'waiting' }, { parcela: 2, vencimento: '2027-02-10', status: 'waiting' }] },
        },
    };
}

function montar(extra = {}, agora = AGORA) {
    const db = criarFirestoreFalso({ ...base(), ...extra }, { exigirLimit: true });
    return { db, ed: E.criarEdicao({ db, agora: () => agora }), rj: R.criarReajuste({ db, agora: () => agora }) };
}
/** Revisao do PR #81, item 7: aplicar responde ja (202); o relatorio sai quando o lote termina. */
async function aplicarTudo(rj, corpo, ator = ATOR) {
    const r = await rj.aplicar(corpo, ator, { acessoTotal: true });
    await rj.esperar(r.lote_id);
    return { resposta: r, ...(await rj.ler(r.lote_id, { acessoTotal: true })).relatorio };
}
async function erro(p) {
    try { await p; } catch (e) { return e; }
    assert.fail('deveria ter lancado');
}

describe('valorDoContrato (regra pura)', () => {
    const c = { valor_centavos: 10000 };
    test('tabela, diferenciado, acrescimo/desconto fixo e temporario, piso 0', () => {
        assert.strictEqual(V.valorDoContrato(c, COMP).efetivo_centavos, 10000);
        assert.strictEqual(V.valorDoContrato({ ...c, valor_diferenciado_centavos: 7000 }, COMP).efetivo_centavos, 7000);
        const ajustes = [
            { id: 'a', tipo: 'desconto', valor_centavos: 1500, inicio: COMP, fim: PROX(2) },
            { id: 'b', tipo: 'acrescimo', valor_centavos: 500, inicio: PROX(1), fim: null },
        ];
        assert.strictEqual(V.valorDoContrato({ ...c, ajustes }, COMP).efetivo_centavos, 8500);
        assert.strictEqual(V.valorDoContrato({ ...c, ajustes }, PROX(1)).efetivo_centavos, 9000);
        assert.strictEqual(V.valorDoContrato({ ...c, ajustes }, PROX(3)).efetivo_centavos, 10500, 'temporario acabou, fixo segue');
        assert.strictEqual(V.valorDoContrato({ ...c, ajustes: [{ tipo: 'desconto', valor_centavos: 99999, inicio: COMP }] }, COMP).efetivo_centavos, 0);
        assert.strictEqual(V.valorDoContrato({}, COMP).efetivo_centavos, null);
    });

    test('isencao parcial e total, so dentro do periodo; serie e valor constante', () => {
        const isencao = { percentual: 50, motivo: 'cortesia', inicio: COMP, fim: PROX(1) };
        assert.strictEqual(V.valorDoContrato({ ...c, isencao }, COMP).efetivo_centavos, 5000);
        assert.strictEqual(V.valorDoContrato({ ...c, isencao: { ...isencao, percentual: 100 } }, COMP).efetivo_centavos, 0);
        assert.strictEqual(V.valorDoContrato({ ...c, isencao }, PROX(2)).efetivo_centavos, 10000);
        assert.strictEqual(V.valorConstante({ ...c, isencao }, COMP), false);
        assert.strictEqual(V.valorConstante({ ...c, valor_diferenciado_centavos: 7000 }, COMP), true);
        assert.deepStrictEqual(V.serie({ ...c, isencao }, COMP, 3).map((x) => x.efetivo_centavos), [5000, 5000, 10000]);
    });

    test('pedidos: sem retroativo; remover encerra o que ja valeu e apaga o que nunca valeu; isencao max 24', () => {
        const atual = { ajustes: [{ id: 'velho', tipo: 'desconto', valor_centavos: 100, inicio: PROX(-2), fim: null }, { id: 'futuro', tipo: 'desconto', valor_centavos: 100, inicio: PROX(2), fim: null }] };
        const r = V.aplicarPedidos(atual, { ajustes_remover: ['velho', 'futuro'] }, COMP, () => 'x');
        assert.deepStrictEqual(r.erros, []);
        // Revisao do PR #81, item 8: o encerrado vai para o historico (fora da lista ativa).
        assert.deepStrictEqual(r.ajustes, []);
        assert.deepStrictEqual(r.ajustes_historico, [{ ...atual.ajustes[0], fim: PROX(-1), encerrado: true }]);
        assert.strictEqual(V.valorDoContrato({ valor_centavos: 1000, ...r }, PROX(-1)).efetivo_centavos, 900, 'competencia passada ainda ve o ajuste');
        const ret = V.aplicarPedidos({}, { ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 100, inicio: PROX(-1), motivo: 'x' }] }, COMP, () => 'x');
        assert.strictEqual(ret.erros[0].codigo, 'retroativo');
        const longa = V.aplicarPedidos({}, { isencao: { percentual: 10, motivo: 'abc', inicio: null, fim: PROX(24) } }, COMP, () => 'x');
        assert.ok(longa.erros.some((e) => e.campo === 'isencao.fim'));
        const fim = V.aplicarPedidos({ isencao: { percentual: 10, inicio: PROX(-3), fim: PROX(3) } }, { isencao: null }, COMP, () => 'x');
        assert.strictEqual(fim.isencao, null);
        // Revisao do PR #81, item 9: a isencao que valeu fica em isencoes_historico e conta no passado.
        assert.deepStrictEqual(fim.isencoes_historico, [{ percentual: 10, inicio: PROX(-3), fim: PROX(-1), encerrada: true }]);
        assert.strictEqual(V.valorDoContrato({ valor_centavos: 1000, ...fim }, PROX(-2)).efetivo_centavos, 900);
        assert.strictEqual(V.valorDoContrato({ valor_centavos: 1000, ...fim }, COMP).efetivo_centavos, 1000);
        const troca = V.aplicarPedidos({ isencao: { percentual: 10, inicio: PROX(-1), fim: PROX(3) } }, { isencao: { percentual: 20, motivo: 'abc', fim: PROX(2) } }, COMP, () => 'x');
        assert.strictEqual(troca.isencao.percentual, 20);
        assert.strictEqual(troca.isencoes_historico[0].substituida, true);
        // Item 8: o limite conta so vigentes/futuros; 20 encerrados nao barram um novo.
        const velhos = Array.from({ length: 20 }, (_, i) => ({ id: `v${i}`, tipo: 'desconto', valor_centavos: 1, inicio: PROX(-5), fim: PROX(-2) }));
        const mais = V.aplicarPedidos({ ajustes: velhos }, { ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 5, motivo: 'abc' }] }, COMP, () => 'novo');
        assert.deepStrictEqual(mais.erros, []);
        assert.deepStrictEqual(mais.ajustes.map((a) => a.id), ['novo']);
        assert.strictEqual(mais.ajustes_historico.length, 20);
        const inexistente = V.aplicarPedidos({}, { ajustes_remover: ['nao'] }, COMP, () => 'x');
        assert.strictEqual(inexistente.erros[0].codigo, 'ajuste_inexistente');
    });
});

describe('bloco de dinheiro do contrato (A4)', () => {
    test('valor diferenciado: motivo obrigatorio; versao sobe; lista recebe o efetivo; Aplicar no SGP valor', async () => {
        const { db, ed } = montar();
        const sem = await erro(ed.editarFinanceiro('100', { chave: 'dif-00001', versao: 1, valor_diferenciado_centavos: 8500 }, ATOR));
        assert.strictEqual(sem.status, 400);
        assert.strictEqual(sem.corpo.codigo, 'motivo_obrigatorio');
        const r = await ed.editarFinanceiro('100', { chave: 'dif-00001', versao: 1, valor_diferenciado_centavos: 8500, motivo: 'cliente antigo' }, ATOR);
        assert.strictEqual(r.versao, 2);
        assert.deepStrictEqual(r.mudou, [{ campo: 'valor_diferenciado_centavos', antes: null, depois: 8500 }]);
        assert.strictEqual(r.valores.depois.efetivo_centavos, 8500);
        assert.strictEqual(r.motivo, 'cliente antigo');
        assert.strictEqual(db._doc('cad_contratos', '100').valor_diferenciado_centavos, 8500);
        assert.strictEqual(db._doc('cad_contratos', '100').valor_centavos, 9990, 'tabela fica');
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 8500);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pago', 'status nunca muda pelo valor');
        const item = db._doc('pendencias_sgp', '100-valor');
        assert.strictEqual(item.campos.valor_mensal_centavos, 8500);
        assert.match(item.descricao, /valor diferenciado R\$ 85,00/);
        assert.match(item.descricao, /Nao gerar boleto pelo SGP/);
        const eds = db._docs('cad_edicoes').map(([, d]) => d);
        assert.strictEqual(eds.length, 1);
        // Mesma chave = mesma resposta; outra chave com versao velha = 409.
        const rep = await ed.editarFinanceiro('100', { chave: 'dif-00001', versao: 1, valor_diferenciado_centavos: 8500, motivo: 'cliente antigo' }, ATOR);
        assert.strictEqual(rep.repetido, true);
        const outro = await erro(ed.editarFinanceiro('100', { chave: 'dif-00001', versao: 1, valor_diferenciado_centavos: 8000, motivo: 'cliente antigo' }, ATOR));
        assert.strictEqual(outro.corpo.codigo, 'chave_reusada');
        const velha = await erro(ed.editarFinanceiro('100', { chave: 'dif-00002', versao: 1, valor_diferenciado_centavos: null, motivo: 'volta' }, ATOR));
        assert.strictEqual(velha.corpo.codigo, 'versao');
        const volta = await ed.editarFinanceiro('100', { chave: 'dif-00003', versao: 2, valor_diferenciado_centavos: null, motivo: 'volta ao de tabela' }, ATOR);
        assert.strictEqual(volta.valores.depois.efetivo_centavos, 9990);
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 9990);
    });

    test('plano e valor juntos = 400; contrato do socio = 409; cancelado = 409', async () => {
        const { ed } = montar();
        const e = await erro(ed.editarFinanceiro('100', { chave: 'pv-000001', versao: 1, plano_id: 'p2', valor_centavos: 5000, motivo: 'abc' }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'plano_e_valor');
        assert.strictEqual((await erro(ed.editarFinanceiro('200', { chave: 'pv-000002', versao: 1, nao_suspende_auto: true }, ATOR))).corpo.codigo, 'registro_do_sgp');
        assert.strictEqual((await erro(ed.editarFinanceiro('600', { chave: 'pv-000003', versao: 1, nao_suspende_auto: true }, ATOR))).corpo.codigo, 'contrato_cancelado');
    });

    test('reajuste caso a caso (valor de tabela) e plano com diferenciado avisa', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('500', { chave: 'caso-0001', versao: 2, valor_centavos: 9990, motivo: 'reajuste anual' }, ATOR);
        assert.deepStrictEqual(r.mudou, [{ campo: 'valor_centavos', antes: 8990, depois: 9990 }]);
        assert.strictEqual(db._doc('clientes', 'c500').valor_centavos, 9990);
        assert.ok(db._doc('pendencias_sgp', '500-valor'));
        const p = await ed.editarFinanceiro('400', { chave: 'caso-0002', versao: 1, plano_id: 'p2' }, ATOR);
        assert.ok(p.avisos.some((a) => a.startsWith('valor_diferenciado_mantido')));
        assert.strictEqual(p.valores.depois.efetivo_centavos, 8000, 'diferenciado continua valendo');
    });

    test('desconto temporario: lista com o valor do mes; valores variam; remover depois encerra', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('100', {
            chave: 'temp-0001', versao: 1,
            ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 1000, fim: PROX(2), motivo: 'queda de rede em novembro' }],
        }, ATOR);
        const k = db._doc('cad_contratos', '100');
        assert.strictEqual(k.ajustes.length, 1);
        assert.strictEqual(k.ajustes[0].inicio, COMP, 'sem inicio = competencia atual');
        assert.match(k.ajustes[0].id, /^aj[0-9a-f]{12}$/);
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 8990);
        assert.strictEqual(r.valores.constante, false);
        assert.deepStrictEqual(r.valores.proximos.slice(0, 4).map((x) => x.efetivo_centavos), [8990, 8990, 8990, 9990]);
        assert.match(db._doc('pendencias_sgp', '100-valor').descricao, new RegExp(`desconto R\\$ 10,00 de ${COMP} ate ${PROX(2)}`));
        assert.strictEqual(k.valores_recalcular_em, PROX(3), 'o timer reprojeta quando o desconto acaba');
        // Um mes e pouco depois: remover encerra (ja valeu), nao apaga.
        const depois = E.criarEdicao({ db, agora: () => AGORA + 35 * 86400000 });
        const comp2 = V.competenciaAtual({ vencimento_dia: 10 }, AGORA + 35 * 86400000);
        await depois.editarFinanceiro('100', { chave: 'temp-0002', versao: 2, ajustes_remover: [k.ajustes[0].id] }, ATOR);
        const k2 = db._doc('cad_contratos', '100');
        assert.deepStrictEqual(k2.ajustes, []);
        assert.strictEqual(k2.ajustes_historico[0].fim, V.somarCompetencia(comp2, -1));
        assert.strictEqual(k2.ajustes_historico[0].encerrado, true);
        assert.strictEqual(k2.valores_recalcular_em, null);
    });

    test('retroativo e isencao sem fim = 400', async () => {
        const { ed } = montar();
        const ret = await erro(ed.editarFinanceiro('100', { chave: 'ret-00001', versao: 1, ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 100, inicio: PROX(-1), motivo: 'abc' }] }, ATOR));
        assert.strictEqual(ret.corpo.codigo, 'retroativo');
        const semFim = await erro(ed.editarFinanceiro('100', { chave: 'ise-00001', versao: 1, isencao: { percentual: 100, motivo: 'abc' } }, ATOR));
        assert.ok(semFim.corpo.erros.some((x) => x.campo === 'isencao.fim'));
    });

    test('isencao total: mes vencido pede confirmar_retroativo; meses isentos no historico, pago fica, status do ciclo segue; encerrar apaga so a marca dela', async () => {
        const CICLO = V.docIdDaCompetencia(COMP);
        const { db, ed } = montar({
            'clientes/c300/historico_pagamentos': { [V.docIdDaCompetencia(PROX(2))]: { status: 'pago' } },
        });
        const corpo = { chave: 'ise-00002', versao: 1, isencao: { percentual: 100, motivo: 'obra na rua', fim: PROX(3) } };
        // Revisao 2 do PR #81, item 2: o inicio padrao e o mes em aberto da lista (o ciclo
        // de status, ja vencido em 06/12 para o dia 10): sem confirmar = 409.
        const v = await erro(ed.editarFinanceiro('300', corpo, ATOR));
        assert.strictEqual(v.corpo.codigo, 'confirmar_isencao_mes_vencido');
        assert.deepStrictEqual(v.corpo.meses, [COMP]);
        const r = await ed.editarFinanceiro('300', { ...corpo, confirmar_retroativo: true }, ATOR);
        assert.strictEqual(db._doc('cad_contratos', '300').isencao.inicio, COMP);
        assert.deepStrictEqual(r.isencao_total.marcadas, [COMP, PROX(1), PROX(3)]);
        assert.deepStrictEqual(r.isencao_total.puladas, [{ competencia: PROX(2), status: 'pago' }]);
        const h = (k) => db._doc('clientes/c300/historico_pagamentos', V.docIdDaCompetencia(k));
        assert.deepStrictEqual([h(COMP).status, h(COMP).origem, h(COMP).contrato_id], ['isento', 'isencao_contrato', '300']);
        assert.strictEqual(h(PROX(2)).origem, undefined, 'pago nunca e mexido');
        assert.strictEqual(db._doc('clientes', 'c300').status, 'isento', `ciclo ${CICLO} dentro da isencao: status + historico juntos`);
        assert.strictEqual(db._doc('cad_contratos', '300').isencao_status_em, PROX(4), 'o timer devolve o status quando a isencao acaba');
        // Carne ativo: so OFERTA de cancelar as parcelas DESSES meses (filtro competencias).
        assert.strictEqual(r.isencao_total.carne.oferta, 'cancelar_parcelas_isentas');
        assert.deepStrictEqual(r.isencao_total.carne.cancelar.corpo, { competencias: [COMP, PROX(1), PROX(3)], motivo: 'isencao', confirmar: true });
        assert.strictEqual(db._doc('efi_carnes', 'k1').status, 'ativo');
        // Encerrar no mesmo mes (nunca valeu de fato): marcas desta isencao saem; status volta.
        const e = await ed.editarFinanceiro('300', { chave: 'ise-00003', versao: 2, isencao: null }, ATOR);
        assert.deepStrictEqual(e.isencao_total.removidas, [COMP, PROX(1), PROX(3)]);
        assert.strictEqual(h(COMP), undefined);
        assert.strictEqual(h(PROX(2)).status, 'pago');
        assert.strictEqual(db._doc('clientes', 'c300').status, 'pendente');
    });

    test('isencao total com mes do ciclo pago: comeca no mes seguinte (sem vencido); status fica', async () => {
        const { db, ed } = montar({ 'clientes/c100/historico_pagamentos': { [V.docIdDaCompetencia(COMP)]: { status: 'pago' } } });
        const r = await ed.editarFinanceiro('100', { chave: 'ise-00004', versao: 1, isencao: { percentual: 100, motivo: 'obra na rua', fim: PROX(1) } }, ATOR);
        assert.deepStrictEqual(r.isencao_total.marcadas, [PROX(1)]);
        assert.strictEqual(r.isencao_total.carne, undefined);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pago');
        assert.strictEqual(db._doc('cad_contratos', '100').isencao_status_em, PROX(1), 'status acerta quando o mes vira o ciclo');
    });

    test('isencao total com ligacao em revisao ou registro de outro contrato = 409 cobranca_em_revisao (item 3)', async () => {
        const { db, ed } = montar();
        await db.collection('cad_contratos').doc('100').update({ cobranca_ligacao_em_revisao: { motivo: 'conflito' } });
        const e = await erro(ed.editarFinanceiro('100', { chave: 'rev-00001', versao: 1, isencao: { percentual: 100, motivo: 'abc', fim: PROX(1) } }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'cobranca_em_revisao');
        await db.collection('clientes').doc('c500').update({ contrato_id: '999' });
        const o = await erro(ed.editarFinanceiro('500', { chave: 'rev-00002', versao: 2, isencao: { percentual: 100, motivo: 'abc', fim: PROX(1) } }, ATOR));
        assert.strictEqual(o.corpo.codigo, 'cobranca_em_revisao');
        // Isencao parcial nao marca historico: segue (so muda valor).
        const p = await ed.editarFinanceiro('500', { chave: 'rev-00003', versao: 2, isencao: { percentual: 50, motivo: 'abc', fim: PROX(1) }, confirmar_retroativo: true }, ATOR);
        assert.strictEqual(p.isencao_total, undefined);
    });

    test('dia da lista manda nas marcas; dia pendente do carne diferente vira aviso (item 6)', async () => {
        const { db, ed } = montar();
        await db.collection('cad_contratos').doc('100').update({ vencimento_pendente_carne: { dia: 20, desde: 'x' } });
        const r = await ed.editarFinanceiro('100', { chave: 'dia-00001', versao: 1, isencao: { percentual: 100, motivo: 'abc', inicio: PROX(1), fim: PROX(1) } }, ATOR);
        assert.ok(r.avisos.some((a) => a.startsWith('isencao_pelo_dia_da_lista')));
        assert.ok(db._doc('clientes/c100/historico_pagamentos', V.docIdDaCompetencia(PROX(1))));
    });

    test('valor zero constante com carne (item 3): oferta manual, nunca valor_pendente_carne {0}', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('300', { chave: 'zero-0001', versao: 1, ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 9990, motivo: 'permuta' }] }, ATOR);
        assert.strictEqual(r.valores.depois.efetivo_centavos, 0);
        assert.strictEqual(r.carne.oferta, 'revisar_carne_manual');
        assert.ok(r.carne.cancelar_parcelas.cancelar.rota.endsWith('/cancelar-parcelas'));
        assert.strictEqual(db._doc('cad_contratos', '300').valor_pendente_carne, undefined);
    });

    test('troca de plano com valor variavel e carne (item 4): a previa manual leva o plano; a substituicao fecha a marca', async () => {
        const { db, ed } = montar();
        await ed.editarFinanceiro('300', { chave: 'pvar-0001', versao: 1, ajustes_adicionar: [{ tipo: 'desconto', valor_centavos: 500, fim: PROX(1), motivo: 'cortesia' }] }, ATOR);
        const r = await ed.editarFinanceiro('300', { chave: 'pvar-0002', versao: 2, plano_id: 'p2' }, ATOR);
        assert.strictEqual(r.carne.oferta, 'revisar_carne_manual');
        assert.deepStrictEqual(r.carne.simular[0].corpo, { motivo: 'troca_plano', cliente_id: 'c300', plano_id: 'p2' });
        assert.strictEqual(db._doc('cad_contratos', '300').plano_pendente_carne.plano_id, 'p2');
        const { criarSubstituicao } = require('../services/efi/substituicao');
        const f = await criarSubstituicao({ db, efi: {}, fluxo: {}, agora: () => AGORA }).fecharPendentesDoCadastro('c300', { plano_id: 'p2' });
        assert.deepStrictEqual(f[0].campos, ['plano_pendente_carne']);
    });

    test('valor/excecoes nunca entram no item "criar login" (item 5): itens proprios', async () => {
        const { db, ed } = montar({ pendencias_sgp: { '300-login': { contrato_id: '300', tipo: 'login', estado: 'aberta', campos: { login: 'carla' }, descricao: 'Criar no SGP' } } });
        const r = await ed.editarFinanceiro('300', { chave: 'sep-00001', versao: 1, nao_suspende_auto: true, valor_diferenciado_centavos: 7000, motivo: 'combinado' }, ATOR);
        assert.deepStrictEqual(db._doc('pendencias_sgp', '300-login').campos, { login: 'carla' }, 'login intacto');
        assert.strictEqual(db._doc('pendencias_sgp', '300-valor').campos.valor_mensal_centavos, 7000);
        assert.strictEqual(db._doc('pendencias_sgp', '300-excecoes').campos.nao_suspende_auto, true);
        assert.deepStrictEqual(r.aplicar_no_sgp.map((x) => x.tipo).sort(), ['excecoes', 'valor']);
    });

    test('carne Efi ativo, valor constante: marca valor_pendente_carne + oferta troca_preco; substituicao fecha', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('300', { chave: 'carne-001', versao: 1, valor_diferenciado_centavos: 7990, motivo: 'combinado' }, ATOR);
        assert.strictEqual(r.carne.oferta, 'substituir_carne');
        assert.strictEqual(r.carne.motivo, 'troca_preco');
        assert.deepStrictEqual(r.carne.carnes[0].simular.corpo, { motivo: 'troca_preco', cliente_id: 'c300', parcelas: 2, valor_centavos: 7990 });
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 9990, 'lista espera a substituicao');
        assert.strictEqual(db._doc('cad_contratos', '300').valor_pendente_carne.valor_centavos, 7990);
        assert.ok(r.avisos.some((a) => a.startsWith('valor_aguarda_carne')));
        assert.strictEqual(db._doc('efi_carnes', 'k1').status, 'ativo', 'nada substituido');
        const { criarSubstituicao } = require('../services/efi/substituicao');
        const sub = criarSubstituicao({ db, efi: {}, fluxo: {}, agora: () => AGORA });
        assert.deepStrictEqual(await sub.fecharPendentesDoCadastro('c300', { valor_centavos: 5000 }), [], 'outro valor nao fecha');
        assert.deepStrictEqual(await sub.fecharPendentesDoCadastro('c300', { valor_centavos: 7990 }), [{ contrato_id: '300', campos: ['valor_pendente_carne'] }]);
        assert.strictEqual(db._doc('cad_contratos', '300').valor_pendente_carne, null);
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 7990);
        // Marca velha vira alerta na ficha.
        await ed.editarFinanceiro('300', { chave: 'carne-002', versao: 3, valor_diferenciado_centavos: 6990, motivo: 'combinado de novo' }, ATOR);
        const { criarCadastro } = require('../services/cadastro/contratos');
        const ficha = await criarCadastro({ db, agora: () => AGORA + 10 * 86400000 }).lerContrato('300');
        assert.deepStrictEqual(ficha.alertas.map((a) => a.codigo), ['valor_aguarda_carne']);
        assert.strictEqual(ficha.valores.efetivo_centavos, 6990);
    });

    test('carne Efi ativo, valor variavel: revisar_carne_manual, sem marca, lista fica', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('300', { chave: 'var-00001', versao: 1, isencao: { percentual: 50, motivo: 'cortesia', fim: PROX(1) }, confirmar_retroativo: true }, ATOR);
        assert.strictEqual(r.carne.oferta, 'revisar_carne_manual');
        assert.strictEqual(r.carne.proximos.length, 12);
        assert.strictEqual(db._doc('cad_contratos', '300').valor_pendente_carne, undefined);
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 9990);
        assert.ok(r.avisos.some((a) => a.startsWith('carne_valor_unico')));
        assert.strictEqual(db._doc('pendencias_sgp', '300-valor'), undefined, 'o SGP nao conhece o contrato');
    });

    test('excecoes: guardadas, item "Aplicar no SGP" excecoes, aviso de que e so dado', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('100', { chave: 'exc-00001', versao: 1, nao_suspende_auto: true, nao_cancela_auto: false }, ATOR);
        assert.deepStrictEqual(r.mudou.map((m) => m.campo).sort(), ['nao_cancela_auto', 'nao_suspende_auto']);
        assert.strictEqual(db._doc('cad_contratos', '100').nao_suspende_auto, true);
        assert.deepStrictEqual(db._doc('pendencias_sgp', '100-excecoes').campos, { nao_suspende_auto: true, nao_cancela_auto: false });
        assert.ok(r.avisos.some((a) => a.startsWith('excecoes_so_dado')));
        assert.strictEqual(r.valores, undefined, 'nao mexeu em dinheiro');
        const bad = await erro(ed.editarFinanceiro('100', { chave: 'exc-00002', versao: 2, nao_suspende_auto: 'sim' }, ATOR));
        assert.strictEqual(bad.status, 400);
    });

    test('auditoria grava o corpo normalizado do bloco de dinheiro', () => {
        const a = E.corpoParaAuditoria('financeiro', { chave: 'x-0000001', versao: 1, valor_diferenciado_centavos: 5000, motivo: 'abc', lixo: 1, isencao: { percentual: 10, motivo: 'abc', fim: PROX(1), senha: 'x' } });
        assert.strictEqual(a.campos.valor_diferenciado_centavos, 5000);
        assert.strictEqual(a.extras.motivo, 'abc');
        assert.ok(!JSON.stringify(a).includes('"x"'));
    });
});

describe('planos (A4)', () => {
    const POL = { auto_bloqueio: true, dias_aviso: 3, dias_reducao: 4, velocidade_reduzida_kbps: 1024, dias_bloqueio: 5 };
    test('criar com rede, politica e POPs; politica fora de ordem, POP inexistente e reducao sem velocidade = 400', async () => {
        const { db } = montar();
        const p = await P.criarPlano(db, { nome: 'Radio 20', tipo: 'radio', valor_centavos: 6000, download_mbps: 20, upload_mbps: 10, pops: ['1'], politica_bloqueio: POL, radius_perfil: 'radio-20' }, () => AGORA);
        assert.strictEqual(p.velocidade_mb, 20, 'velocidade antiga = download');
        assert.deepStrictEqual(p.politica_bloqueio, POL);
        assert.strictEqual(p.versao, 1);
        const v = async (corpo) => (await erro(P.criarPlano(db, { nome: 'X', tipo: 'fibra', valor_centavos: 100, ...corpo }))).erros;
        assert.match((await v({ politica_bloqueio: { ...POL, dias_bloqueio: 2 } })).join(), /antes de/);
        assert.match((await v({ politica_bloqueio: { dias_reducao: 4 } })).join(), /pede velocidade_reduzida_kbps/);
        assert.match((await v({ politica_bloqueio: { auto_bloqueio: true } })).join(), /pede dias_bloqueio/);
        assert.match((await v({ pops: ['9'] })).join(), /POP inexistente/);
        assert.match((await v({ politica_bloqueio: { lixo: 1 } })).join(), /desconhecido/);
    });

    test('preco novo nao muda contrato: conta, avisa e aponta o lote; versao trava', async () => {
        const { db } = montar();
        const antes = db._docs('cad_contratos').map(([id, d]) => [id, d.valor_centavos, d.versao]);
        const r = await P.atualizarPlano(db, 'p1', { valor_centavos: 10990, versao: 1 }, () => AGORA);
        assert.deepStrictEqual(db._docs('cad_contratos').map(([id, d]) => [id, d.valor_centavos, d.versao]), antes, 'nenhum contrato mudou');
        assert.strictEqual(r.contratos_no_plano, 6);
        assert.deepStrictEqual(r.preco_mudou, { de: 9990, para: 10990 });
        assert.deepStrictEqual(r.reajuste.simular.corpo, { filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } });
        assert.ok(r.avisos[0].startsWith('preco_so_contrato_novo'));
        assert.strictEqual(r.versao, 2);
        const e = await erro(P.atualizarPlano(db, 'p1', { ativo: false, versao: 1 }));
        assert.strictEqual(e.status, 409);
        assert.strictEqual(e.corpo.codigo, 'versao');
        assert.strictEqual(await P.atualizarPlano(db, 'nao-existe', { ativo: false }), null);
        const vel = await P.atualizarPlano(db, 'p1', { download_mbps: 400, politica_bloqueio: null }, () => AGORA);
        // Revisao 2 do PR #81, item 11: PUT sem tipo mantem o tipo (radio continua radio).
        await db.collection('planos').doc('p2').update({ tipo: 'radio' });
        assert.strictEqual((await P.atualizarPlano(db, 'p2', { nome: 'Radio 50' }, () => AGORA)).tipo, 'radio');
        assert.strictEqual(db._doc('planos', 'p2').tipo, 'radio');
        assert.ok(vel.avisos.some((a) => a.startsWith('velocidade_sem_efeito')));
        assert.strictEqual(vel.preco_mudou, undefined);
        const lista = await P.listarPlanos(db, { contagem: true });
        assert.strictEqual(lista.find((x) => x.id === 'p2').contratos_no_plano, 1);
    });
});

describe('reajuste em lote (A4)', () => {
    test('so acesso total; filtro obrigatorio; regra validada', async () => {
        const { rj } = montar();
        assert.strictEqual((await erro(rj.simular({ filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } }))).corpo.codigo, 'lote_requer_acesso_total');
        assert.strictEqual((await erro(rj.simular({ filtros: {}, regra: { tipo: 'preco_do_plano' } }, { acessoTotal: true }))).corpo.codigo, 'filtro_obrigatorio');
        assert.strictEqual((await erro(rj.simular({ filtros: { plano_id: 'p1' }, regra: { tipo: 'percentual', percentual: 0.001 } }, { acessoTotal: true }))).status, 400);
        assert.strictEqual((await erro(rj.aplicar({ chave: 'lote-0001', motivo: 'abc', regra: { tipo: 'preco_do_plano' }, itens: [] }, ATOR, { acessoTotal: true }))).corpo.codigo, 'itens_obrigatorios');
    });

    test('simular: lista por plano, pula com motivo, filtro de cobrados, carne ativo; nada gravado', async () => {
        const { db, rj } = montar();
        await db.collection('planos').doc('p1').update({ valor_centavos: 10990 });
        const s = await rj.simular({ filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } }, { acessoTotal: true });
        assert.deepStrictEqual(s.itens.map((i) => [i.contrato_id, i.valor_antes, i.valor_depois, i.cobrado, i.carne_ativo]), [
            ['100', 9990, 10990, true, false], ['300', 9990, 10990, true, true], ['500', 8990, 10990, true, false],
        ]);
        assert.deepStrictEqual(s.pulados.map((p) => [p.contrato_id, p.motivo]).sort(), [['200', 'registro_do_sgp'], ['400', 'valor_diferenciado']]);
        assert.strictEqual(s.totais.diferenca, 1000 + 1000 + 2000);
        assert.strictEqual(db._docs('cad_edicoes').length, 0);
        const so = await rj.simular({ filtros: { pop_id: '1', status: ['ativo'], cobrados: false }, regra: { tipo: 'percentual', percentual: 5 } }, { acessoTotal: true });
        assert.deepStrictEqual(so.itens.map((i) => [i.contrato_id, i.valor_depois]), [['700', 13640]]);
        assert.deepStrictEqual(so.pulados.map((p) => p.contrato_id), ['400']);
    });

    test('aplicar: so os selecionados, uma transacao por contrato, recusa sem parar o resto, mesma chave = mesmo relatorio', async () => {
        const { db, rj } = montar();
        await db.collection('planos').doc('p1').update({ valor_centavos: 10990 });
        const s = await rj.simular({ filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } }, { acessoTotal: true });
        const sel = s.itens.filter((i) => i.contrato_id !== '300').map((i) => ({ contrato_id: i.contrato_id, versao: i.versao, valor_depois: i.valor_depois }));
        // Alguem mexeu no 500 depois da previa.
        await db.collection('cad_contratos').doc('500').update({ versao: 3 });
        const corpo = { chave: 'lote-reaj-01', motivo: 'reajuste anual 2027', regra: { tipo: 'preco_do_plano' }, itens: sel };
        const r = await aplicarTudo(rj, corpo);
        assert.strictEqual(r.resposta.estado, 'em_andamento', 'responde antes de terminar');
        assert.deepStrictEqual(r.aplicados.map((a) => [a.contrato_id, a.de, a.para]), [['100', 9990, 10990]]);
        assert.deepStrictEqual((await rj.ler(r.lote_id, { acessoTotal: true })).progresso, { feitos: 2, total: 2, aplicados: 1, recusados: 1 });
        assert.deepStrictEqual(r.recusados.map((x) => [x.contrato_id, x.codigo]), [['500', 'versao']]);
        assert.strictEqual(db._doc('cad_contratos', '100').valor_centavos, 10990);
        assert.strictEqual(db._doc('cad_contratos', '300').valor_centavos, 9990, 'nao selecionado: intacto');
        assert.strictEqual(db._doc('clientes', 'c100').valor_centavos, 10990);
        assert.ok(db._doc('pendencias_sgp', '100-valor'), 'SGP conhece o 100: item valor');
        assert.strictEqual(r.aplicar_no_sgp, 1);
        const ed = db._docs('cad_edicoes').map(([, d]) => d);
        assert.strictEqual(ed.length, 1);
        assert.deepStrictEqual(ed[0].campos, [{ campo: 'valor_centavos', antes: 9990, depois: 10990 }]);
        // Mesma chave: mesmo relatorio, nada em dobro.
        const rep = await rj.aplicar(corpo, ATOR, { acessoTotal: true });
        assert.strictEqual(rep.repetido, true);
        assert.strictEqual(rep.estado, 'concluido');
        assert.strictEqual(rep.lote_id, r.lote_id);
        assert.strictEqual(db._doc('cad_contratos', '100').versao, 2);
        assert.strictEqual((await erro(rj.aplicar({ ...corpo, motivo: 'outro motivo' }, ATOR, { acessoTotal: true }))).corpo.codigo, 'chave_reusada');
        assert.strictEqual((await rj.ler(r.lote_id, { acessoTotal: true })).relatorio.totais.aplicados, 1);
        assert.strictEqual(await rj.ler('nada', { acessoTotal: true }), null);
        assert.strictEqual((await erro(rj.ler(r.lote_id))).corpo.codigo, 'lote_requer_acesso_total');
    });

    test('aplicar: valor mudou desde a previa = recusado; carne ativo vira oferta, nunca substituicao', async () => {
        const { db, rj } = montar();
        await db.collection('planos').doc('p1').update({ valor_centavos: 10990 });
        const s = await rj.simular({ filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } }, { acessoTotal: true });
        const sel = s.itens.map((i) => ({ contrato_id: i.contrato_id, versao: i.versao, valor_depois: i.valor_depois }));
        await db.collection('planos').doc('p1').update({ valor_centavos: 11990 });
        const r1 = await aplicarTudo(rj, { chave: 'lote-reaj-02', motivo: 'reajuste', regra: { tipo: 'preco_do_plano' }, itens: sel });
        assert.deepStrictEqual(r1.recusados.map((x) => x.codigo), ['valor_mudou', 'valor_mudou', 'valor_mudou']);
        assert.strictEqual(r1.recusados[0].atual, 11990);
        await db.collection('planos').doc('p1').update({ valor_centavos: 10990 });
        const r2 = await aplicarTudo(rj, { chave: 'lote-reaj-03', motivo: 'reajuste', regra: { tipo: 'preco_do_plano' }, itens: sel.filter((i) => i.contrato_id === '300') });
        assert.strictEqual(r2.aplicados.length, 1);
        assert.strictEqual(r2.carnes_a_substituir[0].oferta, 'substituir_carne');
        assert.strictEqual(r2.carnes_a_substituir[0].carnes[0].simular.corpo.valor_centavos, 10990);
        assert.strictEqual(db._doc('efi_carnes', 'k1').status, 'ativo');
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 9990, 'lista espera a substituicao');
        assert.strictEqual(db._doc('cad_contratos', '300').valor_pendente_carne.valor_centavos, 10990);
    });

    test('lote que parou no meio: a mesma chave termina sem aplicar duas vezes', async () => {
        const { db, rj } = montar();
        const corpo = { chave: 'lote-reaj-04', motivo: 'reajuste', regra: { tipo: 'novo_valor', valor_centavos: 11000 }, itens: [{ contrato_id: '100', versao: 1, valor_depois: 11000 }, { contrato_id: '700', versao: 1, valor_depois: 11000 }] };
        const r = await aplicarTudo(rj, corpo);
        assert.strictEqual(r.aplicados.length, 2);
        // Simula a queda: o lote ficou "em_andamento" e sem sinal ha 5 minutos.
        await db.collection('cad_reajustes').doc(r.lote_id).update({ estado: 'em_andamento', sinal_em: new Date(AGORA - 5 * 60000).toISOString() });
        const de = await aplicarTudo(rj, corpo);
        assert.strictEqual(de.resposta.repetido, true);
        assert.deepStrictEqual(de.aplicados.map((a) => a.repetido), [true, true]);
        assert.strictEqual(db._doc('cad_contratos', '100').versao, 2);
        assert.strictEqual(db._doc('cad_contratos', '700').versao, 2);
        assert.strictEqual(db._docs('cad_edicoes').length, 2);
    });

    test('lote rodando: a mesma chave devolve o andamento e nao roda de novo', async () => {
        const { db, rj } = montar();
        const corpo = { chave: 'lote-reaj-05', motivo: 'reajuste', regra: { tipo: 'novo_valor', valor_centavos: 11000 }, itens: [{ contrato_id: '100', versao: 1, valor_depois: 11000 }] };
        const a = await rj.aplicar(corpo, ATOR, { acessoTotal: true });
        const b = await rj.aplicar(corpo, ATOR, { acessoTotal: true });
        assert.strictEqual(b.estado, 'em_andamento');
        assert.strictEqual(b.repetido, true);
        await rj.esperar(a.lote_id);
        assert.strictEqual(db._doc('cad_contratos', '100').versao, 2);
        assert.strictEqual(db._docs('cad_edicoes').length, 1);
    });

    test('calcular: percentual arredonda para o centavo; diferenciado e cancelado ficam de fora', () => {
        const c = { autoridade_registro: 'nosso', status: 'ativo', valor_centavos: 9990 };
        assert.deepStrictEqual(R.calcular(c, { tipo: 'percentual', percentual: 5 }, new Map()), { novo: 10490, base: 9990 });
        assert.deepStrictEqual(R.calcular(c, { tipo: 'percentual', percentual: -10.5 }, new Map()), { novo: 8941, base: 9990 });
        assert.deepStrictEqual(R.calcular({ ...c, valor_diferenciado_centavos: 1 }, { tipo: 'novo_valor', valor_centavos: 5 }, new Map()), { pulado: 'valor_diferenciado' });
        assert.deepStrictEqual(R.calcular({ ...c, status: 'cancelado' }, { tipo: 'novo_valor', valor_centavos: 5 }, new Map()), { pulado: 'contrato_cancelado' });
        assert.deepStrictEqual(R.calcular(c, { tipo: 'novo_valor', valor_centavos: 9990 }, new Map()), { pulado: 'sem_mudanca' });
    });
});

describe('revisao 2 do PR #81: pagamento em mes isento e lote parado', () => {
    test('pagamento Efi/manual em mes marcado pela isencao: sobrescreve, entra no caixa, alerta pago_em_mes_isento (item 7)', async () => {
        const CICLO = V.docIdDaCompetencia(COMP);
        const { db } = montar({ 'clientes/c300/historico_pagamentos': { [CICLO]: { status: 'isento', origem: 'isencao_contrato', contrato_id: '300' } } });
        const { aplicarPagamento } = require('../services/baixaService');
        const r = await aplicarPagamento(db, { clienteId: 'c300', cicloId: CICLO, origem: 'efi', forma: 'pix', valorCentavos: 9990, referencia: 'ch-1', agoraISO: new Date(AGORA).toISOString(), pagoEm: new Date(AGORA).toISOString() });
        assert.strictEqual(r.resultado, 'aplicado');
        assert.strictEqual(r.caixaGravado, true);
        const h = db._doc('clientes/c300/historico_pagamentos', CICLO);
        assert.strictEqual(h.status, 'pago');
        assert.strictEqual(h.origem, 'efi');
        assert.strictEqual(h.isencao_sobrescrita.contrato_id, '300');
        const al = db._docs('alertas_efi').map(([, d]) => d.tipo);
        assert.deepStrictEqual(al, ['pago_em_mes_isento']);
    });

    test('lote parado: GET mostra parado; retomar so pelo id (criador ou acesso total), sem aplicar duas vezes; alerta no boot (item 10)', async () => {
        const { db, rj } = montar();
        const corpo = { chave: 'lote-reaj-06', motivo: 'reajuste', regra: { tipo: 'novo_valor', valor_centavos: 11000 }, itens: [{ contrato_id: '100', versao: 1, valor_depois: 11000 }, { contrato_id: '700', versao: 1, valor_depois: 11000 }] };
        const r = await aplicarTudo(rj, corpo);
        // O processo "caiu" depois do primeiro contrato: volta o lote para em_andamento, velho.
        await db.collection('cad_reajustes').doc(r.lote_id).update({ estado: 'em_andamento', sinal_em: new Date(AGORA - 10 * 60000).toISOString() });
        assert.strictEqual((await rj.ler(r.lote_id, { acessoTotal: true })).parado, true);
        const alertas = [];
        const parados = await R.alertarParados(db, { agora: () => AGORA, alertar: async (ev, txt) => alertas.push([ev, txt]) });
        assert.deepStrictEqual(parados.map((x) => x.lote_id), [r.lote_id]);
        assert.strictEqual(alertas[0][0], 'reajuste_parado');
        const outro = await erro(rj.retomar(r.lote_id, { id: 'u9' }, { acessoTotal: false }));
        assert.strictEqual(outro.corpo.codigo, 'lote_de_outro_usuario');
        const t = await rj.retomar(r.lote_id, ATOR, { acessoTotal: false });
        assert.strictEqual(t.estado, 'em_andamento');
        await rj.esperar(r.lote_id);
        const fim = await rj.ler(r.lote_id, { acessoTotal: true });
        assert.strictEqual(fim.estado, 'concluido');
        assert.strictEqual(fim.parado, false);
        assert.strictEqual(fim.itens, undefined, 'itens nao saem no GET');
        assert.deepStrictEqual(fim.relatorio.aplicados.map((a) => a.repetido), [true, true]);
        assert.strictEqual(db._doc('cad_contratos', '100').versao, 2);
        assert.strictEqual((await rj.retomar(r.lote_id, { id: 'outro-dono' }, { acessoTotal: true })).estado, 'concluido');
    });
});
