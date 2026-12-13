// test/atendimentoOs.test.js — servico da fatia E2 (ordens de servico)
//
// Prova: OS so nasce de ocorrencia em aberto com contrato (numero OS-AAAA-NNNNNN,
// POP e endereco do contrato, nunca do corpo); equipe so com quem executa OS e
// ve o POP; agenda dia + janela com AVISO de sobreposicao (nunca bloqueia);
// maquina de estados (transicao proibida = 409; versao velha = 409); quem so
// executa mexe so nas OS em que esta; GPS opcional so no check-in/check-out;
// "Minhas OS do dia"; aviso manual ao cliente (texto final de uma pessoa, chave
// contra clique duplo, telefone nunca do corpo); flag OS_ENABLED desligada por
// padrao; lista com formato fechado e indice declarado para cada consulta; e que
// nada disso escreve na rede ou manda mensagem sozinho.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const { resolverAcesso } = require('../config/papeis');
const escopo = require('../middleware/permissao');

const T0 = Date.parse('2026-12-07T13:00:00Z');   // 10:00 BRT de 07/12
const HOJE = '2026-12-07';
const AMANHA = '2026-12-08';
const ator = { id: 'atend', nome: 'Atendente' };
const popPorId = async (db, id) => ({ id: String(id), nome: { 1: 'JME', 2: 'OURO' }[id] ?? null });
const equipeOk = { acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop) };

const oc = (extra = {}) => ({
    protocolo: '2026-000001', contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', pop: 'JME', status: 'aberta', em_aberto: true,
    prioridade: 'alta', descricao: 'Sem internet', contato: { nome: 'Ana Teste', telefone: '81900000001' }, os_ids: [], versao: 1, ...extra,
});

function banco(extra = {}) {
    return criarFirestoreFalso({
        cad_clientes: { c1: { nome: 'Ana Teste' }, c2: { nome: 'Bia Teste', contatos: { celulares: ['81900000002'] } } },
        cad_contratos: {
            k1: { cliente_id: 'c1', pop_id: '1', endereco_instalacao: { logradouro: 'Rua A', numero: '10', bairro: 'Centro' } },
            k2: { cliente_id: 'c2', pop_id: '2' },
        },
        cad_servicos: { s1: { contrato_id: 'k1' }, s2: { contrato_id: 'k2' } },
        atd_ocorrencias: {
            o1: oc(),
            o2: oc({ protocolo: '2026-000002', contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', pop: 'OURO' }),
            fechada: oc({ status: 'encerrada', em_aberto: false }),
            semContrato: oc({ contrato_id: null, cliente_id: null, pop_id: null }),
        },
        usuarios: {
            campo: { nome: 'Campo', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
            campo2: { nome: 'Campo 2', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
            interno: { nome: 'Interno', papeis: ['tecnico_interno'], pops: ['*'], ativo: true },
            atend: { nome: 'Atendente', papeis: ['atendente'], pops: ['*'], ativo: true },
            ouro: { nome: 'Campo Ouro', papeis: ['tecnico_campo'], pops: ['OURO'], ativo: true },
            off: { nome: 'Saiu', papeis: ['tecnico_campo'], pops: ['*'], ativo: false },
        },
        // Fatia E3: checklist vazio em todo motivo (o checklist tem teste proprio em atendimentoOsChecklist).
        atd_config: { checklists: { valores: Object.fromEntries(CFG.MOTIVOS_CHECKLIST.map((m) => [m, []])), versao: 1 } },
        ...extra,
    });
}

let relogio;
const svc = (db, extra = {}) => OS.criarOs({ db, agora: () => relogio, popPorId, ...extra });
let seq = 0;
const corpo = (extra = {}) => ({ chave: `os-${++seq}-chave`, motivo: 'reparo', ...extra });
const gerar = (s, extra = {}, oid = 'o1') => s.gerar(oid, corpo(extra), ator, equipeOk);
const campo = { id: 'campo', nome: 'Campo' };
const campo2 = { id: 'campo2', nome: 'Campo 2' };

async function erro(promessa, status, codigo) {
    await assert.rejects(promessa, (e) => {
        assert.strictEqual(e.status, status, JSON.stringify(e.corpo));
        if (codigo) assert.strictEqual(e.corpo.codigo, codigo);
        return true;
    });
}

beforeEach(() => { CFG._limparCache(); relogio = T0; });

describe('gerar OS da ocorrencia', () => {
    test('numero OS-AAAA-NNNNNN, POP/endereco/cliente do contrato, ocorrencia ligada, eventos dos dois lados', async () => {
        const db = banco();
        const avisos = [];
        const s = svc(db, { sse: { notificar: (r) => avisos.push(r) } });
        const a = await gerar(s, { pop_id: '2', endereco: 'nao vale' });
        const b = await gerar(s, { motivo: 'instalacao' }, 'o2');
        assert.strictEqual(a.os.numero, 'OS-2026-000001');
        assert.strictEqual(b.os.numero, 'OS-2026-000002');
        assert.strictEqual(a.os.pop_id, '1', 'POP do contrato, nunca do corpo');
        assert.strictEqual(a.os.pop, 'JME');
        assert.deepStrictEqual(a.os.endereco, { logradouro: 'Rua A', numero: '10', bairro: 'Centro' });
        assert.strictEqual(a.os.cliente_nome, 'Ana Teste');
        assert.strictEqual(a.os.contrato_id, 'k1');
        assert.strictEqual(a.os.protocolo, '2026-000001');
        assert.strictEqual(a.os.prioridade, 'alta', 'herda a prioridade da ocorrencia');
        assert.strictEqual(a.os.prazo_em, '2026-12-08T13:00:00.000Z');
        assert.strictEqual(a.os.status, 'aberta');
        assert.strictEqual(a.os.em_aberto, true);
        assert.strictEqual(a.os.versao, 1);
        assert.strictEqual(a.os.corpo_hash, undefined);
        assert.deepStrictEqual(a.sobreposicao, []);
        assert.deepStrictEqual(db._doc('atd_ocorrencias', 'o1').os_ids, [a.os.id]);
        const evOc = db._docs('atd_ocorrencias/o1/eventos');
        assert.strictEqual(evOc.length, 1);
        assert.strictEqual(evOc[0][1].tipo, 'os');
        assert.strictEqual(evOc[0][1].os_id, a.os.id);
        assert.deepStrictEqual(db._docs(`atd_os/${a.os.id}/eventos`).map(([, e]) => e.tipo), ['criada']);
        assert.strictEqual(db._doc('atd_contadores', 'os-2026').ultimo, 2);
        assert.deepStrictEqual(avisos, ['os', 'ocorrencias', 'os', 'ocorrencias']);
    });

    test('com tecnico + agenda nasce agendada; equipe = tecnico + auxiliares', async () => {
        const db = banco();
        const r = await gerar(svc(db), { tecnico_id: 'campo', auxiliares: ['campo2'], data: HOJE, janela: 'manha' });
        assert.strictEqual(r.os.status, 'agendada');
        assert.deepStrictEqual(r.os.agenda, { data: HOJE, janela: 'manha', hora: null });
        assert.strictEqual(r.os.agenda_data, HOJE);
        assert.strictEqual(r.os.tecnico_id, 'campo');
        assert.strictEqual(r.os.tecnico_nome, 'Campo');
        assert.deepStrictEqual(r.os.auxiliares, ['campo2']);
        assert.deepStrictEqual(r.os.equipe, ['campo', 'campo2']);
        assert.deepStrictEqual(db._docs(`atd_os/${r.os.id}/eventos`).map(([, e]) => e.tipo).sort(), ['agendada', 'criada']);
        // so tecnico, sem agenda: aberta
        const s = await gerar(svc(db), { tecnico_id: 'campo' });
        assert.strictEqual(s.os.status, 'aberta');
    });

    test('ocorrencia fechada, sem contrato ou inexistente; motivo, agenda e equipe invalidos', async () => {
        const db = banco();
        const s = svc(db);
        await erro(gerar(s, {}, 'fechada'), 409, 'ocorrencia_fechada');
        await erro(gerar(s, {}, 'semContrato'), 409, 'ocorrencia_sem_contrato');
        await erro(gerar(s, {}, 'nao-existe'), 404, 'nao_encontrado');
        await erro(gerar(s, { motivo: 'visita' }), 400, 'motivo_invalido');
        await erro(gerar(s, { data: HOJE, janela: 'manha' }), 400, 'agenda_sem_tecnico');
        await erro(gerar(s, { tecnico_id: 'campo', data: '2026-12-06', janela: 'manha' }), 400, 'data_passada');
        await erro(gerar(s, { tecnico_id: 'campo', data: '2026-02-30', janela: 'manha' }), 400, 'data_invalida');
        await erro(gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'noite' }), 400, 'janela_invalida');
        await erro(gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'horario' }), 400, 'hora_invalida');
        await erro(gerar(s, { tecnico_id: 'campo', data: '2027-12-07', janela: 'tarde' }), 400, 'data_longe');
        await erro(gerar(s, { tecnico_id: 'campo', auxiliares: ['campo'] }), 400, 'equipe_invalida');
        await erro(gerar(s, { tecnico_id: 'campo', auxiliares: ['a1', 'a2', 'a3', 'a4'] }), 400, 'equipe_invalida');
        await erro(gerar(s, { auxiliares: ['campo'] }), 400, 'equipe_invalida');
        await erro(gerar(s, { tecnico_id: 'off' }), 400, 'equipe_invalida');
        await erro(gerar(s, { tecnico_id: 'fantasma' }), 400, 'equipe_invalida');
        // atendente nao executa OS; tecnico do OURO nao ve o POP JME
        await erro(gerar(s, { tecnico_id: 'atend' }), 409, 'equipe_sem_acesso');
        await erro(gerar(s, { tecnico_id: 'ouro' }), 409, 'equipe_sem_acesso');
        await erro(gerar(s, { tecnico_id: 'campo', auxiliares: ['ouro'] }), 409, 'equipe_sem_acesso');
        assert.ok((await gerar(s, { tecnico_id: 'ouro' }, 'o2')).os.id);
        await erro(gerar(s, { servico_id: 's2' }), 409, 'servico_de_outro_contrato');
        assert.strictEqual((await gerar(s, { servico_id: 's1' })).os.servico_id, 's1');
        await erro(s.gerar('o1', { motivo: 'reparo' }, ator, equipeOk), 400, 'chave_obrigatoria');
        assert.strictEqual(db._docs('atd_os').length, 2, 'so as duas validas gravaram');
    });

    test('POP de quem pede: fora do escopo = 404 (nada grava)', async () => {
        const db = banco();
        const s = svc(db);
        await erro(s.gerar('o1', corpo(), ator, { ...equipeOk, podePop: (p) => p?.id === '2' }), 404, 'nao_encontrado');
        assert.strictEqual(db._docs('atd_os').length, 0);
    });

    test('mesma chave e mesmo corpo = a mesma OS (repetido); outro corpo = 409', async () => {
        const db = banco();
        const s = svc(db);
        const c = corpo();
        const a = await s.gerar('o1', c, ator, equipeOk);
        const b = await s.gerar('o1', c, ator, equipeOk);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.os.id, a.os.id);
        await erro(s.gerar('o1', { ...c, motivo: 'instalacao' }, ator, equipeOk), 409, 'chave_reusada');
        assert.strictEqual(db._docs('atd_os').length, 1);
        assert.deepStrictEqual(db._doc('atd_ocorrencias', 'o1').os_ids, [a.os.id]);
    });
});

describe('maquina de estados e execucao', () => {
    test('caminho feliz: agendar -> a caminho -> check-in (GPS) -> concluir; linha do tempo na ordem', async () => {
        const db = banco();
        const s = svc(db);
        const g = await gerar(s, { tecnico_id: 'campo' });
        const id = g.os.id;
        const ag = await s.agendar(id, { versao: 1, data: HOJE, janela: 'horario', hora: '09:30' }, ator, equipeOk);
        assert.strictEqual(ag.os.status, 'agendada');
        assert.deepStrictEqual(ag.os.agenda, { data: HOJE, janela: 'horario', hora: '09:30' });
        relogio += 1000;
        const c = await s.aCaminho(id, { versao: 2 }, campo);
        assert.strictEqual(c.os.status, 'a_caminho');
        relogio += 1000;
        const ci = await s.checkin(id, { versao: 3, geo: { lat: -23.5505199, lng: -46.6333094, precisao_m: 12.4 } }, campo);
        assert.strictEqual(ci.os.status, 'em_execucao');
        assert.deepStrictEqual(ci.os.checkin, {
            em: new Date(relogio).toISOString(), lat: -23.55052, lng: -46.63331, precisao_m: 12, sem_gps: false, motivo_sem_gps: null, por: { id: 'campo', nome: 'Campo' },
        });
        relogio += 1000;
        const fim = await s.concluir(id, { versao: 4, servico_prestado: 'Conector trocado' }, campo);
        assert.strictEqual(fim.os.status, 'concluida');
        assert.strictEqual(fim.os.em_aberto, false);
        assert.strictEqual(fim.os.servico_prestado, 'Conector trocado');
        assert.strictEqual(fim.os.checkout.sem_gps, true, 'sem geo no check-out = sem_gps');
        assert.strictEqual(fim.os.concluida_em, new Date(relogio).toISOString());
        assert.deepStrictEqual(fim.ocorrencia, { id: 'o1', os_em_aberto: 0, sugerir_encerrar: true });
        assert.strictEqual(db._doc('atd_ocorrencias', 'o1').status, 'aberta', 'concluir OS so OFERECE encerrar a ocorrencia');
        const v = await s.ver(id);
        assert.deepStrictEqual(v.eventos.map((e) => e.tipo), ['criada', 'agendada', 'a_caminho', 'checkin', 'concluida']);
        assert.strictEqual(v.eventos[3].lat, undefined, 'coordenada fica so na OS, nao no evento');
        assert.deepStrictEqual(db._docs('atd_ocorrencias/o1/eventos').map(([, e]) => e.os_evento), ['gerada', 'concluida']);
        // final nao volta
        for (const f of [() => s.agendar(id, { versao: 5, data: HOJE, janela: 'tarde' }, ator, equipeOk), () => s.cancelar(id, { versao: 5, motivo: 'teste' }, ator), () => s.checkin(id, { versao: 5 }, campo)]) {
            await erro(f(), 409, 'transicao_invalida');
        }
    });

    test('transicao proibida = 409; versao velha = 409 com o estado atual; nada muda', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo' });
        await erro(s.aCaminho(os.id, { versao: 1 }, campo), 409, 'transicao_invalida');
        await erro(s.concluir(os.id, { versao: 1 }, campo), 409, 'transicao_invalida');
        await erro(s.pendente(os.id, { versao: 1, motivo: 'cliente_ausente' }, campo), 409, 'transicao_invalida');
        await s.agendar(os.id, { versao: 1, data: HOJE, janela: 'manha' }, ator, equipeOk);
        await assert.rejects(s.aCaminho(os.id, { versao: 1 }, campo), (e) => e.status === 409 && e.corpo.codigo === 'versao' && e.corpo.atual.versao === 2);
        await erro(s.aCaminho(os.id, {}, campo), 400, 'versao_obrigatoria');
        assert.strictEqual(db._doc('atd_os', os.id).status, 'agendada');
        // check-in direto de agendada (esqueceu o "a caminho") vale
        assert.strictEqual((await s.checkin(os.id, { versao: 2 }, campo)).os.status, 'em_execucao');
        await erro(s.atribuir(os.id, { versao: 3, tecnico_id: 'campo2' }, ator, equipeOk), 409, 'os_em_campo');
    });

    test('quem so executa mexe so nas OS em que esta (tecnico ou auxiliar); despacho mexe em qualquer uma', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', auxiliares: ['campo2'], data: HOJE, janela: 'manha' });
        await erro(s.aCaminho(os.id, { versao: 1 }, { id: 'interno' }), 404, 'nao_encontrado');
        await erro(s.comentar(os.id, { chave: 'coment-fora', texto: 'oi' }, { id: 'interno' }), 404, 'nao_encontrado');
        await erro(s.ver(os.id, { ator: { id: 'ouro' }, exigirMembro: true }), 404);
        assert.ok((await s.ver(os.id, { ator: campo2, exigirMembro: true })).os);
        assert.strictEqual((await s.aCaminho(os.id, { versao: 1 }, campo2)).os.status, 'a_caminho', 'auxiliar executa');
        assert.strictEqual((await s.checkin(os.id, { versao: 2 }, { id: 'interno' }, { podeQualquer: true })).os.status, 'em_execucao');
    });

    test('GPS: sem geo = sem_gps com motivo; geo invalida = 400; coordenada com 5 casas', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'tarde' });
        await erro(s.checkin(os.id, { versao: 1, geo: { lat: 91, lng: 0 } }, campo), 400, 'geo_invalida');
        await erro(s.checkin(os.id, { versao: 1, geo: { lat: '-23', lng: '-46' } }, campo), 400, 'geo_invalida');
        await erro(s.checkin(os.id, { versao: 1, geo: { lat: -23, lng: -46, precisao_m: -1 } }, campo), 400, 'geo_invalida');
        await erro(s.checkin(os.id, { versao: 1, geo: [1, 2] }, campo), 400, 'geo_invalida');
        const r = await s.checkin(os.id, { versao: 1, geo: null, motivo_sem_gps: 'negou a permissao' }, campo);
        assert.strictEqual(r.os.checkin.sem_gps, true);
        assert.strictEqual(r.os.checkin.motivo_sem_gps, 'negou a permissao');
        assert.strictEqual(r.os.checkin.lat, null);
    });

    test('pendente: motivo da lista; saindo da execucao grava check-out; reagendar volta a agendada', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await s.checkin(os.id, { versao: 1 }, campo);
        await erro(s.pendente(os.id, { versao: 2, motivo: 'chuva' }, campo), 400, 'motivo_invalido');
        await erro(s.pendente(os.id, { versao: 2, motivo: 'outro' }, campo), 400, 'texto_obrigatorio');
        const p = await s.pendente(os.id, { versao: 2, motivo: 'falta_material', texto: 'Sem conector', geo: { lat: -10, lng: -40 } }, campo);
        assert.strictEqual(p.os.status, 'pendente');
        assert.strictEqual(p.os.em_aberto, true);
        assert.strictEqual(p.os.pendencia.motivo, 'falta_material');
        assert.strictEqual(p.os.checkout.lat, -10);
        await erro(s.aCaminho(os.id, { versao: 3 }, campo), 409, 'transicao_invalida');
        const ag = await s.agendar(os.id, { versao: 3, data: AMANHA, janela: 'tarde', tecnico_id: 'campo2' }, ator, equipeOk);
        assert.strictEqual(ag.os.status, 'agendada');
        assert.strictEqual(ag.os.tecnico_id, 'campo2');
        assert.strictEqual(ag.os.pendencia.motivo, 'falta_material', 'o porque da pendencia continua gravado');
        const tipos = (await s.ver(os.id)).eventos.map((e) => e.tipo);
        assert.deepStrictEqual(tipos.slice(-2), ['pendente', 'reagendada']);
    });

    test('atribuir: antes do campo; tirar tecnico de OS agendada = 409; agendar sem tecnico = 409', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s);
        await erro(s.agendar(os.id, { versao: 1, data: HOJE, janela: 'manha' }, ator, equipeOk), 409, 'sem_tecnico');
        const a = await s.atribuir(os.id, { versao: 1, tecnico_id: 'campo', auxiliares: ['campo2'] }, ator, equipeOk);
        assert.deepStrictEqual(a.os.equipe, ['campo', 'campo2']);
        assert.strictEqual(a.os.status, 'aberta', 'atribuir nao muda status');
        await erro(s.atribuir(os.id, { versao: 2, tecnico_id: 'atend' }, ator, equipeOk), 409, 'equipe_sem_acesso');
        await erro(s.atribuir(os.id, { versao: 2 }, ator, equipeOk), 400, 'equipe_invalida');
        await s.agendar(os.id, { versao: 2, data: HOJE, janela: 'manha' }, ator, equipeOk);
        await erro(s.atribuir(os.id, { versao: 3, tecnico_id: null }, ator, equipeOk), 409, 'sem_tecnico');
        const b = await s.atribuir(os.id, { versao: 3, tecnico_id: 'campo2' }, ator, equipeOk);
        assert.deepStrictEqual(b.os.equipe, ['campo2']);
        const ev = (await s.ver(os.id)).eventos.filter((e) => e.tipo === 'atribuicao');
        assert.deepStrictEqual(ev.map((e) => e.para), [['campo', 'campo2'], ['campo2']]);
    });

    test('cancelar: motivo obrigatorio; evento na OS e na ocorrencia; atualiza contagem de abertas', async () => {
        const db = banco();
        const s = svc(db);
        const a = await gerar(s);
        const b = await gerar(s);
        await erro(s.cancelar(a.os.id, { versao: 1 }, ator), 400, 'motivo_obrigatorio');
        const c = await s.cancelar(a.os.id, { versao: 1, motivo: 'Cliente resolveu sozinho' }, ator);
        assert.strictEqual(c.os.status, 'cancelada');
        assert.strictEqual(c.os.motivo_cancelamento, 'Cliente resolveu sozinho');
        assert.ok(db._docs('atd_ocorrencias/o1/eventos').some(([, e]) => e.os_evento === 'cancelada' && e.os_id === a.os.id));
        await s.agendar(b.os.id, { versao: 1, data: HOJE, janela: 'manha', tecnico_id: 'campo' }, ator, equipeOk);
        await s.checkin(b.os.id, { versao: 2 }, campo);
        const fim = await s.concluir(b.os.id, { versao: 3 }, campo);
        assert.strictEqual(fim.ocorrencia.sugerir_encerrar, true);
    });

    test('concluir com outra OS aberta na ocorrencia nao sugere encerrar', async () => {
        const db = banco();
        const s = svc(db);
        const a = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await gerar(s);
        await s.checkin(a.os.id, { versao: 1 }, campo);
        const fim = await s.concluir(a.os.id, { versao: 2 }, campo);
        assert.deepStrictEqual(fim.ocorrencia, { id: 'o1', os_em_aberto: 1, sugerir_encerrar: false });
    });
});

describe('agenda: sobreposicao e aviso, nunca bloqueio', () => {
    test('mesmo tecnico, mesmo dia e mesma faixa = aviso; horario antes de meio-dia conta como manha', async () => {
        const db = banco();
        const s = svc(db);
        const a = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const b = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'horario', hora: '10:30' });
        assert.strictEqual(b.os.status, 'agendada', 'nao bloqueia');
        assert.deepStrictEqual(b.sobreposicao, [{ usuario_id: 'campo', data: HOJE, faixa: 'manha', total: 1, os: [{ id: a.os.id, numero: a.os.numero, janela: 'manha', hora: null }], ocultas: 0 }]);
        const t = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'tarde' });
        assert.deepStrictEqual(t.sobreposicao, []);
        // auxiliar tambem conta: campo2 vira auxiliar de uma OS de manha
        const c = await gerar(s, { tecnico_id: 'campo2', auxiliares: ['campo'], data: HOJE, janela: 'manha' });
        assert.deepStrictEqual(c.sobreposicao.map((x) => [x.usuario_id, x.total]), [['campo', 2]]);
        // OS fechada nao conta
        await s.cancelar(a.os.id, { versao: 1, motivo: 'duplicada' }, ator);
        const r = await s.agendar(t.os.id, { versao: 1, data: HOJE, janela: 'manha' }, ator, equipeOk);
        assert.deepStrictEqual(r.sobreposicao.map((x) => [x.usuario_id, x.total]), [['campo', 2]]);
    });
});

describe('Minhas OS do dia', () => {
    test('de hoje e atrasadas, a caminho e em execucao, como tecnico ou auxiliar; na ordem do trabalho', async () => {
        const db = banco();
        const s = svc(db);
        // ontem (atrasada) — agendada ontem e o relogio andou um dia
        relogio = T0 - 86400000;
        const ontem = await gerar(s, { tecnico_id: 'campo', data: '2026-12-06', janela: 'tarde' });
        relogio = T0;
        const tarde = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'tarde' });
        const manha = await gerar(s, { tecnico_id: 'campo2', auxiliares: ['campo'], data: HOJE, janela: 'manha' });
        const nove = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'horario', hora: '09:00' });
        const amanha = await gerar(s, { tecnico_id: 'campo', data: AMANHA, janela: 'manha' });
        const execucao = await gerar(s, { tecnico_id: 'campo', data: AMANHA, janela: 'manha' });
        await s.checkin(execucao.os.id, { versao: 1 }, campo);
        const pend = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await s.checkin(pend.os.id, { versao: 1 }, campo);
        await s.pendente(pend.os.id, { versao: 2, motivo: 'cliente_ausente' }, campo);
        const feita = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await s.checkin(feita.os.id, { versao: 1 }, campo);
        await s.concluir(feita.os.id, { versao: 2 }, campo);
        await gerar(s, { tecnico_id: 'campo' });                                        // aberta, sem agenda
        await gerar(s, { tecnico_id: 'campo2', data: HOJE, janela: 'manha' });          // de outro

        const m = await s.minhas(campo);
        assert.strictEqual(m.hoje, HOJE);
        assert.deepStrictEqual(m.itens.map((x) => x.id), [execucao.os.id, ontem.os.id, manha.os.id, nove.os.id, tarde.os.id]);
        assert.strictEqual(m.itens[1].atrasada, true);
        assert.strictEqual(m.itens[2].atrasada, false);
        assert.ok(!m.itens.some((x) => x.id === amanha.os.id), 'agendada para amanha nao entra');
        // uma consulta so, com limite
        const q = db.consultas.filter((c) => c.colecao === 'atd_os' && c.filtros.some(([campoF]) => campoF === 'equipe') && c.filtros.some(([campoF]) => campoF === 'em_aberto'));
        assert.ok(q.length >= 1 && q.every((c) => c.limite));
        // POP tirado do usuario: some
        assert.deepStrictEqual((await s.minhas(campo, { podePop: () => false })).itens, []);
        // sem usuario (token legado) = vazio
        assert.deepStrictEqual((await s.minhas(null)).itens, []);
    });
});

describe('comentario e ver', () => {
    test('comentario so acrescenta; mesma chave nao duplica; em OS fechada vira nota_interna', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const a = await s.comentar(os.id, { chave: 'coment-0001', texto: 'Portao azul' }, campo);
        const b = await s.comentar(os.id, { chave: 'coment-0001', texto: 'Portao azul' }, campo);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(a.evento.id, b.evento.id);
        await erro(s.comentar(os.id, { chave: 'coment-0001', texto: 'outro' }, campo), 409, 'chave_reusada');
        await s.cancelar(os.id, { versao: 1, motivo: 'duplicada' }, ator);
        const n = await s.comentar(os.id, { chave: 'coment-0002', texto: 'era duplicada mesmo' }, ator, { podeQualquer: true });
        assert.strictEqual(n.evento.tipo, 'nota_interna');
        assert.strictEqual(db._doc('atd_os', os.id).status, 'cancelada');
        assert.strictEqual(db._doc('atd_os', os.id).versao, 2, 'comentario nao muda a versao');
    });

    test('ver devolve sgp_contrato_id sem leitura extra quando ja gravado e le o contrato uma vez quando ausente (#36)', async () => {
        const db = banco();
        await db.collection('cad_contratos').doc('k1').set({ cliente_id: 'c1', pop_id: '1', sgp_contrato_id: '456', endereco_instalacao: { logradouro: 'Rua A' } });
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        assert.strictEqual(os.sgp_contrato_id, '456');

        let leiturasContrato = 0;
        const colOriginal = db.collection.bind(db);
        db.collection = (nome) => {
            const c = colOriginal(nome);
            if (nome !== 'cad_contratos') return c;
            const docOriginal = c.doc.bind(c);
            return {
                ...c,
                doc: (id) => {
                    const ref = docOriginal(id);
                    const getOriginal = ref.get.bind(ref);
                    return { ...ref, get: (...a) => { leiturasContrato += 1; return getOriginal(...a); } };
                },
            };
        };

        // Ja gravado na OS: usa sem ler cad_contratos
        const v1 = await s.ver(os.id, { ator: campo, exigirMembro: true });
        assert.strictEqual(v1.os.sgp_contrato_id, '456');
        assert.strictEqual(leiturasContrato, 0);

        // OS antiga sem o campo gravado: le cad_contratos uma vez
        await colOriginal('atd_os').doc(os.id).set({ ...db._doc('atd_os', os.id), sgp_contrato_id: undefined });
        const v2 = await s.ver(os.id, { ator: campo, exigirMembro: true });
        assert.strictEqual(v2.os.sgp_contrato_id, '456');
        assert.strictEqual(leiturasContrato, 1);

        // Contrato sem SGP (wizard): devolve null
        await colOriginal('cad_contratos').doc('k1').set({ cliente_id: 'c1', pop_id: '1', sgp_contrato_id: null });
        const v3 = await s.ver(os.id, { ator: campo, exigirMembro: true });
        assert.strictEqual(v3.os.sgp_contrato_id, null);
        assert.strictEqual(leiturasContrato, 2);
    });
});

describe('lista', () => {
    async function popular() {
        const db = banco();
        const s = svc(db);
        const ids = [];
        for (let i = 0; i < 5; i++) {
            relogio = T0 + i * 1000;
            ids.push((await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' })).os.id);
        }
        relogio = T0 + 10000;
        ids.push((await gerar(s, { motivo: 'instalacao', tecnico_id: 'ouro', data: AMANHA, janela: 'tarde' }, 'o2')).os.id);
        relogio = T0 + 20000;
        return { db, s, ids };
    }

    test('mais nova primeiro, cursor + limite sem repetir nem pular', async () => {
        const { s, ids } = await popular();
        const vistos = [];
        let cursor;
        do {
            const p = await s.listar({ limite: 2, cursor });
            vistos.push(...p.itens.map((x) => x.id));
            cursor = p.proximo;
        } while (cursor);
        assert.deepStrictEqual(vistos, [...ids].reverse());
    });

    test('filtros: status, motivo, tecnico, data, ocorrencia, POP (pedido e escopo), faixa de datas', async () => {
        const { s, ids } = await popular();
        assert.strictEqual((await s.listar({ status: 'agendada' })).itens.length, 6);
        assert.deepStrictEqual((await s.listar({ motivo: 'instalacao' })).itens.map((x) => x.id), [ids[5]]);
        assert.strictEqual((await s.listar({ tecnico_id: 'campo', data: HOJE })).itens.length, 5);
        assert.strictEqual((await s.listar({ ocorrencia_id: 'o2', status: 'em_aberto' })).itens.length, 1);
        assert.strictEqual((await s.listar({ pop_id: '2' })).itens.length, 1);
        assert.strictEqual((await s.listar({}, { popIds: ['1'] })).itens.length, 5);
        assert.deepStrictEqual((await s.listar({}, { popIds: [] })).itens, []);
        const faixa = await s.listar({ de: HOJE, ate: AMANHA, tecnico_id: 'ouro' });
        assert.deepStrictEqual(faixa.itens.map((x) => x.id), [ids[5]]);
        const ordem = await s.listar({ de: HOJE, ate: AMANHA });
        assert.deepStrictEqual(ordem.itens.map((x) => x.agenda_data), [HOJE, HOJE, HOJE, HOJE, HOJE, AMANHA]);
        for (const [f, codigo] of [[{ status: 'x' }, 'status_invalido'], [{ motivo: 'x' }, 'motivo_invalido'], [{ data: '07/12/2026' }, 'data_invalida'],
            [{ de: HOJE }, 'faixa_invalida'], [{ de: AMANHA, ate: HOJE }, 'faixa_invalida'], [{ de: '2026-01-01', ate: '2026-03-01' }, 'faixa_invalida'],
            [{ limite: 0 }, 'limite_invalido'], [{ cursor: 'nao-existe' }, 'cursor_invalido'], [{ tecnico_id: 'a b' }, 'filtro_invalido']]) {
            await erro(s.listar(f), 400, codigo);
        }
    });
});

describe('fronteiras', () => {
    test('a OS nao escreve na rede, no SGP nem manda mensagem: so colecoes do atendimento', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { motivo: 'recolhimento', tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await s.aCaminho(os.id, { versao: 1 }, campo);
        await s.checkin(os.id, { versao: 2 }, campo);
        await s.comentar(os.id, { chave: 'fronteira-1', texto: 'ok' }, campo);
        await s.pendente(os.id, { versao: 3, motivo: 'falta_material' }, campo);
        await s.agendar(os.id, { versao: 4, data: HOJE, janela: 'tarde' }, ator, equipeOk);
        await s.checkin(os.id, { versao: 5 }, campo);
        await s.concluir(os.id, { versao: 6 }, campo);
        const b = await gerar(s, { tecnico_id: 'campo' });
        await s.atribuir(b.os.id, { versao: 1, tecnico_id: 'campo2' }, ator, equipeOk);
        await s.cancelar(b.os.id, { versao: 2, motivo: 'teste' }, ator);
        const escritas = Object.keys(db.escritas.porColecao).map((c) => c.split('/')[0]);
        const permitidas = new Set(['atd_os', 'atd_ocorrencias', 'atd_contadores']);
        assert.deepStrictEqual([...new Set(escritas)].filter((c) => !permitidas.has(c)), []);
        const codigo = fs.readFileSync(path.join(__dirname, '..', 'services', 'atendimento', 'os.js'), 'utf8');
        assert.ok(!/require\([^)]*(whatsapp|baileys|redeJobs|fttxJobs|fttxService|sgpService|sgpRede|oltHuawei|mensagemService)[^)]*\)/i.test(codigo));
    });

    test('auditoria normalizada: sem coordenada, so se o toque teve GPS', () => {
        assert.deepStrictEqual(OS.corpoParaAuditoria('checkin', { versao: 2, geo: { lat: -23.5, lng: -46.6 }, x: 1 }), { versao: 2, com_gps: true });
        assert.deepStrictEqual(OS.corpoParaAuditoria('concluir', { versao: 3, servico_prestado: 'ok', comodato_devolvido: true, motivo_sem_gps: 'negou' }),
            // Fatia E4: a devolucao do comodato (OS de retirada) entra na auditoria.
            { versao: 3, servico_prestado: 'ok', com_gps: false, motivo_sem_gps: 'negou', comodato_devolvido: true });
        assert.deepStrictEqual(OS.corpoParaAuditoria('aviso', { chave: 'abcdefgh', modelo: 'agendada', texto: 'x'.repeat(500), telefone: '81900000009' }),
            { chave: 'abcdefgh', modelo: 'agendada', texto: 'x'.repeat(200) });
        assert.deepStrictEqual(OS.corpoParaAuditoria('gerar', { chave: 'abcdefgh', motivo: 'reparo', tecnico_id: 'campo', auxiliares: ['a', 1], pop_id: '9', endereco: 'x' }),
            { chave: 'abcdefgh', motivo: 'reparo', tecnico_id: 'campo', auxiliares: ['a'] });
    });

    test('maquina de estados declarada: finais nao saem; todo destino e status valido', () => {
        for (const f of OS.FINAIS) assert.deepStrictEqual(OS.TRANSICOES[f], []);
        for (const [de, paras] of Object.entries(OS.TRANSICOES)) {
            assert.ok(OS.STATUS.includes(de));
            for (const p of paras) assert.ok(OS.STATUS.includes(p), `${de} -> ${p}`);
        }
        assert.strictEqual(OS.faixaDe({ janela: 'horario', hora: '11:59' }), 'manha');
        assert.strictEqual(OS.faixaDe({ janela: 'horario', hora: '12:00' }), 'tarde');
    });
});

describe('indices da OS', () => {
    test('toda consulta em atd_os (lista, faixa, minhas, sobreposicao, abertas da ocorrencia) tem indice declarado', async () => {
        const indices = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'firestore.indexes.json'), 'utf8')).indexes
            .filter((i) => i.collectionGroup === 'atd_os')
            .map((i) => i.fields.map((f) => `${f.fieldPath}:${f.arrayConfig === 'CONTAINS' ? 'c' : f.order === 'DESCENDING' ? 'd' : 'a'}`).join(','));
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        await s.minhas(campo);
        await s.checkin(os.id, { versao: 1 }, campo);
        await s.concluir(os.id, { versao: 2 }, campo);
        const filtros = { status: 'agendada', motivo: 'reparo', tecnico_id: 'campo', ocorrencia_id: 'o1', contrato_id: 'k1', data: HOJE };
        const chaves = Object.keys(filtros);
        for (let m = 0; m < (1 << chaves.length); m++) {
            const f = {};
            chaves.forEach((k, i) => { if (m & (1 << i)) f[k] = filtros[k]; });
            for (const variante of [{}, { status: 'em_aberto' }]) {
                for (const pop of [{}, { pop_id: '1' }]) {
                    for (const esc of [null, ['1', '2']]) {
                        for (const faixa of [{}, { de: HOJE, ate: AMANHA }]) {
                            await s.listar({ ...f, ...(f.status ? {} : variante), ...pop, ...faixa }, { popIds: esc });
                        }
                    }
                }
            }
        }
        const formatos = new Set();
        for (const c of db.consultas.filter((x) => x.colecao === 'atd_os')) {
            const iguais = c.filtros.filter(([, op]) => ['==', 'in', 'array-contains'].includes(op)).map(([campoF, op]) => `${campoF}:${op === 'array-contains' ? 'c' : 'a'}`);
            const ordem = c.ordem ? [`${c.ordem[0]}:${c.ordem[1] === 'desc' ? 'd' : 'a'}`] : [];
            const desiguais = c.filtros.filter(([, op]) => ['<', '<=', '>', '>='].includes(op)).map(([campoF]) => `${campoF}:a`);
            for (const d of desiguais) if (!ordem.includes(d)) ordem.push(d);
            formatos.add([...iguais, ...ordem].join(','));
            assert.ok(c.limite, `consulta sem limite: ${JSON.stringify(c.filtros)}`);
        }
        // Um campo so = indice simples automatico do Firestore.
        const semIndice = [...formatos].filter((f) => f.split(',').length > 1 && !indices.includes(f));
        assert.deepStrictEqual(semIndice, [], `consultas sem indice: ${semIndice.join(' | ')}`);
        for (const esperado of ['equipe:c,em_aberto:a', 'equipe:c,agenda_data:a', 'pop_id:a,agenda_data:a', 'status:a,pop_id:a,criada_em:d']) {
            assert.ok(formatos.has(esperado), `formato ${esperado} nao exercitado: ${[...formatos].join(' | ')}`);
        }
        for (const f of formatos) assert.ok(f.split(',').length <= 3, `consulta com filtros demais: ${f}`);
    });
});

describe('aviso manual ao cliente', () => {
    async function agendada(db) {
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'tarde' });
        return { s, os };
    }

    test('previa: texto pronto com as variaveis da OS; telefone do contato; modelo invalido = 400', async () => {
        const db = banco();
        const { s, os } = await agendada(db);
        const p = await s.previaAviso(os.id, 'agendada');
        assert.strictEqual(p.telefone, '81900000001');
        assert.ok(p.texto.includes('Ana!'), p.texto);
        assert.ok(p.texto.includes('07/12/2026'), p.texto);
        assert.ok(p.texto.includes('tarde'), p.texto);
        assert.ok(p.texto.includes('2026-000001'), p.texto);
        await erro(s.previaAviso(os.id, 'a_caminho'), 409, 'modelo_fora_do_status');
        assert.deepStrictEqual(p.modelos, ['agendada', 'livre']);
        await s.aCaminho(os.id, { versao: 1 }, campo);
        assert.ok((await s.previaAviso(os.id, 'a_caminho')).texto.includes('Campo'));
        await erro(s.previaAviso(os.id, 'promocao'), 400, 'modelo_invalido');
        await erro(s.previaAviso(os.id, 'agendada', { ator: { id: 'campo2' }, exigirMembro: true }), 404, 'nao_encontrado');
        assert.strictEqual(OS.textoDoModelo('agendada', { agenda: { data: HOJE, janela: 'horario', hora: '09:30' } }).includes('às 09:30'), true);
    });

    test('enviar: entrega o texto FINAL ao telefone do servidor; evento na OS; mesma chave nao manda de novo', async () => {
        const db = banco();
        const avisos = [];
        const { os } = await agendada(db);
        const s = svc(db, { sse: { notificar: (r) => avisos.push(r) } });
        const entregues = [];
        const entregar = async (tel, t) => { entregues.push([tel, t]); return { sucesso: true }; };
        const corpoAviso = { chave: 'aviso-0001', modelo: 'agendada', texto: 'Texto editado pela pessoa', telefone: '81999999999' };
        const r = await s.registrarAviso(os.id, corpoAviso, ator, { entregar });
        assert.strictEqual(r.repetido, false);
        assert.deepStrictEqual(entregues, [['81900000001', 'Texto editado pela pessoa']], 'telefone do corpo nao vale');
        assert.strictEqual(r.evento.estado, 'enviado');
        const r2 = await s.registrarAviso(os.id, corpoAviso, ator, { entregar });
        assert.strictEqual(r2.repetido, true);
        assert.strictEqual(entregues.length, 1, 'clique duplo nao manda duas vezes');
        await erro(s.registrarAviso(os.id, { ...corpoAviso, texto: 'outro' }, ator, { entregar }), 409, 'chave_reusada');
        const ev = (await s.ver(os.id)).eventos.filter((e) => e.tipo === 'aviso');
        assert.strictEqual(ev.length, 1);
        assert.strictEqual(ev[0].texto, 'Texto editado pela pessoa');
        assert.deepStrictEqual(ev[0].por, { id: 'atend', nome: 'Atendente' });
        assert.strictEqual(db._doc('atd_os', os.id).versao, 1, 'aviso nao muda a versao da OS');
        assert.ok(avisos.includes('os'));
    });

    test('falha na entrega: 502, evento fica como falhou; a mesma chave tenta de novo', async () => {
        const db = banco();
        const { s, os } = await agendada(db);
        const c = { chave: 'aviso-0002', modelo: 'agendada', texto: 'Oi' };
        await erro(s.registrarAviso(os.id, c, ator, { entregar: async () => ({ sucesso: false, erro: 'numero sem WhatsApp' }) }), 502, 'aviso_nao_enviado');
        await erro(s.registrarAviso(os.id, c, ator, { entregar: async () => ({ sucesso: false, indisponivel: true }) }), 503, 'aviso_nao_enviado');
        const ev = db._docs(`atd_os/${os.id}/eventos`).map(([, e]) => e).filter((e) => e.tipo === 'aviso');
        assert.strictEqual(ev[0].estado, 'falhou');
        const ok = await s.registrarAviso(os.id, c, ator, { entregar: async () => ({ sucesso: true }) });
        assert.strictEqual(ok.evento.estado, 'enviado');
    });

    test('regras: executor so avisa OS dele; sem telefone = 409; texto vazio/longo e modelo = 400', async () => {
        const db = banco({ atd_ocorrencias: { o2: oc({ protocolo: '2026-000002', contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', pop: 'OURO', contato: null }) } });
        const s = svc(db);
        const entregar = async () => ({ sucesso: true });
        const { os } = await gerar(s, { tecnico_id: 'ouro' }, 'o2');
        assert.strictEqual((await s.previaAviso(os.id, 'livre')).telefone, '81900000002', 'sem contato: celular do cadastro');
        await s.agendar(os.id, { versao: 1, data: HOJE, janela: 'manha' }, ator, equipeOk);
        await erro(s.registrarAviso(os.id, { chave: 'aviso-0003', modelo: 'agendada', texto: 'oi' }, campo, { exigirMembro: true, entregar }), 404, 'nao_encontrado');
        assert.ok((await s.registrarAviso(os.id, { chave: 'aviso-0003', modelo: 'agendada', texto: 'oi' }, { id: 'ouro', nome: 'Campo Ouro' }, { exigirMembro: true, entregar })).ok);
        await erro(s.registrarAviso(os.id, { chave: 'aviso-0004', modelo: 'x', texto: 'oi' }, ator, { entregar }), 400, 'modelo_invalido');
        await erro(s.registrarAviso(os.id, { chave: 'aviso-0004', modelo: 'agendada', texto: '  ' }, ator, { entregar }), 400, 'texto_obrigatorio');
        await erro(s.registrarAviso(os.id, { chave: 'aviso-0004', modelo: 'agendada', texto: 'x'.repeat(1001) }, ator, { entregar }), 400, 'texto_longo');
        await erro(s.registrarAviso(os.id, { modelo: 'agendada', texto: 'oi' }, ator, { entregar }), 400, 'chave_obrigatoria');
        await erro(s.previaAviso(os.id, 'livre', { ator: { id: 'ouro' }, exigirMembro: true }), 409, 'modelo_fora_do_status');
        await db.collection('atd_os').doc(os.id).set({ contato: null, cliente_id: null }, { merge: true });
        await erro(s.registrarAviso(os.id, { chave: 'aviso-0005', modelo: 'agendada', texto: 'oi' }, ator, { entregar }), 409, 'sem_telefone');
    });
});

describe('flag e datas', () => {
    test('OS_ENABLED desligada por padrao; so "true" liga', () => {
        const antes = process.env.OS_ENABLED;
        delete process.env.OS_ENABLED;
        assert.strictEqual(OS.ligado(), false);
        process.env.OS_ENABLED = '1';
        assert.strictEqual(OS.ligado(), false);
        process.env.OS_ENABLED = 'true';
        assert.strictEqual(OS.ligado(), true);
        if (antes === undefined) delete process.env.OS_ENABLED; else process.env.OS_ENABLED = antes;
    });

    test('rotas de OS reconhecidas pelo portao da flag (e so elas)', () => {
        for (const c of ['/api/atendimento/os', '/api/atendimento/os/', '/api/atendimento/os/minhas', '/api/atendimento/os/x1/checkin',
            '/api/atendimento/os/x1/avisar', '/api/atendimento/ocorrencias/o1/os', '/API/Atendimento/OS/x1', '/api/atendimento/ocorrencias/o1/os/']) {
            assert.ok(OS.ehRotaDeOs(c), c);
        }
        for (const c of ['/api/atendimento/ocorrencias', '/api/atendimento/ocorrencias/o1', '/api/atendimento/ocorrencias/o1/status',
            '/api/atendimento/config', '/api/atendimento/osx', '/api/os', '/api/atendimento/ocorrencias/o1/os/x']) {
            assert.ok(!OS.ehRotaDeOs(c), c);
        }
    });

    test('dia da agenda em BRT: 01:00 UTC ainda e o dia anterior', async () => {
        const db = banco();
        relogio = Date.parse('2026-12-08T01:00:00Z');   // 22:00 BRT de 07/12
        assert.strictEqual(OS.hojeBrt(relogio), HOJE);
        const r = await gerar(svc(db), { tecnico_id: 'campo', data: HOJE, janela: 'tarde' });
        assert.strictEqual(r.os.status, 'agendada', '07/12 ainda e hoje em BRT');
        await erro(gerar(svc(db), { tecnico_id: 'campo', data: '2026-12-06', janela: 'tarde' }), 400, 'data_passada');
    });
});

describe('revisao do PR da E2', () => {
    const entregarOk = async () => ({ sucesso: true });

    test('aviso preso em "enviando" por mais de 2 min: a MESMA chave tenta de novo; antes disso, 409', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const c = { chave: 'aviso-preso-1', modelo: 'agendada', texto: 'Oi' };
        // processo caiu entre a reserva e a marca: entregar nunca volta
        const pendurado = s.registrarAviso(os.id, c, ator, { entregar: () => new Promise(() => {}) });
        await new Promise((ok) => setImmediate(ok));
        const ev = () => db._docs(`atd_os/${os.id}/eventos`).map(([, e]) => e).find((e) => e.tipo === 'aviso');
        assert.strictEqual(ev().estado, 'enviando');
        assert.strictEqual(ev().enviando_desde, new Date(T0).toISOString());
        relogio = T0 + 60 * 1000;
        await erro(s.registrarAviso(os.id, c, ator, { entregar: entregarOk }), 409, 'aviso_em_andamento');
        relogio = T0 + OS.ENVIANDO_MAX_MS + 1000;
        const r = await s.registrarAviso(os.id, c, ator, { entregar: entregarOk });
        assert.strictEqual(r.evento.estado, 'enviado');
        assert.strictEqual(db._docs(`atd_os/${os.id}/eventos`).filter(([, e]) => e.tipo === 'aviso').length, 1, 'mesmo evento, sem duplicar');
        void pendurado;
    });

    test('modelo tem que casar com o status; OS cancelada so aceita "livre" de quem despacha', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const enviar = (modelo, extra = {}, quemA = ator) => s.registrarAviso(os.id, { chave: `m-${++seq}-chave`, modelo, texto: 'Oi' }, quemA, { entregar: entregarOk, ...extra });
        await erro(enviar('a_caminho'), 409, 'modelo_fora_do_status');
        await erro(enviar('concluida'), 409, 'modelo_fora_do_status');
        assert.ok((await enviar('agendada')).ok);
        await erro(enviar('livre', { exigirMembro: true }, campo), 409, 'modelo_fora_do_status');
        await s.aCaminho(os.id, { versao: 1 }, campo);
        await erro(enviar('agendada', { exigirMembro: true }, campo), 409, 'modelo_fora_do_status');
        assert.ok((await enviar('a_caminho', { exigirMembro: true }, campo)).ok, 'tecnico avisa a caminho na OS dele');
        await s.cancelar(os.id, { versao: 2, motivo: 'Cliente desistiu' }, ator);
        for (const m of ['agendada', 'a_caminho', 'concluida']) await erro(enviar(m), 409, 'modelo_fora_do_status');
        await erro(enviar('livre', { exigirMembro: true }, campo), 409, 'modelo_fora_do_status');
        assert.ok((await enviar('livre')).ok, 'despacho avisa o cancelamento com texto livre');
    });

    test('teto: 5 avisos por hora por OS (429); passou a hora, libera; nao muda a versao', async () => {
        const db = banco();
        const s = svc(db);
        const { os } = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const enviar = () => s.registrarAviso(os.id, { chave: `teto-${++seq}-chave`, modelo: 'agendada', texto: 'Oi' }, ator, { entregar: entregarOk });
        for (let i = 0; i < OS.AVISOS_POR_HORA; i++) { relogio = T0 + i * 1000; await enviar(); }
        await erro(enviar(), 429, 'avisos_demais');
        assert.strictEqual(db._doc('atd_os', os.id).versao, 1);
        relogio = T0 + 60 * 60 * 1000 + 1000;
        assert.ok((await enviar()).ok);
    });

    test('sobreposicao nao revela OS de POP fora do acesso: conta no total, sem id nem numero', async () => {
        const db = banco();
        const s = svc(db);
        const jme = await gerar(s, { tecnico_id: 'campo', data: HOJE, janela: 'manha' });
        const ouro = await s.gerar('o2', corpo({ tecnico_id: 'campo', data: HOJE, janela: 'manha' }), ator, { ...equipeOk, podePop: (p) => p?.id === '2' });
        assert.deepStrictEqual(ouro.sobreposicao, [{ usuario_id: 'campo', data: HOJE, faixa: 'manha', total: 1, os: [], ocultas: 1 }]);
        assert.ok(!JSON.stringify(ouro.sobreposicao).includes(jme.os.id));
        const ag = await s.agendar(ouro.os.id, { versao: 1, data: HOJE, janela: 'manha' }, ator, { ...equipeOk, podePop: (p) => p?.id === '2' });
        assert.strictEqual(ag.sobreposicao[0].ocultas, 1);
        assert.deepStrictEqual(ag.sobreposicao[0].os, []);
    });

    test('gerar repetido (mesma chave) tambem passa pelo POP: tirou o POP, 404', async () => {
        const db = banco();
        const s = svc(db);
        const c = corpo();
        await s.gerar('o1', c, ator, equipeOk);
        await erro(s.gerar('o1', c, ator, { ...equipeOk, podePop: (p) => p?.id === '2' }), 404, 'nao_encontrado');
        assert.strictEqual((await s.gerar('o1', c, ator, equipeOk)).repetido, true);
    });

    test('lista com acesso a mais de 30 POPs = 400 (nao corta calado)', async () => {
        const s = svc(banco());
        const muitos = Array.from({ length: 31 }, (_, i) => String(i + 1));
        await erro(s.listar({}, { popIds: muitos }), 400, 'pops_demais');
        assert.ok((await s.listar({}, { popIds: muitos.slice(0, 30) })).ok);
    });
});
