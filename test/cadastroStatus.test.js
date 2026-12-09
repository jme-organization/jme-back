// test/cadastroStatus.test.js — maquina de status do contrato (fatia A1)
//
// Prova: transicoes permitidas; motivo obrigatorio; `versao` velha = 409 sem
// escrita; historico em cada mudanca; projecao na lista de cobranca
// (suspenso -> bloqueado, inativo/cancelado -> cancelado, reativar RECALCULA e
// nunca forca 'pago'); autoridade do registro (POP de socio so pela ponte);
// efeito de rede (ponte / Aplicar no SGP / SGP decide); cancelamento com as
// opcoes do dono (parcelas Efi futuras, ONU pelo fluxo existente, recolhimento).
'use strict';

const consoleOriginal = { log: console.log, error: console.error, warn: console.warn };
console.log = () => {};
console.error = () => {};
console.warn = () => {};
process.on('exit', () => Object.assign(console, consoleOriginal));

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const { criarCadastro, ErroCadastro, statusDeVolta } = require('../services/cadastro/contratos');
const M = require('../services/cadastro/modelo');
const { getCicloAtual } = require('../services/statusService');

const AGORA = Date.parse('2026-12-20T15:00:00Z');
const CICLO10 = getCicloAtual(10, new Date(AGORA)).docId;
const ATOR = { id: 'dono', nome: 'Dono' };
const NOSSO_BLOQUEIO = { bloqueado_em: 'T0', projecao_cadastro: { contrato_id: '100', efeito: 'bloqueado', em: 'T0' } };

function base(extra = {}) {
    return {
        'cad_contratos/100': { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 3, autoridade_registro: 'nosso', cobranca_cliente_id: 'c1', origem: 'sgp' },
        'cad_contratos/200': { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp' },
        'cad_servicos/500': { contrato_id: '100', login: 'ana.jme', origem: 'sgp' },
        'clientes/c1': { nome: 'Ana', status: 'pago', dia_vencimento: 10 },
        'sgp_onus/7001': { login: 'ana.jme', phy_addr: '48575443AAAA0001', olt_name: 'OLT1', slot: 1, pon: 1 },
        ...extra,
    };
}

function montar(dados = base(), { subst = null } = {}) {
    const db = criarFirestoreTx(dados);
    const pontes = [];
    const ponte = { statusSgp: async (p) => { pontes.push(p); return { job: { id: 'job-1', estado: 'aceito' } }; } };
    const cad = criarCadastro({ db, ponte, subst, agora: () => AGORA });
    return { db, cad, pontes };
}

const erro = async (p, status, codigo) => {
    await assert.rejects(p, (e) => {
        assert.ok(e instanceof ErroCadastro, e.message);
        assert.strictEqual(e.status, status);
        if (codigo) assert.strictEqual(e.corpo.codigo, codigo);
        return true;
    });
};
const historicos = (db, id) => db.caminhos(`cad_contratos/${id}/status_hist/`).map((k) => db.ler(k));

afterEach(() => { delete process.env.PONTE_SGP_STATUS; });

describe('maquina de estados', () => {
    test('transicoes do plano 2.1; cancelado nao volta; todo status tem codigo do SGP', () => {
        assert.ok(M.podeTransitar('novo', 'ativo'));
        assert.ok(M.podeTransitar('ativo', 'suspenso') && M.podeTransitar('suspenso', 'ativo'));
        assert.ok(M.podeTransitar('ativo', 'reduzido') && M.podeTransitar('reduzido', 'ativo'));
        assert.ok(M.podeTransitar('novo', 'inviavel'));
        assert.ok(!M.podeTransitar('suspenso', 'reduzido'));
        assert.ok(!M.podeTransitar('ativo', 'inviavel'));
        assert.deepStrictEqual(M.TRANSICOES.cancelado, []);
        for (const s of M.STATUS) assert.ok(Number.isInteger(M.CODIGO_SGP[s]));
        assert.strictEqual(M.statusDoSgp('Ativo'), 'ativo');
        assert.strictEqual(M.statusDoSgp('Ativo V. Reduzida'), 'reduzido');
        assert.strictEqual(M.statusDoSgp(4), 'suspenso');
        assert.strictEqual(M.statusDoSgp('Inviabilidade Técnica'), 'inviavel');
        assert.strictEqual(M.statusDoSgp('???'), null);
    });

    test('autoridade de rede: NAS nosso; espelho so com servico nosso; resto sgp', () => {
        assert.strictEqual(M.autoridadeRedeServico({ origem: 'sgp' }, { estado_migracao: 'nosso' }), 'nosso');
        assert.strictEqual(M.autoridadeRedeServico({ origem: 'nosso' }, { estado_migracao: 'espelho' }), 'nosso');
        assert.strictEqual(M.autoridadeRedeServico({ origem: 'sgp' }, { estado_migracao: 'espelho' }), 'sgp');
        assert.strictEqual(M.autoridadeRedeServico({ origem: 'nosso' }, null), 'sgp');
        assert.strictEqual(M.autoridadeRedeContrato(['nosso', 'sgp']), 'sgp');
        assert.strictEqual(M.autoridadeRedeContrato([]), 'sgp');
    });
});

describe('mudar status', () => {
    test('suspender: contrato + historico + cobranca bloqueada numa transacao; ponte desligada = Aplicar no SGP', async () => {
        const { db, cad, pontes } = montar();
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3, observacao: 'nao pagou' }, ATOR);
        assert.strictEqual(r.de, 'ativo');
        assert.strictEqual(r.versao, 4);
        const c = db.ler('cad_contratos/100');
        assert.strictEqual(c.status, 'suspenso');
        assert.strictEqual(c.motivo_id, 'inadimplencia');
        const [h] = historicos(db, '100');
        assert.deepStrictEqual({ de: h.de, para: h.para, modo: h.modo, motivo_id: h.motivo_id, usuario_id: h.usuario_id, observacao: h.observacao },
            { de: 'ativo', para: 'suspenso', modo: 'manual', motivo_id: 'inadimplencia', usuario_id: 'dono', observacao: 'nao pagou' });
        const cob = db.ler('clientes/c1');
        assert.strictEqual(cob.status, 'bloqueado');
        assert.strictEqual(cob.status_antes_bloqueio, 'pago');
        assert.deepStrictEqual(r.cobranca, { cliente_id: 'c1', antes: 'pago', depois: 'bloqueado', mudou: true, aviso: null });
        assert.strictEqual(r.rede.estado, 'aplicar_no_sgp');
        const item = db.ler(`pendencias_sgp/${r.rede.pendencia_id}`);
        assert.deepStrictEqual({ tipo: item.tipo, campos: item.campos, estado: item.estado }, { tipo: 'status', campos: { status: 'suspenso' }, estado: 'aberta' });
        assert.strictEqual(pontes.length, 0);
    });

    test('ponte ligada: suspender/reativar/cancelar vao pela ponte com de/para; reduzir nao (SGP decide)', async () => {
        process.env.PONTE_SGP_STATUS = 'true';
        const { db, cad, pontes } = montar();
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3, chave: 'k1' }, ATOR, { chave: 'k1' });
        assert.strictEqual(r.rede.estado, 'ponte');
        assert.deepStrictEqual({ c: pontes[0].contratoId, de: pontes[0].de, para: pontes[0].para, chave: pontes[0].chave }, { c: '100', de: 'ativo', para: 'suspenso', chave: 'k1' });
        await db.doc('cad_contratos/100').set({ status: 'ativo', versao: 9 }, { merge: true });
        const red = await cad.mudarStatus('100', { para: 'reduzido', motivo_id: 'inadimplencia', versao: 9 }, ATOR);
        assert.strictEqual(red.rede.estado, 'sgp_decide');
        assert.strictEqual(red.cobranca, null, 'reduzido nao mexe na cobranca');
        assert.strictEqual(db.ler('clientes/c1').status, 'bloqueado', 'ficou como a suspensao deixou');
        assert.strictEqual(pontes.length, 1);
    });

    test('revisao #74 item 3: ponte que recusa (qualquer motivo) abre Aplicar no SGP', async () => {
        process.env.PONTE_SGP_STATUS = 'true';
        const db = criarFirestoreTx(base());
        const ponte = { statusSgp: async () => ({ erro: 'conferencia_indisponivel' }) };
        const cad = criarCadastro({ db, ponte, agora: () => AGORA });
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR);
        assert.strictEqual(r.rede.estado, 'ponte_recusada');
        assert.strictEqual(db.ler(`pendencias_sgp/${r.rede.pendencia_id}`).campos.status, 'suspenso');
    });

    test('versao velha = 409 e NADA e gravado; motivo invalido/errado = 400; transicao invalida = 409', async () => {
        const { db, cad } = montar();
        await erro(cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 2 }, ATOR), 409, 'versao');
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo');
        assert.strictEqual(historicos(db, '100').length, 0);
        assert.strictEqual(db.ler('clientes/c1').status, 'pago');
        await erro(cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'nao-existe', versao: 3 }, ATOR), 400, 'motivo_invalido');
        await erro(cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'obito', versao: 3 }, ATOR), 400, 'motivo_invalido');
        await erro(cad.mudarStatus('100', { para: 'inviavel', motivo_id: 'sem_viabilidade', versao: 3 }, ATOR), 409, 'transicao_invalida');
        await erro(cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pedido_cliente', versao: 3 }, ATOR), 409, 'sem_mudanca');
        await erro(cad.mudarStatus('100', { para: 'cancelado', motivo_id: 'pedido_cliente', versao: 3 }, ATOR), 400, 'use_cancelar');
        await erro(cad.mudarStatus('999', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 1 }, ATOR), 404);
    });

    test('motivo editado no banco vale; motivo desativado nao', async () => {
        const { db, cad } = montar(base({ 'cad_motivos/inadimplencia': { descricao: 'Atraso', para: ['suspenso'], ativo: false } }));
        await erro(cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR), 400, 'motivo_invalido');
        await cad.editarMotivo('inadimplencia', { ativo: true });
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR);
        assert.strictEqual(r.para, 'suspenso');
        assert.strictEqual(db.ler('cad_contratos/100').motivo_status, 'Atraso');
    });

    test('decisao 1: contrato de POP de socio so muda pela ponte (que muda o SGP de verdade)', async () => {
        const { cad, pontes } = montar();
        await erro(cad.mudarStatus('200', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 1 }, ATOR), 409, 'registro_do_sgp');
        process.env.PONTE_SGP_STATUS = 'true';
        await erro(cad.mudarStatus('200', { para: 'inativo', motivo_id: 'pedido_cliente', versao: 1 }, ATOR), 409, 'registro_do_sgp');
        const r = await cad.mudarStatus('200', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 1 }, ATOR);
        assert.strictEqual(r.rede.estado, 'ponte');
        assert.strictEqual(pontes.length, 1);
    });

    test('inativo: cobranca sai do ciclo como cancelado e abre Aplicar no SGP (sem ponte)', async () => {
        process.env.PONTE_SGP_STATUS = 'true';
        const { db, cad, pontes } = montar();
        const r = await cad.mudarStatus('100', { para: 'inativo', motivo_id: 'pedido_cliente', versao: 3 }, ATOR);
        assert.strictEqual(db.ler('clientes/c1').status, 'cancelado');
        assert.strictEqual(r.rede.estado, 'aplicar_no_sgp');
        assert.strictEqual(pontes.length, 0);
    });
});

describe('reativar recalcula a cobranca (nunca forca pago)', () => {
    const suspenso = (extra = {}) => base({
        'cad_contratos/100': { cliente_id: '10', pop_id: '1', status: 'suspenso', versao: 5, autoridade_registro: 'nosso', cobranca_cliente_id: 'c1' },
        // Bloqueio feito PELA projecao deste contrato (marca + carimbo iguais).
        'clientes/c1': { nome: 'Ana', status: 'bloqueado', status_antes_bloqueio: 'pago', dia_vencimento: 10, ...NOSSO_BLOQUEIO },
        ...extra,
    });

    test('sem registro do ciclo = pendente, mesmo que antes do bloqueio estivesse pago', async () => {
        const { db, cad } = montar(suspenso());
        const r = await cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
        assert.strictEqual(db.ler('clientes/c1').status, 'pendente');
        assert.strictEqual(db.ler('clientes/c1').status_antes_bloqueio, null);
        assert.strictEqual(r.cobranca.depois, 'pendente');
    });

    test('ciclo pago = pago; promessa pendente = promessa; isento antes do bloqueio = isento', async () => {
        let m = montar(suspenso({ [`clientes/c1/historico_pagamentos/${CICLO10}`]: { status: 'pago' } }));
        await m.cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
        assert.strictEqual(m.db.ler('clientes/c1').status, 'pago');

        m = montar(suspenso({ 'promessas/p1': { cliente_id: 'c1', status: 'pendente' } }));
        await m.cad.mudarStatus('100', { para: 'ativo', motivo_id: 'promessa_pagamento', versao: 5 }, ATOR);
        assert.strictEqual(m.db.ler('clientes/c1').status, 'promessa');

        assert.strictEqual(statusDeVolta({ status: 'bloqueado', status_antes_bloqueio: 'isento' }, null, false), 'isento');
        assert.strictEqual(statusDeVolta({}, { status: 'pendente' }, false), 'pendente');
    });

    test('revisao #74 item 1: so vale o "antes" do estado ATUAL; reativar limpa o rastro dos dois estados', async () => {
        // Antes-de-cancelamento velho (isento) nao decide nada enquanto ele esta BLOQUEADO.
        assert.strictEqual(statusDeVolta({ status: 'bloqueado', status_antes_bloqueio: 'pendente', status_antes_cancelamento: 'isento' }, null, false), 'pendente');
        assert.strictEqual(statusDeVolta({ status: 'cancelado', status_antes_cancelamento: 'isento', status_antes_bloqueio: 'pendente' }, null, false), 'isento');
        // Cancelado a partir de bloqueado segue a corrente ate o antes do bloqueio.
        assert.strictEqual(statusDeVolta({ status: 'cancelado', status_antes_cancelamento: 'bloqueado', status_antes_bloqueio: 'isento' }, null, false), 'isento');

        const { db, cad } = montar(suspenso({
            'clientes/c1': { nome: 'Ana', status: 'bloqueado', status_antes_bloqueio: 'pendente', status_antes_cancelamento: 'isento', cancelado_em: 'y', dia_vencimento: 10, ...NOSSO_BLOQUEIO },
        }));
        await cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
        const cob = db.ler('clientes/c1');
        assert.strictEqual(cob.status, 'pendente');
        for (const k of ['status_antes_bloqueio', 'bloqueado_em', 'status_antes_cancelamento', 'cancelado_em', 'projecao_cadastro']) assert.strictEqual(cob[k], null, k);
    });

    test('revisao #74 item 2: promessa achada por cliente_id OU pelo numero (promessas antigas), so pendente', async () => {
        let m = montar(suspenso({ 'promessas/p1': { cliente_id: 'c1', status: 'cumprida' } }));
        await m.cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
        assert.strictEqual(m.db.ler('clientes/c1').status, 'pendente', 'promessa que nao e pendente nao conta');

        m = montar(suspenso({
            'clientes/c1': { nome: 'Ana', status: 'bloqueado', status_antes_bloqueio: 'pendente', dia_vencimento: 10, telefones: ['(81) 3333-1111', '(81) 3333-2222', '(81) 99999-0000'], ...NOSSO_BLOQUEIO },
            // Promessa antiga: so o numero, num formato diferente; casa pelos 8 ultimos digitos do 3o telefone.
            'promessas/p2': { numero: '81999990000@c.us', status: 'pendente' },
        }));
        await m.cad.mudarStatus('100', { para: 'ativo', motivo_id: 'promessa_pagamento', versao: 5 }, ATOR);
        assert.strictEqual(m.db.ler('clientes/c1').status, 'promessa');
        const q = m.db.consultas.filter((c) => c.colecao === 'promessas');
        assert.ok(q.length && q.every((c) => c.limite && c.filtros.some(([f, , v]) => f === 'status' && v === 'pendente')));
    });

    test('revisao 2 item 2: erro lendo promessas = cobranca fica COMO ESTA (nunca vira pendente) e avisa', async () => {
        const { db, cad } = montar(suspenso());
        const get = db.runTransaction.bind(db);
        db.runTransaction = (fn) => get((tx) => fn({ ...tx, get: (alvo) => (alvo._consulta ? Promise.reject(new Error('Firestore fora')) : tx.get(alvo)) }));
        const r = await cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo', 'o contrato reativa');
        assert.strictEqual(db.ler('clientes/c1').status, 'bloqueado', 'a cobranca fica como estava');
        assert.strictEqual(r.cobranca.mudou, false);
        assert.match(r.cobranca.aviso, /promessas/);
    });

    test('revisao 2 item 1: bloqueio feito A MAO (ou outro bloqueio depois do nosso) nao e desfeito pela reativacao', async () => {
        for (const cob of [
            { status: 'bloqueado', status_antes_bloqueio: 'pago', bloqueado_em: 'MAO', dia_vencimento: 10 },                       // rota /bloqueio
            { status: 'bloqueado', bloqueado_em: 'T9', projecao_cadastro: { contrato_id: '100', efeito: 'bloqueado', em: 'T0' }, dia_vencimento: 10 }, // re-bloqueado depois
            { status: 'bloqueado', ...NOSSO_BLOQUEIO, projecao_cadastro: { ...NOSSO_BLOQUEIO.projecao_cadastro, contrato_id: '999' }, dia_vencimento: 10 }, // outro contrato
        ]) {
            const { db, cad } = montar(suspenso({ 'clientes/c1': { nome: 'Ana', ...cob } }));
            const r = await cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pagamento_confirmado', versao: 5 }, ATOR);
            assert.strictEqual(db.ler('clientes/c1').status, 'bloqueado', JSON.stringify(cob));
            assert.match(r.cobranca.aviso, /fora deste contrato/);
        }
        // O nosso bloqueio grava a marca com o mesmo carimbo.
        const { db, cad } = montar();
        await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR);
        const c = db.ler('clientes/c1');
        assert.deepStrictEqual([c.projecao_cadastro.contrato_id, c.projecao_cadastro.efeito, c.projecao_cadastro.em === c.bloqueado_em], ['100', 'bloqueado', true]);
    });

    test('cobranca ja cancelada nao vira bloqueada ao suspender', async () => {
        const { db, cad } = montar(base({ 'clientes/c1': { nome: 'Ana', status: 'cancelado', dia_vencimento: 10 } }));
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR);
        assert.strictEqual(db.ler('clientes/c1').status, 'cancelado');
        assert.strictEqual(r.cobranca.mudou, false);
    });
});

describe('cancelar', () => {
    const efiFalsa = () => {
        const chamadas = [];
        const s = {
            simularCancelamento: async (cid) => { chamadas.push(['simular', cid]); return { cliente_id: cid, total_a_cancelar: 3, carnes: [{ carne_id: 'k1', cancelar: [{ parcela: 4 }, { parcela: 5 }, { parcela: 6 }], manter_vencidas: [{ parcela: 2 }] }] }; },
            cancelarParcelas: async (cid, corpo) => { chamadas.push(['cancelar', cid, corpo]); return { cliente_id: cid, carnes: [{ carne_id: 'k1', cancelados: [4, 5, 6] }] }; },
        };
        return { chamadas, subst: () => s };
    };

    test('simular: parcelas Efi futuras, ONUs da copia e as opcoes do dono; nada gravado', async () => {
        const efi = efiFalsa();
        const { db, cad } = montar(base(), { subst: efi.subst });
        const s = await cad.simularCancelamento('100');
        assert.strictEqual(s.confirmacao, '100');
        assert.strictEqual(s.efi.total_a_cancelar, 3);
        assert.deepStrictEqual(s.onus.map((o) => o.onuId), ['7001']);
        assert.deepStrictEqual(s.opcoes, { remover_onu: true, abrir_recolhimento: true, cancelar_parcelas_efi: true });
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo');
        assert.deepStrictEqual(efi.chamadas.map((c) => c[0]), ['simular']);
    });

    test('confirmacao errada = 400 e nada muda', async () => {
        const { db, cad } = montar();
        await erro(cad.cancelar('100', { confirmacao: '10', motivo_id: 'pedido_cliente', versao: 3 }, ATOR), 400, 'confirmacao');
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo');
    });

    test('cancelar com as tres opcoes: cobranca cancelada, parcelas futuras canceladas, ONU pelo fluxo existente, recolhimento aberto', async () => {
        const efi = efiFalsa();
        const { db, cad } = montar(base(), { subst: efi.subst });
        const r = await cad.cancelar('100', {
            confirmacao: '100', motivo_id: 'troca_provedor', versao: 3,
            remover_onu: true, abrir_recolhimento: true, cancelar_parcelas_efi: true,
        }, ATOR);
        assert.strictEqual(db.ler('cad_contratos/100').status, 'cancelado');
        assert.strictEqual(db.ler('clientes/c1').status, 'cancelado');
        assert.deepStrictEqual(efi.chamadas.at(-1), ['cancelar', 'c1', { confirmar: true }]);
        assert.deepStrictEqual(r.onu.executar, [{ rota: 'POST /api/fttx/operacao', corpo: { onuId: '7001', phyAddr: '48575443AAAA0001', comando: 'desautorizar' } }]);
        assert.ok(db.ler('cad_contratos/100').remover_onu_pedido);
        assert.strictEqual(r.recolhimento.id, 'cancel-100');
        assert.deepStrictEqual(db.ler('cad_contratos/100').efeitos_cancelamento && r.pendentes, { efi: false, onu: true, recolhimento: false });
        const rec = db.ler(`cad_recolhimentos/${r.recolhimento.id}`);
        assert.deepStrictEqual({ estado: rec.estado, contrato: rec.contrato_id, eq: rec.equipamentos }, { estado: 'aberto', contrato: '100', eq: [{ serial: '48575443AAAA0001', login: 'ana.jme' }] });
        assert.strictEqual(r.rede.estado, 'aplicar_no_sgp');

        // Cancelado nao volta.
        await erro(cad.mudarStatus('100', { para: 'ativo', motivo_id: 'pedido_cliente', versao: 4 }, ATOR), 409, 'transicao_invalida');
        const sim = await cad.simularCancelamento('100');
        assert.strictEqual(sim.ja_cancelado, true);
        assert.deepStrictEqual(sim.pendentes, { efi: false, onu: true, recolhimento: false });

        const fim = await cad.concluirRecolhimento(r.recolhimento.id, { nota: 'ONU devolvida' }, ATOR);
        assert.strictEqual(fim.estado, 'concluido');
        await erro(cad.concluirRecolhimento(r.recolhimento.id, {}, ATOR), 409, 'ja_concluido');
    });

    test('opcoes desmarcadas: nenhuma chamada a Efi, nenhum recolhimento, ONU intocada', async () => {
        const efi = efiFalsa();
        const { db, cad } = montar(base(), { subst: efi.subst });
        const r = await cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3 }, ATOR);
        assert.deepStrictEqual(efi.chamadas, []);
        assert.strictEqual(r.onu, null);
        assert.strictEqual(r.recolhimento, null);
        assert.deepStrictEqual(db.caminhos('cad_recolhimentos/'), []);
        await erro(cad.cancelar('100', { confirmacao: '100' }, ATOR), 409, 'sem_mudanca');
    });

    test('revisao #74 item 4: efeito que falhou fica pendente; /cancelar de novo roda SO o pendente, idempotente', async () => {
        let falhar = true;
        const chamadas = [];
        const s = { cancelarParcelas: async (cid, corpo) => {
            chamadas.push(cid);
            if (falhar) throw Object.assign(new Error('x'), { corpo: { erro: 'Efi fora', codigo: 'efi_fora' } });
            return { carnes: [{ carne_id: 'k1', cancelados: [4], falhas: [] }] };
        } };
        const { db, cad } = montar(base(), { subst: () => s });
        const r = await cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3, cancelar_parcelas_efi: true, abrir_recolhimento: true }, ATOR);
        assert.deepStrictEqual(r.pendentes, { efi: true, onu: false, recolhimento: false });
        assert.strictEqual(db.ler('cad_contratos/100').efeitos_cancelamento.efi_pendente, true);

        falhar = false;
        // Ja cancelado: sem motivo nem versao; nao pede ONU de novo nem abre outro recolhimento.
        const r2 = await cad.cancelar('100', { confirmacao: '100', remover_onu: true }, ATOR);
        assert.strictEqual(r2.ja_cancelado, true);
        assert.deepStrictEqual(r2.pendentes, { efi: false, onu: false, recolhimento: false });
        assert.strictEqual(r2.onu, null, 'ONU nao foi pedida no cancelamento: nao entra agora');
        assert.strictEqual(r2.recolhimento, null);
        assert.deepStrictEqual(chamadas, ['c1', 'c1']);
        assert.strictEqual(db.caminhos('cad_recolhimentos/').length, 1);
        assert.strictEqual(historicos(db, '100').length, 1, 'nao cancelou de novo');
        await erro(cad.cancelar('100', { confirmacao: '100' }, ATOR), 409, 'sem_mudanca');
    });

    test('revisao 2 itens 4 e 5: efeitos nascem na transacao com o cliente de cobranca daquele momento; pendente usa SO o gravado', async () => {
        let falhar = true;
        const chamadas = [];
        const s = { cancelarParcelas: async (cid) => { chamadas.push(cid); if (falhar) throw new Error('fora'); return { carnes: [] }; } };
        const { db, cad } = montar(base(), { subst: () => s });
        // Transacao que cai no commit: nada do cancelamento fica, nem a marca de efeito.
        db.falharProximoCommit = true;
        await assert.rejects(cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3, cancelar_parcelas_efi: true }, ATOR));
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo');
        assert.strictEqual(db.ler('cad_contratos/100').efeitos_cancelamento, undefined);

        await cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3, cancelar_parcelas_efi: true }, ATOR);
        const ef = db.ler('cad_contratos/100').efeitos_cancelamento;
        assert.deepStrictEqual([ef.efi_pendente, ef.cobranca_cliente_id], [true, 'c1']);
        // A ligacao muda depois (importacao); o pendente continua no cliente gravado.
        await db.doc('cad_contratos/100').set({ cobranca_cliente_id: 'OUTRO' }, { merge: true });
        falhar = false;
        const r = await cad.cancelar('100', { confirmacao: '100' }, ATOR);
        assert.deepStrictEqual(chamadas, ['c1', 'c1']);
        assert.strictEqual(r.pendentes.efi, false);
    });

    test('revisao 2 item 3: falhar ao abrir "Aplicar no SGP" nao lanca; vira estado proprio e alerta', async () => {
        const db = criarFirestoreTx(base());
        const alertas = [];
        const cad = criarCadastro({ db, agora: () => AGORA, alertar: async (ev, t) => { alertas.push([ev, t]); } });
        const colOriginal = db.collection;
        db.collection = (n) => (n === 'pendencias_sgp' ? { doc: () => ({ get: async () => { throw new Error('Firestore fora'); } }) } : colOriginal(n));
        const r = await cad.mudarStatus('100', { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 }, ATOR);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.rede.estado, 'falhou_abrir_item');
        assert.strictEqual(db.ler('cad_contratos/100').status, 'suspenso');
        await new Promise((ok) => setTimeout(ok, 5));
        assert.strictEqual(alertas[0][0], 'cadastro_aplicar_sgp_falhou');
    });

    test('revisao #74 item 12: ligacao com a cobranca em revisao = cancelar com Efi recusa antes de gravar', async () => {
        const efi = efiFalsa();
        const { db, cad } = montar(base({
            'cad_contratos/100': { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 3, autoridade_registro: 'nosso', cobranca_cliente_id: 'c1', cobranca_ligacao_em_revisao: { era: 'c1', agora: null, motivo: 'sem_ligacao' } },
        }), { subst: efi.subst });
        await erro(cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3, cancelar_parcelas_efi: true }, ATOR), 409, 'ligacao_cobranca_em_revisao');
        assert.strictEqual(db.ler('cad_contratos/100').status, 'ativo');
        assert.deepStrictEqual(efi.chamadas, []);
        const sim = await cad.simularCancelamento('100');
        assert.strictEqual(sim.efi.codigo, 'ligacao_cobranca_em_revisao');
        assert.strictEqual(sim.opcoes.cancelar_parcelas_efi, false);
    });

    test('falha da Efi nao desfaz o cancelamento (o cadastro ja mudou) e volta no resultado', async () => {
        const s = { cancelarParcelas: async () => { throw Object.assign(new Error('x'), { corpo: { erro: 'Efi desligada', codigo: 'efi_desligada' } }); } };
        const { db, cad } = montar(base(), { subst: () => s });
        const r = await cad.cancelar('100', { confirmacao: '100', motivo_id: 'pedido_cliente', versao: 3, cancelar_parcelas_efi: true }, ATOR);
        assert.strictEqual(db.ler('cad_contratos/100').status, 'cancelado');
        assert.deepStrictEqual(r.efi, { erro: 'Efi desligada', codigo: 'efi_desligada' });
    });
});
