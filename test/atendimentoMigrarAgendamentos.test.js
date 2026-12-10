// test/atendimentoMigrarAgendamentos.test.js — migracao de `agendamentos` (fatia E2)
//
// Prova: simula por padrao (nada gravado); so os futuros 'agendado' (dia em
// BRT) viram ocorrencia + OS aberta com a agenda e sem tecnico; contrato/POP
// pelo cliente da lista de cobranca, senao pelo telefone, senao null; o
// agendamento nunca muda de status (so ganha `migrado_para`); rodar duas vezes
// nao duplica nem gasta numero; e a migracao nao manda mensagem.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const { migrarAgendamentos, mapear } = require('../services/atendimento/migrarAgendamentos');

const T0 = Date.parse('2026-12-08T01:00:00Z');   // 22:00 BRT de 07/12: "hoje" ainda e 07/12
const agora = () => T0;
const popPorId = async (db, id) => ({ id: String(id), nome: { 1: 'JME', 2: 'OURO' }[id] ?? null });

function banco() {
    return criarFirestoreFalso({
        cad_contratos: {
            k1: { cliente_id: 'c1', pop_id: '1', cobranca_cliente_id: 'cob1', endereco_instalacao: { logradouro: 'Rua Ficticia', numero: '1' } },
            k2: { cliente_id: 'c2', pop_id: '2' },
        },
        cad_clientes: { c2: { nome: 'Bia Teste', contatos: { celulares: ['81900000002'] } } },
        agendamentos: {
            a1: { data: '2026-12-07', periodo: 'manha', cliente_id: 'cob1', cliente_nome: 'Ana Teste', numero: '5581900000001', endereco: 'Rua Ficticia, 1', status: 'agendado', criado_em: '2026-12-01T12:00:00.000Z' },
            a2: { data: '2026-12-10', periodo: 'noite', cliente_id: null, cliente_nome: 'Bia Teste', numero: '81900000002', endereco: 'Av Teste, 2', status: 'agendado', criado_em: '2026-12-02T12:00:00.000Z' },
            a3: { data: '2026-12-11', periodo: 'tarde', cliente_id: null, cliente_nome: 'Sem Casamento', numero: '81900000099', status: 'agendado', criado_em: '2026-12-03T12:00:00.000Z' },
            passado: { data: '2026-12-06', periodo: 'tarde', cliente_nome: 'Ontem', numero: '81900000003', status: 'agendado' },
            feito: { data: '2026-12-09', periodo: 'tarde', cliente_nome: 'Feito', numero: '81900000004', status: 'concluido' },
            cancelado: { data: '2026-12-09', periodo: 'tarde', cliente_nome: 'Cancelado', numero: '81900000005', status: 'cancelado' },
        },
    });
}

beforeEach(() => CFG._limparCache());

describe('migrar agendamentos', () => {
    test('simula por padrao: conta, mostra contrato/POP e nao grava nada', async () => {
        const db = banco();
        const r = await migrarAgendamentos(db, { agora, popPorId });
        assert.strictEqual(r.gravar, false);
        assert.strictEqual(r.hoje, '2026-12-07');
        assert.strictEqual(r.lidos, 4, 'so os agendado');
        assert.strictEqual(r.passados, 1);
        assert.strictEqual(r.migraveis, 3);
        assert.strictEqual(r.migrados, 0);
        assert.strictEqual(db.escritas.total, 0);
        const porId = Object.fromEntries(r.itens.map((x) => [x.agendamento, x]));
        assert.strictEqual(porId.a1.contrato_id, 'k1');
        assert.strictEqual(porId.a1.pop_id, '1');
        assert.strictEqual(porId.a3.pop_id, null);
        assert.deepStrictEqual(r.sem_contrato.sort(), ['a2', 'a3'], 'sem contrato sai no relatorio');
        assert.strictEqual(porId.a1.sem_contrato, false);
        assert.ok(db.consultas.every((c) => c.limite), 'toda consulta com limite');
    });

    test('--gravar: ocorrencia + OS aberta com agenda e sem tecnico; agendamento so ganha migrado_para', async () => {
        const db = banco();
        const r = await migrarAgendamentos(db, { gravar: true, agora, popPorId });
        assert.strictEqual(r.migrados, 3);
        const os = db._doc('atd_os', 'mig-agendamentos-a1');
        const oc = db._doc('atd_ocorrencias', 'mig-agendamentos-a1');
        assert.ok(os && oc);
        assert.strictEqual(os.status, 'aberta');
        assert.strictEqual(os.em_aberto, true);
        assert.deepStrictEqual(os.agenda, { data: '2026-12-07', janela: 'manha', hora: null });
        assert.strictEqual(os.agenda_data, '2026-12-07');
        assert.deepStrictEqual(os.equipe, []);
        assert.strictEqual(os.contrato_id, 'k1');
        assert.strictEqual(os.cliente_id, 'c1');
        assert.strictEqual(os.pop_id, '1');
        assert.strictEqual(os.pop, 'JME');
        assert.deepStrictEqual(os.endereco, { logradouro: 'Rua Ficticia', numero: '1' });
        assert.strictEqual(os.ocorrencia_id, 'mig-agendamentos-a1');
        assert.strictEqual(os.protocolo, oc.protocolo);
        assert.match(os.numero, /^OS-2026-\d{6}$/);
        assert.deepStrictEqual(oc.os_ids, ['mig-agendamentos-a1']);
        assert.deepStrictEqual(oc.legado, { colecao: 'agendamentos', id: 'a1', criado_em: '2026-12-01T12:00:00.000Z' });
        assert.strictEqual(os.versao, 1);
        assert.strictEqual(os.sem_contrato, false);
        // prazo e criacao da migracao; data original guardada no legado
        assert.strictEqual(os.criada_em, new Date(T0).toISOString());
        assert.strictEqual(os.prazo_em, new Date(T0 + 48 * 3600 * 1000).toISOString());
        assert.strictEqual(os.legado.criado_em, '2026-12-01T12:00:00.000Z');
        assert.strictEqual(db._doc('atd_os', 'mig-agendamentos-a2').sem_contrato, true);
        assert.deepStrictEqual(r.sem_contrato.sort(), ['a2', 'a3']);
        // noite vira horario 18:00; telefone casa POP 2
        const n = db._doc('atd_os', 'mig-agendamentos-a2');
        assert.deepStrictEqual(n.agenda, { data: '2026-12-10', janela: 'horario', hora: '18:00' });
        assert.strictEqual(n.contrato_id, null);
        assert.strictEqual(n.endereco_texto, 'Av Teste, 2');
        // sem casamento: POP null
        assert.strictEqual(db._doc('atd_os', 'mig-agendamentos-a3').pop_id, null);
        // agendamento nao muda de status; passado/concluido/cancelado ficam
        const a1 = db._doc('agendamentos', 'a1');
        assert.strictEqual(a1.status, 'agendado');
        assert.strictEqual(a1.migrado_para.os, 'mig-agendamentos-a1');
        for (const id of ['passado', 'feito', 'cancelado']) assert.strictEqual(db._doc('agendamentos', id).migrado_para, undefined, id);
        assert.strictEqual(db._docs('atd_os').length, 3);
        assert.deepStrictEqual(db._docs('atd_os/mig-agendamentos-a1/eventos').map(([, e]) => e.tipo), ['migrada']);
        // escritas so no atendimento e no proprio agendamento
        const colecoes = new Set(Object.keys(db.escritas.porColecao).map((c) => c.split('/')[0]));
        assert.deepStrictEqual([...colecoes].filter((c) => !['atd_os', 'atd_ocorrencias', 'atd_contadores', 'agendamentos'].includes(c)), []);
    });

    test('rodar duas vezes nao duplica nem gasta numero', async () => {
        const db = banco();
        await migrarAgendamentos(db, { gravar: true, agora, popPorId });
        const contadores = JSON.stringify(db._docs('atd_contadores'));
        const r = await migrarAgendamentos(db, { gravar: true, agora, popPorId });
        assert.strictEqual(r.migrados, 0);
        assert.strictEqual(r.ja_migrados, 3);
        assert.strictEqual(db._docs('atd_os').length, 3);
        assert.strictEqual(JSON.stringify(db._docs('atd_contadores')), contadores);
    });

    test('periodo desconhecido cai em manha; criada_em da migracao, original no legado; numero via OS.numeroDe', () => {
        const { os, ocorrencia } = mapear('x', { data: '2026-12-09', periodo: 'madrugada', numero: '81900000001', criado_em: '2026-12-01T00:00:00Z' },
            { contrato_id: null, cliente_id: null, pop_id: null, endereco: null }, { normal: 48 }, '2026-12-07T13:00:00.000Z');
        assert.deepStrictEqual(os.agenda, { data: '2026-12-09', janela: 'manha', hora: null });
        assert.strictEqual(ocorrencia.criada_em, '2026-12-07T13:00:00.000Z');
        assert.strictEqual(ocorrencia.legado.criado_em, '2026-12-01T00:00:00.000Z');
        assert.strictEqual(os.sem_contrato, true);
        assert.strictEqual(OS.numeroDe(2026, 7), 'OS-2026-000007');
    });

    test('o script simula por padrao e so grava com --gravar', () => {
        const codigo = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'migrarAgendamentos.js'), 'utf8');
        assert.ok(/const gravar = process\.argv\.includes\('--gravar'\)/.test(codigo));
    });

    test('ano do numero e do protocolo e o da migracao, mesmo com agendamento criado no ano anterior', async () => {
        const db = criarFirestoreFalso({
            agendamentos: { velho: { data: '2027-01-05', periodo: 'tarde', numero: '81900000006', status: 'agendado', criado_em: '2025-11-30T12:00:00.000Z' } },
        });
        await migrarAgendamentos(db, { gravar: true, agora, popPorId });
        const os = db._doc('atd_os', 'mig-agendamentos-velho');
        assert.match(os.numero, /^OS-2026-/);
        assert.match(os.protocolo, /^2026-/);
        assert.strictEqual(os.legado.criado_em, '2025-11-30T12:00:00.000Z');
        assert.strictEqual(db._doc('atd_contadores', '2025'), undefined, 'nao mexe no contador de 2025');
    });
});
