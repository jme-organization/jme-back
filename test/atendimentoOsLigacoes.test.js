// test/atendimentoOsLigacoes.test.js — fatia E4 (issue #32): a OS ligada ao resto
//
// Prova, cenario a cenario do Gherkin:
//   - cliente novo gera OS de instalacao: ocorrencia "Pedido de instalacao" + OS
//     numa transacao, ligadas ao contrato; mesma chave = a MESMA OS (nunca duas);
//   - recolhimento vira OS de retirada; concluir fecha o recolhimento NA MESMA
//     transacao e o comodato registra a devolucao (so quando a OS conclui);
//   - comodato na instalacao: o serial informado no concluir vira comodato da A5;
//   - diagnostico na abertura da OS de reparo (melhor esforco e com prazo);
//   - services/osDiagnostico.js so le, e services/atendimento/osRede.js anota o job.
'use strict';

// Prazo curto do diagnostico (lido quando o modulo carrega).
process.env.OS_DIAGNOSTICO_PRAZO_MS = '80';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const osRede = require('../services/atendimento/osRede');
const { criarDiagnosticoOs } = require('../services/osDiagnostico');
const { resolverAcesso } = require('../config/papeis');
const escopo = require('../middleware/permissao');

const T0 = Date.parse('2026-12-07T13:00:00Z');   // 10:00 BRT de 07/12
const HOJE = '2026-12-07';
const ator = { id: 'atend', nome: 'Atendente' };
const campo = { id: 'campo', nome: 'Campo' };
const popPorId = async (db, id) => ({ id: String(id), nome: { 1: 'JME', 2: 'OURO' }[id] ?? null });
const equipeOk = { acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop) };
const soJme = { ...equipeOk, podePop: (pop) => pop !== null && pop.nome === 'JME' };

const checklistsVazios = () => Object.fromEntries(CFG.MOTIVOS_CHECKLIST.map((m) => [m, []]));

function banco(extra = {}) {
    const checklists = checklistsVazios();
    // Serial da ONU no checklist da instalacao (opcional aqui), para a oferta pre-preenchida.
    checklists.instalacao = [{ id: 'serial_onu', nome: 'Serial da ONU instalada', tipo: 'texto', obrigatorio: false, ativo: true }];
    return criarFirestoreFalso({
        cad_clientes: { c1: { nome: 'Ana Teste' }, c2: { nome: 'Bia Teste' } },
        cad_contratos: {
            k1: { cliente_id: 'c1', pop_id: '1', status: 'novo', versao: 3, autoridade_registro: 'nosso', endereco_instalacao: { logradouro: 'Rua A', numero: '10' }, criacao: { servico_id: 's1' } },
            k2: { cliente_id: 'c2', pop_id: '2', status: 'ativo', autoridade_registro: 'nosso' },
            kCanc: { cliente_id: 'c1', pop_id: '1', status: 'cancelado', autoridade_registro: 'nosso' },
            kSgp: { cliente_id: 'c1', pop_id: '1', status: 'ativo', autoridade_registro: 'sgp', sgp_contrato_id: '100' },
        },
        cad_comodato: {
            q1: { contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', tipo: 'onu', serial: 'ZTEG0000AAAA', estado: 'recolhimento_aberto', versao: 2, historico: [] },
            q2: { contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', tipo: 'roteador', serial: 'RT0000BBBB', estado: 'recolhimento_aberto', versao: 2, historico: [] },
            qOutro: { contrato_id: 'k9', cliente_id: 'c9', pop_id: '1', tipo: 'onu', serial: 'DUPL00000001', estado: 'com_cliente', versao: 1, historico: [] },
        },
        cad_recolhimentos: {
            r1: { contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', comodato_ids: ['q1', 'q2'], equipamentos: [{ serial: 'ZTEG0000AAAA' }], estado: 'aberto', motivo: 'cancelamento' },
            rFechado: { contrato_id: 'k2', pop_id: '2', comodato_ids: [], estado: 'concluido' },
        },
        usuarios: {
            campo: { nome: 'Campo', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
            atend: { nome: 'Atendente', papeis: ['atendente'], pops: ['*'], ativo: true },
        },
        atd_config: { checklists: { valores: checklists, versao: 1 } },
        ...extra,
    });
}

const dados = (db, nome) => db._docs(nome).map(([, d]) => d);
let relogio;
const svc = (db, extra = {}) => OS.criarOs({ db, agora: () => relogio, popPorId, auditar: async () => 'a1', ...extra });
let seq = 0;
const chave = () => `e4-${++seq}-chave`;

async function erro(promessa, status, codigo) {
    await assert.rejects(promessa, (e) => {
        assert.strictEqual(e.status, status, JSON.stringify(e.corpo));
        if (codigo) assert.strictEqual(e.corpo.codigo, codigo);
        return true;
    });
}

/** OS ate em execucao (check-in), para o concluir. */
async function emExecucao(s, os) {
    await s.checkin(os.id, { versao: os.versao }, campo);
    return os.versao + 1;
}

beforeEach(() => { CFG._limparCache(); relogio = T0; });

describe('Cenario: cliente novo gera OS de instalacao', () => {
    test('nasce uma ocorrencia "Pedido de instalacao" e uma OS de instalacao, ligadas ao contrato', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        assert.strictEqual(r.repetido, false);
        assert.strictEqual(r.os.motivo, 'instalacao');
        assert.strictEqual(r.os.contrato_id, 'k1');
        assert.strictEqual(r.os.status, 'agendada');
        assert.strictEqual(r.os.pop, 'JME');
        assert.strictEqual(r.os.servico_id, 's1');
        assert.deepStrictEqual(r.os.endereco, { logradouro: 'Rua A', numero: '10' });
        assert.match(r.os.numero, /^OS-2026-\d{6}$/);
        const oc = db._doc('atd_ocorrencias', r.os.ocorrencia_id);
        assert.strictEqual(oc.tipo, 'pedido_instalacao');
        assert.strictEqual(oc.origem, 'cadastro');
        assert.strictEqual(oc.contrato_id, 'k1');
        assert.strictEqual(oc.cliente_id, 'c1');
        assert.strictEqual(oc.pop_id, '1');
        assert.deepStrictEqual(oc.os_ids, [r.os.id]);
        assert.strictEqual(oc.protocolo, r.os.protocolo);
        assert.strictEqual(r.ocorrencia.protocolo, oc.protocolo);
        assert.strictEqual(r.os.cliente_nome, 'Ana Teste');
    });

    test('mesma chave (wizard reenviado) = a MESMA OS e a mesma ocorrencia; nada em dobro', async () => {
        const db = banco();
        const s = svc(db);
        const c = chave();
        const a = await s.gerarInstalacao('k1', { chave: c }, ator, equipeOk);
        const antes = { os: db._docs('atd_os').length, oc: db._docs('atd_ocorrencias').length };
        const b = await s.gerarInstalacao('k1', { chave: c }, ator, equipeOk);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.os.id, a.os.id);
        assert.strictEqual(b.ocorrencia.id, a.ocorrencia.id);
        assert.strictEqual(db._docs('atd_os').length, antes.os);
        assert.strictEqual(db._docs('atd_ocorrencias').length, antes.oc);
        await erro(s.gerarInstalacao('k1', { chave: c, prioridade: 'alta' }, ator, equipeOk), 409, 'chave_reusada');
    });

    test('outra chave com instalacao em aberto = 409; contrato cancelado = 409; POP fora = 404', async () => {
        const db = banco();
        const s = svc(db);
        const a = await s.gerarInstalacao('k1', { chave: chave() }, ator, equipeOk);
        await erro(s.gerarInstalacao('k1', { chave: chave() }, ator, equipeOk), 409, 'instalacao_ja_aberta');
        await erro(s.gerarInstalacao('kCanc', { chave: chave() }, ator, equipeOk), 409, 'contrato_sem_instalacao');
        await erro(s.gerarInstalacao('k2', { chave: chave() }, ator, soJme), 404, 'nao_encontrado');
        await erro(s.gerarInstalacao('naoExiste', { chave: chave() }, ator, equipeOk), 404, 'nao_encontrado');
        await erro(s.gerarInstalacao('k1', {}, ator, equipeOk), 400, 'chave_obrigatoria');
        // Cancelada a primeira, pode gerar outra.
        await s.cancelar(a.os.id, { versao: 1, motivo: 'cliente remarcou' }, ator);
        assert.strictEqual((await s.gerarInstalacao('k1', { chave: chave() }, ator, equipeOk)).repetido, false);
    });

    test('validarPedidoInstalacao: agenda sem tecnico, auxiliares, campo desconhecido e dia passado = mensagem', () => {
        assert.strictEqual(OS.validarPedidoInstalacao({}, T0), null);
        assert.strictEqual(OS.validarPedidoInstalacao({ tecnico_id: 'campo', data: HOJE, janela: 'tarde' }, T0), null);
        assert.strictEqual(OS.validarPedidoInstalacao({ tecnico_id: 'campo', auxiliares: ['aux1'] }, T0), null);
        assert.match(OS.validarPedidoInstalacao({ data: HOJE, janela: 'tarde' }, T0), /tecnico/);
        assert.match(OS.validarPedidoInstalacao({ hora: '10:00' }, T0), /horario/);
        assert.match(OS.validarPedidoInstalacao({ auxiliares: ['aux1'] }, T0), /tecnico/);
        assert.match(OS.validarPedidoInstalacao({ tecnico_id: 'campo', auxiliares: ['campo'] }, T0), /duas vezes/);
        assert.match(OS.validarPedidoInstalacao({ pop_id: '1' }, T0), /desconhecido/);
        assert.match(OS.validarPedidoInstalacao({ tecnico_id: 'campo', data: '2026-12-01', janela: 'manha' }, T0), /passou/);
        assert.match(OS.validarPedidoInstalacao([], T0), /objeto/);
    });
});

describe('Cenario: recolhimento vira OS', () => {
    test('a OS e de retirada; ao concluir, o recolhimento fecha e o comodato registra a devolucao', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'tarde' }, ator, equipeOk);
        assert.strictEqual(r.os.motivo, 'recolhimento');
        assert.strictEqual(r.os.recolhimento_id, 'r1');
        assert.deepStrictEqual(r.os.comodato_recolher_ids, ['q1', 'q2']);
        assert.strictEqual(db._doc('atd_ocorrencias', r.os.ocorrencia_id).tipo, 'recolhimento');
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').os_id, r.os.id);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'aberto', 'gerar a OS nao fecha nada');
        await erro(s.gerarRecolhimento('r1', { chave: chave() }, ator, equipeOk), 409, 'recolhimento_com_os');

        const v = await emExecucao(s, r.os);
        const fim = await s.concluir(r.os.id, { versao: v, comodato_devolvido: ['q1'], servico_prestado: 'ONU retirada' }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.deepStrictEqual(fim.recolhimento.comodato_devolvidos, ['q1']);
        const rec = db._doc('cad_recolhimentos', 'r1');
        assert.strictEqual(rec.estado, 'concluido');
        assert.strictEqual(rec.os_id, r.os.id);
        assert.deepStrictEqual(rec.comodato_devolvidos, ['q1']);
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'devolvido');
        assert.strictEqual(db._doc('cad_comodato', 'q2').estado, 'recolhimento_aberto', 'so o item que o tecnico marcou');
        assert.strictEqual(db._doc('atd_os', r.os.id).recolhimento_fechado.estado, 'concluido');
    });

    test('recolhimento so fecha quando a OS conclui: cancelada, pendente ou recusada nao mexem nele', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        // Item que nao e do recolhimento: 400 e NADA muda (nem a OS).
        await erro(s.concluir(r.os.id, { versao: v, comodato_devolvido: ['qOutro'] }, campo), 400, 'comodato_de_outro_recolhimento');
        assert.strictEqual(db._doc('atd_os', r.os.id).status, 'em_execucao');
        await s.pendente(r.os.id, { versao: v, motivo: 'cliente_ausente' }, campo);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'aberto');
        await s.cancelar(r.os.id, { versao: v + 1, motivo: 'cliente devolveu na loja' }, ator);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'aberto');
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'recolhimento_aberto');
        // OS cancelada libera uma OS nova para o mesmo recolhimento.
        assert.strictEqual((await s.gerarRecolhimento('r1', { chave: chave() }, ator, equipeOk)).repetido, false);
    });

    test('concluir sem comodato_devolvido fecha o recolhimento e NAO devolve o comodato (regra da A1)', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        const fim = await s.concluir(r.os.id, { versao: v }, campo);
        assert.deepStrictEqual(fim.recolhimento.comodato_devolvidos, []);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'concluido');
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'recolhimento_aberto');
    });

    test('recolhimento ja fechado por outro caminho: com comodato_devolvido recusa (409 recolhimento_fechado); sem ele conclui e registra', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        await db.collection('cad_recolhimentos').doc('r1').set({ estado: 'concluido' }, { merge: true });
        await erro(s.concluir(r.os.id, { versao: v, comodato_devolvido: true }, campo), 409, 'recolhimento_fechado');
        await erro(s.concluir(r.os.id, { versao: v, comodato_devolvido: ['q1'] }, campo), 409, 'recolhimento_fechado');
        assert.strictEqual(db._doc('atd_os', r.os.id).status, 'em_execucao', 'nao concluiu ao recusar devolucao');
        const fim = await s.concluir(r.os.id, { versao: v }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.strictEqual(fim.recolhimento.ja_estava, 'concluido');
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'recolhimento_aberto');
    });

    test('concluirRecolhimento da A1 recusa (409 recolhimento_com_os) com OS_ENABLED e OS aberta; libera se OS cancelada ou flag desligada', async () => {
        const { criarCadastro } = require('../services/cadastro/contratos');
        const salvo = process.env.OS_ENABLED;
        try {
            process.env.OS_ENABLED = 'true';
            const db = banco();
            const s = svc(db);
            const cad = criarCadastro({ db, agora: () => relogio, alertar: async () => {} });
            const r = await s.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
            await erro(cad.concluirRecolhimento('r1', { nota: 'pela A1', comodato_devolvido: true }, ator), 409, 'recolhimento_com_os');
            assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'aberto');
            // Com OS_ENABLED desligada, comporta-se como antes e fecha mesmo com os_id aberto.
            process.env.OS_ENABLED = 'false';
            const db2 = banco();
            const s2 = svc(db2);
            const cad2 = criarCadastro({ db: db2, agora: () => relogio, alertar: async () => {} });
            await s2.gerarRecolhimento('r1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
            const okOff = await cad2.concluirRecolhimento('r1', { nota: 'flag off' }, ator);
            assert.strictEqual(okOff.estado, 'concluido');
            // Com OS_ENABLED ligada e OS cancelada, A1 volta a poder concluir.
            process.env.OS_ENABLED = 'true';
            await s.cancelar(r.os.id, { versao: 1, motivo: 'cliente trouxe na loja' }, ator);
            const okCanc = await cad.concluirRecolhimento('r1', { nota: 'entregue na loja', comodato_devolvido: true }, ator);
            assert.strictEqual(okCanc.estado, 'concluido');
            assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'devolvido');
        } finally {
            if (salvo === undefined) delete process.env.OS_ENABLED; else process.env.OS_ENABLED = salvo;
        }
    });

    test('recolhimento fechado, inexistente, ou de outro POP', async () => {
        const db = banco();
        const s = svc(db);
        await erro(s.gerarRecolhimento('rFechado', { chave: chave() }, ator, equipeOk), 409, 'recolhimento_fechado');
        await erro(s.gerarRecolhimento('nada', { chave: chave() }, ator, equipeOk), 404, 'nao_encontrado');
        await erro(s.gerarRecolhimento('r1', { chave: chave() }, ator, soJme), 404, 'nao_encontrado');
        // comodato_devolvido em OS que nao veio de recolhimento = 400.
        const os = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, os.os);
        await erro(s.concluir(os.os.id, { versao: v, comodato_devolvido: true }, campo), 400, 'sem_recolhimento');
    });
});

describe('Cenario: comodato na instalacao', () => {
    test('o tecnico conclui informando o serial da ONU entregue: o comodato do contrato registra', async () => {
        const db = banco();
        const auditorias = [];
        const s = svc(db, { auditar: async (reg) => { auditorias.push(reg); return 'a'; } });
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        const fim = await s.concluir(r.os.id, { versao: v, comodato: [{ tipo: 'onu', serial: 'zteg1234abcd', modelo: 'F601' }] }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.strictEqual(fim.comodato.length, 1);
        assert.strictEqual(fim.comodato[0].ok, true);
        const itemId = fim.comodato[0].item.id;
        const item = db._doc('cad_comodato', itemId);
        assert.strictEqual(item.contrato_id, 'k1');
        assert.strictEqual(item.serial, 'ZTEG1234ABCD');
        assert.strictEqual(item.estado, 'com_cliente');
        assert.deepStrictEqual(db._doc('atd_os', r.os.id).comodato_ids, [itemId]);
        assert.ok(dados(db, 'cad_edicoes').some((d) => d.alvo?.tipo === 'comodato_registrar'), 'mesmo registro de operacao da A5');
        assert.strictEqual(auditorias.length, 1);
        assert.deepStrictEqual(auditorias[0].alvo, { contrato: 'k1', comodato: itemId, os_id: r.os.id, os_numero: r.os.numero });
        const eventos = dados(db, `atd_os/${r.os.id}/eventos`);
        assert.ok(eventos.some((e) => e.tipo === 'comodato'));
        // Ofertas: ativar o contrato novo, sem pedir comodato de novo.
        assert.deepStrictEqual(fim.ofertas.ativar_contrato, { contrato_id: 'k1', versao: 3 });
        assert.strictEqual(fim.ofertas.registrar_comodato, undefined);
    });

    test('serial ja em comodato de outro contrato: a OS conclui, a resposta diz o que nao entrou e a oferta traz os itens que falharam', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        const fim = await s.concluir(r.os.id, { versao: v, comodato: [{ tipo: 'onu', serial: 'DUPL00000001' }] }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.strictEqual(fim.comodato[0].ok, false);
        assert.strictEqual(fim.comodato[0].codigo, 'equipamento_em_comodato');
        assert.deepStrictEqual(fim.ofertas.registrar_comodato, {
            contrato_id: 'k1',
            itens: [{ tipo: 'onu', serial: 'DUPL00000001' }],
        });
    });

    test('comodato parcial (1 entrou, 1 falhou): oferta registrar_comodato nao some e traz apenas o item que falhou', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        const fim = await s.concluir(r.os.id, {
            versao: v,
            comodato: [
                { tipo: 'onu', serial: 'ZTEG1111AAAA', modelo: 'F601' },
                { tipo: 'roteador', serial: 'DUPL00000001', modelo: 'Archer' },
            ],
        }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.strictEqual(fim.comodato[0].ok, true);
        assert.strictEqual(fim.comodato[1].ok, false);
        assert.strictEqual(fim.comodato[1].codigo, 'equipamento_em_comodato');
        assert.deepStrictEqual(fim.ofertas.registrar_comodato, {
            contrato_id: 'k1',
            itens: [{ tipo: 'roteador', modelo: 'Archer', serial: 'DUPL00000001' }],
        });
    });

    test('sem comodato no corpo: oferta pre-preenchida com o serial do checklist (nunca automatico)', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        const antes = db._docs('cad_comodato').length;
        const fim = await s.concluir(r.os.id, { versao: v, checklist: { serial_onu: 'zteg 9999 0000' } }, campo);
        assert.strictEqual(db._docs('cad_comodato').length, antes, 'nada registrado sozinho');
        assert.deepStrictEqual(fim.ofertas.registrar_comodato, { contrato_id: 'k1', itens: [{ tipo: 'onu', serial: 'ZTEG99990000' }] });
    });

    test('comodato invalido = 400 antes de concluir; em OS de reparo = 400', async () => {
        const db = banco();
        const s = svc(db);
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        await erro(s.concluir(r.os.id, { versao: v, comodato: [{ tipo: 'nave' }] }, campo), 400, 'comodato_invalido');
        await erro(s.concluir(r.os.id, { versao: v, comodato: [{ tipo: 'onu', serial: 'ABCD1234', valor_reposicao_centavos: 1 }] }, campo), 400, 'comodato_invalido');
        await erro(s.concluir(r.os.id, { versao: v, comodato: 'x' }, campo), 400, 'comodato_invalido');
        assert.strictEqual(db._doc('atd_os', r.os.id).status, 'em_execucao');
        await db.collection('atd_ocorrencias').doc('oRep').set({ contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', em_aberto: true, status: 'aberta', os_ids: [], versao: 1 });
        const reparo = await s.gerar('oRep', { chave: chave(), motivo: 'reparo', tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const vr = await emExecucao(s, reparo.os);
        await erro(s.concluir(reparo.os.id, { versao: vr, comodato: [{ tipo: 'onu', serial: 'ABCD1234' }] }, campo), 400, 'comodato_fora_do_motivo');
    });
});

describe('Cenario: diagnostico na abertura', () => {
    const ocReparo = { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', em_aberto: true, status: 'aberta', os_ids: [], versao: 1, protocolo: '2026-000009' };
    const DIAG = { onu_id: '7001', serial: '48575443AAAA0001', online: false, causa: 'dying-gasp', rotulo: 'Faltou energia na casa', acao: 'cliente', rx: null, texto: 'x'.repeat(5000), caiu_em: '2026-12-07T12:00:00.000Z' };

    test('OS de reparo guarda o estado da ONU naquele momento (online, causa, sinal)', async () => {
        const db = banco({ atd_ocorrencias: { oR: { ...ocReparo } } });
        const pedidos = [];
        const s = svc(db, { diagnosticar: async (k) => { pedidos.push(k); return DIAG; } });
        const r = await s.gerar('oR', { chave: chave(), motivo: 'reparo' }, ator, equipeOk);
        assert.deepStrictEqual(pedidos, ['k1']);
        assert.strictEqual(r.os.diagnostico.causa, 'dying-gasp');
        assert.strictEqual(r.os.diagnostico.online, false);
        assert.strictEqual(r.os.diagnostico.rotulo, 'Faltou energia na casa');
        assert.strictEqual(r.os.diagnostico.texto, undefined, 'o texto cru da OLT nao entra');
        assert.ok(r.os.diagnostico.em);
        assert.strictEqual(db._doc('atd_os', r.os.id).diagnostico.causa, 'dying-gasp');
        assert.strictEqual(db._doc('atd_os', r.os.id).versao, 1, 'retrato nao muda a versao');
        assert.ok(dados(db, `atd_os/${r.os.id}/eventos`).some((e) => e.tipo === 'diagnostico'));
    });

    test('falha, sem dado ou demora: a OS nasce do mesmo jeito, sem diagnostico (e no prazo)', async () => {
        for (const diagnosticar of [
            async () => { throw new Error('SGP fora'); },
            async () => null,
            () => new Promise(() => {}),   // nunca responde: o prazo corta
        ]) {
            const db = banco({ atd_ocorrencias: { oR: { ...ocReparo } } });
            const s = svc(db, { diagnosticar });
            const t = Date.now();
            const r = await s.gerar('oR', { chave: chave(), motivo: 'reparo' }, ator, equipeOk);
            assert.ok(Date.now() - t < 2000, 'nao espera alem do prazo');
            assert.strictEqual(r.os.diagnostico, null);
            assert.strictEqual(db._doc('atd_os', r.os.id).status, 'aberta');
        }
    });

    test('so na OS de reparo, e so na criacao (repetir nao chama de novo)', async () => {
        const db = banco({ atd_ocorrencias: { oR: { ...ocReparo } } });
        let chamadas = 0;
        const s = svc(db, { diagnosticar: async () => { chamadas++; return DIAG; } });
        await s.gerar('oR', { chave: chave(), motivo: 'preventiva' }, ator, equipeOk);
        await s.gerarInstalacao('k1', { chave: chave() }, ator, equipeOk);
        const c = chave();
        await s.gerar('oR', { chave: c, motivo: 'reparo' }, ator, equipeOk);
        const rep = await s.gerar('oR', { chave: c, motivo: 'reparo' }, ator, equipeOk);
        assert.strictEqual(rep.repetido, true);
        assert.strictEqual(chamadas, 1);
    });

    test('osDiagnostico: so le; uma ONU so; contrato sem SGP ou SGP desligado = null', async () => {
        const db = banco();
        const copia = { onus: [{ id: 7001, phy_addr: '48575443aaaa0001' }] };
        const lidos = [];
        const d = criarDiagnosticoOs({
            db, ativo: () => true, agora: () => T0,
            contratoDaCopia: async (_db, id) => { lidos.push(String(id)); return copia; },
            diagnosticar: async (onuId) => ({ online: true, causa: 'LOS', rotulo: 'Perdeu o sinal da fibra', acao: 'tecnico', rx: -21.3, caiuEm: null, voltouEm: null, texto: 'cru', onuIdVisto: onuId }),
        });
        const snap = await d('kSgp');
        assert.deepStrictEqual(lidos, ['100']);
        assert.strictEqual(snap.onu_id, '7001');
        assert.strictEqual(snap.serial, '48575443AAAA0001');
        assert.strictEqual(snap.causa, 'LOS');
        assert.strictEqual(snap.rx, -21.3);
        assert.strictEqual(snap.texto, undefined);
        assert.strictEqual(await d('k1'), null, 'contrato do wizard (sem SGP)');
        copia.onus.push({ id: 7002, phy_addr: 'X' });
        assert.strictEqual(await d('kSgp'), null, 'duas ONUs = ambiguo');
        const desligado = criarDiagnosticoOs({ db, ativo: () => false, contratoDaCopia: async () => { throw new Error('nao devia ler'); } });
        assert.strictEqual(await desligado('kSgp'), null);
        // O modulo so importa leitura (nenhum job de rede).
        const codigo = fs.readFileSync(path.join(__dirname, '..', 'services', 'osDiagnostico.js'), 'utf8');
        assert.ok(!/require\([^)]*(redeJobs|fttxJobs|whatsapp|baileys|oltHuawei)[^)]*\)/i.test(codigo));
    });
});

describe('osRede: OS para acao de rede', () => {
    const osAberta = (extra = {}) => ({ numero: 'OS-2026-000001', contrato_id: 'kSgp', equipe: ['campo'], em_aberto: true, status: 'em_execucao', versao: 3, ...extra });

    test('carregar: equipe ou despacho, POP e OS em aberto; fora disso nao revela', async () => {
        const db = banco({ atd_os: { a: osAberta({ pop_id: '1', pop: 'JME' }), f: osAberta({ pop_id: '1', pop: 'JME', em_aberto: false, status: 'concluida' }) } });
        const ok = await osRede.carregar(db, 'a', { ator: campo });
        assert.strictEqual(ok.os.id, 'a');
        assert.strictEqual(ok.contrato.sgp_contrato_id, '100');
        assert.strictEqual((await osRede.carregar(db, 'a', { ator: { id: 'outro' } })).falha.status, 404);
        assert.strictEqual((await osRede.carregar(db, 'a', { ator: { id: 'outro' }, podeQualquer: true })).os.id, 'a');
        assert.strictEqual((await osRede.carregar(db, 'a', { ator: { id: 'outro' }, podeQualquer: true, podePop: () => false })).falha.status, 404);
        assert.strictEqual((await osRede.carregar(db, 'f', { ator: campo, podePop: () => false })).falha.status, 404, 'POP fora nao revela os_fechada');
        assert.strictEqual((await osRede.carregar(db, 'f', { ator: campo })).falha.corpo.codigo, 'os_fechada');
        assert.strictEqual((await osRede.carregar(db, 'nada', { ator: campo })).falha.status, 404);
        assert.strictEqual((await osRede.carregar(db, { x: 1 }, { ator: campo })).falha.status, 404);
    });

    test('anotarJob: jobs_rede + evento na linha do tempo; anotar duas vezes nao duplica', async () => {
        const db = banco({ atd_os: { a: osAberta() } });
        await osRede.anotarJob(db, 'a', { job_id: 'job-1', acao: 'reset_onu', origem: 'fttx', alvo: { onu: '7001' }, ator: campo, agora: T0 });
        await osRede.anotarJob(db, 'a', { job_id: 'job-1', acao: 'reset_onu', origem: 'fttx', ator: campo, agora: T0 + 1 });
        const os = db._doc('atd_os', 'a');
        assert.strictEqual(os.jobs_rede.length, 1);
        assert.strictEqual(os.jobs_rede[0].job_id, 'job-1');
        assert.strictEqual(os.versao, 3, 'anotar nao muda a versao');
        const ev = dados(db, 'atd_os/a/eventos').filter((e) => e.tipo === 'job_rede');
        assert.strictEqual(ev.length, 1);
        assert.strictEqual(ev[0].acao, 'reset_onu');
    });

    test('exige_os: padrao desligado; ligado so com OS + REDE_ACOES; acesso total nunca; derrubar nunca', () => {
        const salvo = { ...process.env };
        try {
            const campoAcesso = resolverAcesso({ papeis: ['tecnico_campo'], pops: ['*'] });
            const donoAcesso = resolverAcesso({ papeis: ['dono'] });
            delete process.env.REDE_EXIGE_OS;
            process.env.OS_ENABLED = 'true';
            process.env.REDE_ACOES_ENABLED = 'true';
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.reset_onu'), false, 'padrao desligado');
            process.env.REDE_EXIGE_OS = 'true';
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.reset_onu'), true);
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.autorizar_onu'), true);
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.derrubar_sessao'), false);
            assert.strictEqual(osRede.exigeOs(donoAcesso, 'rede.reset_onu'), false);
            process.env.REDE_ACOES_ENABLED = 'false';
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.reset_onu'), false);
            process.env.REDE_ACOES_ENABLED = 'true';
            process.env.OS_ENABLED = 'false';
            assert.strictEqual(osRede.exigeOs(campoAcesso, 'rede.reset_onu'), false);
        } finally {
            for (const k of ['REDE_EXIGE_OS', 'OS_ENABLED', 'REDE_ACOES_ENABLED']) { if (salvo[k] === undefined) delete process.env[k]; else process.env[k] = salvo[k]; }
        }
    });

    test('fronteira: osRede e os.js nao importam rede, SGP ou WhatsApp', () => {
        for (const f of ['osRede.js', 'os.js']) {
            const codigo = fs.readFileSync(path.join(__dirname, '..', 'services', 'atendimento', f), 'utf8');
            assert.ok(!/require\([^)]*(whatsapp|baileys|redeJobs|fttxJobs|fttxService|sgpService|sgpRede|oltHuawei|mensagemService)[^)]*\)/i.test(codigo), f);
        }
    });
});

describe('revisao de fotos dispensadas', () => {
    test('marca revisar=false com quem/quando/nota e evento na linha do tempo; recusa sem dispensa ou ja revisada', async () => {
        const checklists = checklistsVazios();
        checklists.instalacao = [{ id: 'foto_potencia', nome: 'Foto da potencia', tipo: 'foto', obrigatorio: true, ativo: true }];
        const db = banco({ atd_config: { checklists: { valores: checklists, versao: 1 } } });
        const armFora = { disponivel: false };
        const s = svc(db, { armazenamento: armFora });
        const r = await s.gerarInstalacao('k1', { chave: chave(), tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        const v = await emExecucao(s, r.os);
        // Antes de concluir (sem fotos_dispensadas): 409 sem_fotos_dispensadas.
        await erro(s.revisarFotos(r.os.id, { versao: v, nota: 'ok' }, ator), 409, 'sem_fotos_dispensadas');

        const fim = await s.concluir(r.os.id, { versao: v, justificativa_sem_foto: 'Armazenamento fora do ar na hora' }, campo);
        assert.strictEqual(fim.os.fotos_dispensadas.revisar, true);

        await erro(s.revisarFotos(r.os.id, { versao: fim.os.versao, nota: 123 }, ator), 400, 'nota_invalida');
        await erro(s.revisarFotos(r.os.id, { versao: fim.os.versao - 1, nota: 'ok' }, ator), 409, 'versao');

        relogio = T0 + 60000;
        const rev = await s.revisarFotos(r.os.id, { versao: fim.os.versao, nota: 'Foto recebida no grupo' }, ator);
        assert.strictEqual(rev.os.versao, fim.os.versao + 1);
        assert.strictEqual(rev.os.fotos_dispensadas.revisar, false);
        assert.deepStrictEqual(rev.os.fotos_dispensadas.revisada_por, { id: 'atend', nome: 'Atendente' });
        assert.strictEqual(rev.os.fotos_dispensadas.revisada_em, new Date(relogio).toISOString());
        assert.strictEqual(rev.os.fotos_dispensadas.revisada_nota, 'Foto recebida no grupo');
        assert.strictEqual(rev.os.fotos_dispensadas.motivo, 'Armazenamento fora do ar na hora', 'preserva os dados da dispensa');
        const ev = dados(db, `atd_os/${r.os.id}/eventos`).find((e) => e.tipo === 'fotos_revisadas');
        assert.ok(ev, 'evento na linha do tempo');
        assert.strictEqual(ev.texto, 'Foto recebida no grupo');
        assert.strictEqual(ev.por.id, 'atend');
        assert.deepStrictEqual(OS.corpoParaAuditoria('foto_revisao', { versao: 3, nota: 'Conferido', extra: 1 }), { versao: 3, nota: 'Conferido' });
        // Ja revisada: 409 ja_revisada.
        await erro(s.revisarFotos(r.os.id, { versao: rev.os.versao, nota: 'de novo' }, ator), 409, 'ja_revisada');
    });
});
