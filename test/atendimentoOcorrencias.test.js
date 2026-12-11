// test/atendimentoOcorrencias.test.js — servico da fatia E1 (ocorrencias)
//
// Prova: protocolo AAAA-NNNNNN unico mesmo com duas aberturas ao mesmo tempo
// (transacao com concorrencia otimista, como o Firestore); POP sempre do
// contrato (o corpo nunca escolhe); SLA pela prioridade; maquina de estados
// (transicao proibida = 409); versao velha = 409; chave de idempotencia; fila
// com filtros, cursor e "atrasadas"; cadastros com semente e "nunca apaga item";
// e que nada em services/atendimento fala com WhatsApp, rede ou SGP.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const CFG = require('../services/atendimento/config');
const OC = require('../services/atendimento/ocorrencias');

const T0 = Date.parse('2026-12-07T13:00:00Z');   // 10:00 BRT
const ator = { id: 'atend', nome: 'Atendente' };
const popPorId = async (db, id) => ({ id: String(id), nome: { 1: 'JME', 2: 'OURO' }[id] ?? null });

function banco() {
    return criarFirestoreFalso({
        cad_clientes: { c1: { nome: 'Ana' }, c2: { nome: 'Bia' }, c3: { nome: 'Sem contrato' } },
        cad_contratos: {
            k1: { cliente_id: 'c1', pop_id: '1' },
            k2: { cliente_id: 'c2', pop_id: '2' },
            k3: { cliente_id: 'c2', pop_id: '1' },
        },
        usuarios: {
            tec: { nome: 'Tecnico', papeis: ['tecnico_interno'], pops: ['*'], ativo: true },
            ouro: { nome: 'Atend Ouro', papeis: ['atendente'], pops: ['OURO'], ativo: true },
            rec: { nome: 'Recebedor', papeis: ['recebedor'], pops: ['*'], ativo: true },
            socio: { nome: 'Socio', papeis: ['socio_pop'], pops: ['*'], ativo: true },
            campo: { nome: 'Campo', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
            off: { nome: 'Saiu', papeis: ['atendente'], pops: ['*'], ativo: false },
        },
    });
}

let relogio;
const svc = (db, extra = {}) => OC.criarOcorrencias({ db, agora: () => relogio, popPorId, ...extra });
const base = (extra = {}) => ({ chave: `ch-${Math.random().toString(36).slice(2, 12)}`, tipo: 'sem_conexao', descricao: 'Sem internet desde ontem', contrato_id: 'k1', ...extra });

beforeEach(() => { CFG._limparCache(); relogio = T0; });

describe('abrir', () => {
    test('protocolo AAAA-NNNNNN em sequencia, POP do contrato, SLA da prioridade do tipo', async () => {
        const db = banco();
        const s = svc(db);
        const a = await s.abrir(base(), ator);
        const b = await s.abrir(base({ tipo: 'lentidao', contrato_id: 'k2' }), ator);
        assert.strictEqual(a.ocorrencia.protocolo, '2026-000001');
        assert.strictEqual(b.ocorrencia.protocolo, '2026-000002');
        assert.strictEqual(a.ocorrencia.pop_id, '1');
        assert.strictEqual(a.ocorrencia.pop, 'JME');
        assert.strictEqual(a.ocorrencia.cliente_id, 'c1');
        assert.strictEqual(a.ocorrencia.setor, 'suporte');
        assert.strictEqual(a.ocorrencia.prioridade, 'alta');                 // padrao do tipo sem_conexao
        assert.strictEqual(a.ocorrencia.prazo_em, '2026-12-08T13:00:00.000Z'); // alta = 24 h
        assert.strictEqual(b.ocorrencia.prazo_em, '2026-12-09T13:00:00.000Z'); // normal = 48 h
        assert.strictEqual(a.ocorrencia.status, 'aberta');
        assert.strictEqual(a.ocorrencia.versao, 1);
        assert.strictEqual(a.ocorrencia.corpo_hash, undefined);
        const ev = db._docs(`atd_ocorrencias/${a.ocorrencia.id}/eventos`);
        assert.strictEqual(ev.length, 1);
        assert.strictEqual(ev[0][1].tipo, 'aberta');
        assert.deepStrictEqual(db._doc('atd_contadores', '2026'), { ultimo: 2, atualizado_em: new Date(T0).toISOString() });
    });

    test('ano do protocolo em BRT: 31/12 22h BRT ainda e do ano velho', async () => {
        relogio = Date.parse('2027-01-01T01:00:00Z');
        const r = await svc(banco()).abrir(base(), ator);
        assert.strictEqual(r.ocorrencia.protocolo, '2026-000001');
    });

    test('POP nunca vem do corpo: pop_id e pop mandados sao ignorados', async () => {
        const r = await svc(banco()).abrir(base({ pop_id: '2', pop: 'OURO' }), ator);
        assert.strictEqual(r.ocorrencia.pop_id, '1');
        assert.strictEqual(r.ocorrencia.pop, 'JME');
    });

    test('cliente sem contrato escolhido: POP so se todos os contratos forem do mesmo', async () => {
        const s = svc(banco());
        const um = await s.abrir(base({ contrato_id: undefined, cliente_id: 'c1' }), ator);
        assert.strictEqual(um.ocorrencia.pop_id, '1');
        const dois = await s.abrir(base({ contrato_id: undefined, cliente_id: 'c2' }), ator);
        assert.strictEqual(dois.ocorrencia.pop_id, null);
        const nenhum = await s.abrir(base({ contrato_id: undefined, cliente_id: 'c3' }), ator);
        assert.strictEqual(nenhum.ocorrencia.pop_id, null);
    });

    test('contrato de outro cliente = 409; contrato/cliente inexistente = 404', async () => {
        const s = svc(banco());
        await assert.rejects(s.abrir(base({ cliente_id: 'c2' }), ator), (e) => e.status === 409 && e.corpo.codigo === 'contrato_de_outro_cliente');
        await assert.rejects(s.abrir(base({ contrato_id: 'nao-existe' }), ator), (e) => e.status === 404);
        await assert.rejects(s.abrir(base({ contrato_id: undefined, cliente_id: 'nao-existe' }), ator), (e) => e.status === 404);
    });

    test('contato sem cadastro e permitido; sem cliente nem contato = 400', async () => {
        const s = svc(banco());
        const r = await s.abrir(base({ contrato_id: undefined, contato: { nome: 'Joao', telefone: '(81) 99999-0000' }, origem: 'whatsapp', conversa_numero: '5581999990000' }), ator);
        assert.strictEqual(r.ocorrencia.cliente_id, null);
        assert.deepStrictEqual(r.ocorrencia.contato, { nome: 'Joao', telefone: '81999990000' });
        assert.strictEqual(r.ocorrencia.conversa_numero, '5581999990000');
        assert.strictEqual(r.ocorrencia.pop_id, null);
        await assert.rejects(s.abrir(base({ contrato_id: undefined }), ator), (e) => e.status === 400 && e.corpo.codigo === 'sem_cliente');
    });

    test('POP restrito: nao existe, outro cliente, outro POP e cliente sem POP dao o MESMO 404', async () => {
        const s = svc(banco());
        const soOuro = (pop) => pop !== null && pop.nome === 'OURO';
        const r = { podePop: soOuro, restrito: true };
        const mesmo404 = (e) => e.status === 404 && e.corpo.codigo === 'nao_encontrado' && e.corpo.erro === 'Nao encontrado';
        await assert.rejects(s.abrir(base(), ator, r), mesmo404);                                          // outro POP
        await assert.rejects(s.abrir(base({ contrato_id: 'nao-existe' }), ator, r), mesmo404);             // nao existe
        await assert.rejects(s.abrir(base({ cliente_id: 'c2' }), ator, r), mesmo404);                      // k1 e de outro cliente E outro POP
        await assert.rejects(s.abrir(base({ contrato_id: undefined, cliente_id: 'nao' }), ator, r), mesmo404);
        await assert.rejects(s.abrir(base({ contrato_id: undefined, cliente_id: 'c1' }), ator, r), mesmo404); // cliente de outro POP
        await assert.rejects(s.abrir(base({ contrato_id: undefined, cliente_id: 'c3' }), ator, r), mesmo404); // cliente sem POP
        // contrato do POP dele mas de outro cliente: tambem 404 (POP conferido antes)
        await assert.rejects(s.abrir(base({ contrato_id: 'k2', cliente_id: 'c1' }), ator, r), mesmo404);
        // sem restricao, os codigos especificos continuam
        await assert.rejects(s.abrir(base({ contrato_id: 'k2', cliente_id: 'c1' }), ator), (e) => e.status === 409);
    });

    test('escopo de POP de quem abre: fora = 404; sem POP e restrito = 403', async () => {
        const s = svc(banco());
        const soOuro = (pop) => pop !== null && pop.nome === 'OURO';
        await assert.rejects(s.abrir(base(), ator, { podePop: soOuro }), (e) => e.status === 404);
        await assert.rejects(s.abrir(base({ contrato_id: undefined, contato: { nome: 'X' } }), ator, { podePop: soOuro }), (e) => e.status === 403 && e.corpo.codigo === 'pop_negado');
        const ok = await s.abrir(base({ contrato_id: 'k2' }), ator, { podePop: soOuro });
        assert.strictEqual(ok.ocorrencia.pop, 'OURO');
    });

    test('cadastro: tipo, setor, origem e tag inexistentes ou inativos = 400', async () => {
        const db = banco();
        const s = svc(db);
        await assert.rejects(s.abrir(base({ tipo: 'nada' }), ator), (e) => e.corpo.campo === 'tipo');
        await assert.rejects(s.abrir(base({ setor: 'nada' }), ator), (e) => e.corpo.campo === 'setor');
        await assert.rejects(s.abrir(base({ origem: 'pombo' }), ator), (e) => e.corpo.campo === 'origem');
        await assert.rejects(s.abrir(base({ classificacoes: ['nada'] }), ator), (e) => e.corpo.campo === 'classificacoes');
        await assert.rejects(s.abrir(base({ prioridade: 'urgentissima' }), ator), (e) => e.corpo.codigo === 'prioridade_invalida');
        await assert.rejects(s.abrir(base({ descricao: '   ' }), ator), (e) => e.corpo.codigo === 'descricao_obrigatoria');
        await assert.rejects(s.abrir(base({ chave: 'x' }), ator), (e) => e.corpo.codigo === 'chave_obrigatoria');
        const itens = [...CFG.SEMENTE.setores, { id: 'noc', nome: 'NOC', ativo: false }];
        await CFG.atualizar(db, 'setores', { versao: 0, itens }, ator);
        await assert.rejects(s.abrir(base({ setor: 'noc' }), ator), (e) => e.corpo.campo === 'setor');
    });

    test('mesma chave e mesmo corpo = mesma ocorrencia (repetido); outro corpo = 409', async () => {
        const db = banco();
        const s = svc(db);
        const c = base();
        const a = await s.abrir(c, ator);
        const b = await s.abrir({ ...c }, ator);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.ocorrencia.id, a.ocorrencia.id);
        assert.strictEqual(db._docs('atd_ocorrencias').length, 1);
        assert.strictEqual(db._doc('atd_contadores', '2026').ultimo, 1);
        await assert.rejects(s.abrir({ ...c, descricao: 'outra coisa' }, ator), (e) => e.status === 409 && e.corpo.codigo === 'chave_reusada');
    });

    test('SSE: avisa "ocorrencias" a cada escrita nova, nao no repetido', async () => {
        const avisos = [];
        const s = svc(banco(), { sse: { notificar: (r) => avisos.push(r) } });
        const c = base();
        await s.abrir(c, ator);
        await s.abrir(c, ator);
        assert.deepStrictEqual(avisos, ['ocorrencias']);
    });
});

// Firestore com concorrencia otimista por cima do firestoreTx: leitura fora da
// trava, commit dentro dela; se um doc lido mudou, a transacao refaz (como o real).
function comConcorrencia(inner) {
    let fila = Promise.resolve();
    let refeitas = 0;
    const db = Object.create(inner);
    db.runTransaction = async (fn) => {
        for (let tentativa = 0; tentativa < 20; tentativa++) {
            const lidos = new Map();
            const ops = [];
            const tx = {
                async get(ref) {
                    const s = await ref.get();
                    if (ref.path) lidos.set(ref.path, JSON.stringify(inner.ler(ref.path) ?? null));
                    await new Promise((ok) => setImmediate(ok));   // abre a janela da corrida
                    return s;
                },
                set: (ref, d, o) => { ops.push(['set', ref, d, o]); return tx; },
                update: (ref, d) => { ops.push(['update', ref, d]); return tx; },
                delete: (ref) => { ops.push(['delete', ref]); return tx; },
            };
            const r = await fn(tx);
            let conflito = false;
            const vez = fila.then(async () => {
                for (const [p, j] of lidos) if (JSON.stringify(inner.ler(p) ?? null) !== j) { conflito = true; return; }
                await inner.runTransaction(async (itx) => { for (const [op, ...args] of ops) itx[op](...args); });
            });
            fila = vez.catch(() => {});
            await vez;
            if (!conflito) return r;
            refeitas++;
        }
        throw new Error('transacao: muitas tentativas');
    };
    db.refeitas = () => refeitas;
    return db;
}

describe('protocolo sob concorrencia', () => {
    test('duas (e dez) aberturas ao mesmo tempo nunca pegam o mesmo numero', async () => {
        const db = comConcorrencia(criarFirestoreTx({}));
        const s = OC.criarOcorrencias({ db, agora: () => T0, popPorId });
        const corpos = Array.from({ length: 10 }, (_, i) => ({ chave: `simult-${i}-xyz`, tipo: 'outro', descricao: `caso ${i}`, contato: { nome: `P${i}` } }));
        const rs = await Promise.all(corpos.map((c) => s.abrir(c, ator)));
        const protocolos = rs.map((r) => r.ocorrencia.protocolo);
        assert.strictEqual(new Set(protocolos).size, 10, protocolos.join(','));
        assert.deepStrictEqual([...protocolos].sort(), Array.from({ length: 10 }, (_, i) => OC.protocoloDe(2026, i + 1)));
        assert.ok(db.refeitas() > 0, 'a corrida aconteceu (alguma transacao refez)');
        assert.strictEqual(db.ler('atd_contadores/2026').ultimo, 10);
    });
});

describe('status, responsavel, comentario e classificacao', () => {
    async function nova(db, extra) { return (await svc(db).abrir(base(extra), ator)).ocorrencia; }

    test('maquina de estados: transicao proibida = 409; encerrar pede solucao; final nao volta', async () => {
        const db = banco();
        const s = svc(db);
        const o = await nova(db);
        await assert.rejects(s.mudarStatus(o.id, { status: 'aberta', versao: 1 }, ator), (e) => e.status === 409 && e.corpo.codigo === 'transicao_invalida');
        await assert.rejects(s.mudarStatus(o.id, { status: 'encerrada', versao: 1 }, ator), (e) => e.corpo.codigo === 'solucao_obrigatoria');
        await assert.rejects(s.mudarStatus(o.id, { status: 'cancelada', versao: 1 }, ator), (e) => e.corpo.codigo === 'motivo_obrigatorio');
        await assert.rejects(s.mudarStatus(o.id, { status: 'voando', versao: 1 }, ator), (e) => e.corpo.codigo === 'status_invalido');
        const a = await s.mudarStatus(o.id, { status: 'em_atendimento', versao: 1 }, ator);
        assert.strictEqual(a.ocorrencia.responsavel_id, 'atend', 'quem assume vira responsavel');
        assert.strictEqual(a.ocorrencia.versao, 2);
        const b = await s.mudarStatus(o.id, { status: 'encerrada', versao: 2, solucao: 'Reiniciou a ONU' }, ator);
        assert.strictEqual(b.ocorrencia.em_aberto, false);
        assert.strictEqual(b.ocorrencia.solucao, 'Reiniciou a ONU');
        assert.strictEqual(b.ocorrencia.encerrada_em, new Date(T0).toISOString());
        for (const para of OC.STATUS) {
            await assert.rejects(s.mudarStatus(o.id, { status: para, versao: 3, solucao: 'xxx', motivo: 'xxx' }, ator), (e) => e.status === 409);
        }
        const ev = db._docs(`atd_ocorrencias/${o.id}/eventos`).map(([, e]) => e);
        assert.deepStrictEqual(ev.filter((e) => e.tipo === 'status').map((e) => `${e.de}>${e.para}`).sort(), ['aberta>em_atendimento', 'em_atendimento>encerrada']);
    });

    test('versao velha = 409 com o estado atual; nada muda', async () => {
        const db = banco();
        const s = svc(db);
        const o = await nova(db);
        await s.mudarStatus(o.id, { status: 'aguardando_cliente', versao: 1 }, ator);
        await assert.rejects(s.mudarStatus(o.id, { status: 'em_atendimento', versao: 1 }, ator), (e) => e.status === 409 && e.corpo.codigo === 'versao' && e.corpo.atual.versao === 2);
        await assert.rejects(s.classificar(o.id, { versao: 1, prioridade: 'baixa' }, ator), (e) => e.corpo.codigo === 'versao');
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'tec' }, ator), (e) => e.corpo.codigo === 'versao');
        assert.strictEqual(db._doc('atd_ocorrencias', o.id).status, 'aguardando_cliente');
        await assert.rejects(s.mudarStatus(o.id, { status: 'em_atendimento' }, ator), (e) => e.status === 400 && e.corpo.codigo === 'versao_obrigatoria');
        await assert.rejects(s.mudarStatus('nao-existe', { status: 'em_atendimento', versao: 1 }, ator), (e) => e.status === 404);
    });

    test('responsavel: precisa existir, estar ativo, GERENCIAR ocorrencias e ver o POP dela', async () => {
        const db = banco();
        const s = svc(db);
        const { resolverAcesso } = require('../config/papeis');
        const escopo = require('../middleware/permissao');
        const deps = { acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop) };
        const o = await nova(db);   // POP JME
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'off' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_invalido');
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'fantasma' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_invalido');
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'rec' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_sem_acesso');
        // so ve (socio) ou so abre (tecnico de campo) nao vira dono
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'socio' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_sem_acesso');
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'campo' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_sem_acesso');
        await assert.rejects(s.atribuir(o.id, { versao: 1, responsavel_id: 'ouro' }, ator, deps), (e) => e.corpo.codigo === 'responsavel_sem_acesso');
        const r = await s.atribuir(o.id, { versao: 1, responsavel_id: 'tec' }, ator, deps);
        assert.strictEqual(r.ocorrencia.responsavel_id, 'tec');
        assert.strictEqual(r.ocorrencia.responsavel_nome, 'Tecnico');
        const tira = await s.atribuir(o.id, { versao: 2, responsavel_id: null }, ator, deps);
        assert.strictEqual(tira.ocorrencia.responsavel_id, null);
        const ouro = await nova(db, { contrato_id: 'k2' });
        assert.strictEqual((await s.atribuir(ouro.id, { versao: 1, responsavel_id: 'ouro' }, ator, deps)).ocorrencia.responsavel_id, 'ouro');
    });

    test('comentario so acrescenta; mesma chave nao duplica; em encerrada vira nota_interna e nao reabre', async () => {
        const db = banco();
        const s = svc(db);
        const o = await nova(db);
        const c1 = await s.comentar(o.id, { chave: 'coment-0001', texto: 'Liguei, nao atendeu' }, ator);
        const c2 = await s.comentar(o.id, { chave: 'coment-0001', texto: 'Liguei, nao atendeu' }, ator);
        assert.strictEqual(c2.repetido, true);
        assert.strictEqual(c2.evento.id, c1.evento.id);
        await assert.rejects(s.comentar(o.id, { chave: 'coment-0001', texto: 'outro' }, ator), (e) => e.corpo.codigo === 'chave_reusada');
        await assert.rejects(s.comentar(o.id, { chave: 'coment-0002', texto: ' ' }, ator), (e) => e.corpo.codigo === 'texto_obrigatorio');
        await s.mudarStatus(o.id, { status: 'cancelada', versao: 1, motivo: 'duplicada' }, ator);
        await s.comentar(o.id, { chave: 'coment-0003', texto: 'Era duplicada da 2026-000002' }, ator);
        const v = await s.ver(o.id);
        assert.strictEqual(v.eventos.filter((e) => e.tipo === 'comentario').length, 1);
        assert.strictEqual(v.eventos.filter((e) => e.tipo === 'nota_interna').length, 1);
        assert.strictEqual(v.ocorrencia.status, 'cancelada', 'nota nao reabre');
        assert.strictEqual(v.ocorrencia.em_aberto, false);
        assert.strictEqual(v.ocorrencia.versao, 2, 'comentario nao mexe na versao');
    });

    test('classificar: muda o que veio, prioridade recalcula o prazo, evento com de/para; fechada = 409', async () => {
        const db = banco();
        const s = svc(db);
        const o = await nova(db);
        const r = await s.classificar(o.id, { versao: 1, prioridade: 'critica', classificacoes: ['drop_rompido', 'drop_rompido'], obs_interna: 'cliente nervoso' }, ator);
        assert.strictEqual(r.mudou, true);
        assert.strictEqual(r.ocorrencia.prazo_em, '2026-12-07T17:00:00.000Z');   // critica = 4 h da criacao
        assert.deepStrictEqual(r.ocorrencia.classificacoes, ['drop_rompido']);
        const ev = db._docs(`atd_ocorrencias/${o.id}/eventos`).map(([, e]) => e).find((e) => e.tipo === 'classificacao');
        assert.deepStrictEqual(ev.campos.prioridade, { de: 'alta', para: 'critica' });
        const igual = await s.classificar(o.id, { versao: 2, prioridade: 'critica' }, ator);
        assert.strictEqual(igual.mudou, false);
        await assert.rejects(s.classificar(o.id, { versao: 2 }, ator), (e) => e.corpo.codigo === 'nada_para_mudar');
        await s.mudarStatus(o.id, { status: 'encerrada', versao: 2, solucao: 'trocou drop' }, ator);
        await assert.rejects(s.classificar(o.id, { versao: 3, setor: 'infra' }, ator), (e) => e.corpo.codigo === 'ocorrencia_fechada');
    });
});

describe('fila', () => {
    async function popular() {
        const db = banco();
        const s = svc(db);
        const ids = [];
        for (let i = 0; i < 7; i++) {
            relogio = T0 + i * 60000;
            const extra = i % 2 ? { contrato_id: 'k2', tipo: 'lentidao' } : { prioridade: i === 0 ? 'critica' : 'baixa' };
            ids.push((await s.abrir(base(extra), ator)).ocorrencia.id);
        }
        return { db, s, ids };
    }

    test('mais nova primeiro, cursor + limite sem repetir nem pular', async () => {
        const { s, ids } = await popular();
        const vistos = [];
        let cursor;
        for (let i = 0; i < 5; i++) {
            const r = await s.listar({ limite: 3, cursor });
            vistos.push(...r.itens.map((x) => x.id));
            if (!r.proximo) break;
            cursor = r.proximo;
        }
        assert.deepStrictEqual(vistos, [...ids].reverse());
        await assert.rejects(s.listar({ limite: 0 }), (e) => e.corpo.codigo === 'limite_invalido');
        await assert.rejects(s.listar({ limite: 201 }), (e) => e.corpo.codigo === 'limite_invalido');
        await assert.rejects(s.listar({ cursor: 'nao-existe' }), (e) => e.corpo.codigo === 'cursor_invalido');
    });

    test('filtros: status, setor, prioridade, POP (pedido e escopo), cliente', async () => {
        const { db, s, ids } = await popular();
        await s.mudarStatus(ids[0], { status: 'encerrada', versao: 1, solucao: 'ok ok' }, ator);
        assert.strictEqual((await s.listar({ status: 'encerrada' })).itens.length, 1);
        assert.strictEqual((await s.listar({ status: 'em_aberto' })).itens.length, 6);
        assert.strictEqual((await s.listar({ prioridade: 'baixa' })).itens.length, 3);
        assert.strictEqual((await s.listar({ setor: 'suporte', prioridade: 'normal' })).itens.length, 3);
        assert.strictEqual((await s.listar({ pop_id: '2' })).itens.length, 3);
        assert.strictEqual((await s.listar({}, { popIds: ['2'] })).itens.length, 3);
        assert.strictEqual((await s.listar({}, { popIds: [] })).itens.length, 0);
        assert.strictEqual((await s.listar({ cliente_id: 'c1' })).itens.length, 4);
        await assert.rejects(s.listar({ status: 'qualquer' }), (e) => e.corpo.codigo === 'status_invalido');
        assert.ok(db.consultas.filter((c) => c.colecao === 'atd_ocorrencias').every((c) => c.limite), 'nenhuma consulta sem limite');
    });

    test('atrasadas: so em aberto com prazo vencido, a que vence primeiro no topo', async () => {
        const { s, ids } = await popular();
        relogio = T0 + 30 * 3600 * 1000;   // +30 h: vencem a critica (4 h) e as alta (24 h)
        await s.mudarStatus(ids[2], { status: 'em_atendimento', versao: 1 }, ator);
        const r = await s.listar({ atrasadas: 'true' });
        assert.deepStrictEqual(r.itens.map((x) => x.prioridade), ['critica']);
        relogio = T0 + 6 * 24 * 3600 * 1000;   // +6 dias: tudo vencido
        const todas = await s.listar({ atrasadas: '1' });
        assert.strictEqual(todas.itens.length, 7);
        assert.ok(todas.itens.every((x) => x.atrasada));
        const filtradas = await s.listar({ atrasadas: '1', status: 'em_atendimento', limite: 1 });
        assert.deepStrictEqual(filtradas.itens.map((x) => x.id), [ids[2]]);
        assert.strictEqual((await s.listar({ atrasadas: '1', pop_id: '2' })).itens.length, 3);
    });

    test('ver: ocorrencia + linha do tempo em ordem', async () => {
        const { s, ids } = await popular();
        relogio += 1000;
        await s.comentar(ids[1], { chave: 'ver-coment-1', texto: 'primeiro' }, ator);
        relogio += 1000;
        await s.mudarStatus(ids[1], { status: 'aguardando_cliente', versao: 1 }, ator);
        const v = await s.ver(ids[1]);
        assert.deepStrictEqual(v.eventos.map((e) => e.tipo), ['aberta', 'comentario', 'status']);
        await assert.rejects(s.ver('nao-existe'), (e) => e.status === 404);
        await assert.rejects(s.ver('../x'), (e) => e.status === 404);
    });
});

describe('cadastros do atendimento', () => {
    test('sem doc = semente; SLA padrao 4/24/48/120 h', async () => {
        const c = await CFG.lerTudo(criarFirestoreFalso({}));
        assert.deepStrictEqual(c.sla, { critica: 4, alta: 24, normal: 48, baixa: 120 });
        assert.deepStrictEqual(c.setores.map((x) => x.id), ['suporte', 'comercial', 'financeiro', 'infra']);
        assert.strictEqual(c.tipos.length, 10);
        assert.strictEqual(c.classificacoes.length, 11);
        assert.deepStrictEqual(c.versoes, { setores: 0, tipos: 0, classificacoes: 0, origens: 0, sla: 0, checklists: 0 });
    });

    test('editar: versao, item nunca some (ativo:false), SLA valida; prazo novo vale para a proxima', async () => {
        const db = banco();
        await assert.rejects(CFG.atualizar(db, 'setores', { versao: 0, itens: [{ id: 'suporte', nome: 'Suporte' }] }, ator), (e) => e.status === 409 && e.corpo.codigo === 'item_removido');
        const itens = [...CFG.SEMENTE.setores, { id: 'noc', nome: 'NOC' }];
        const r = await CFG.atualizar(db, 'setores', { versao: 0, itens }, ator);
        assert.strictEqual(r.versao, 1);
        await assert.rejects(CFG.atualizar(db, 'setores', { versao: 0, itens }, ator), (e) => e.corpo.codigo === 'versao');
        await assert.rejects(CFG.atualizar(db, 'setores', { versao: 1, itens: [...itens, { id: 'Ruim Id', nome: 'x' }] }, ator), (e) => e.status === 400);
        await assert.rejects(CFG.atualizar(db, 'nada', { versao: 0, itens }, ator), (e) => e.status === 404);
        await assert.rejects(CFG.atualizar(db, 'sla', { versao: 0, valores: { critica: 0, alta: 1, normal: 2, baixa: 3 } }, ator), (e) => e.corpo.codigo === 'sla_invalido');
        await CFG.atualizar(db, 'sla', { versao: 0, valores: { critica: 2, alta: 8, normal: 24, baixa: 72 } }, ator);
        const o = await svc(db).abrir(base({ setor: 'noc' }), ator);
        assert.strictEqual(o.ocorrencia.prazo_em, '2026-12-07T21:00:00.000Z');   // alta = 8 h agora
    });

    test('setor_padrao de tipo ativo tem que ser setor ativo; setor em uso nao se desativa', async () => {
        const db = banco();
        const tipos = CFG.SEMENTE.tipos.map((x) => (x.id === 'outro' ? { ...x, setor_padrao: 'nao_existe' } : x));
        await assert.rejects(CFG.atualizar(db, 'tipos', { versao: 0, itens: tipos }, ator), (e) => e.status === 400 && e.corpo.codigo === 'setor_padrao_invalido' && e.corpo.itens[0] === 'outro');
        const tipoInativo = CFG.SEMENTE.tipos.map((x) => (x.id === 'outro' ? { ...x, setor_padrao: 'nao_existe', ativo: false } : x));
        assert.strictEqual((await CFG.atualizar(db, 'tipos', { versao: 0, itens: tipoInativo }, ator)).versao, 1, 'tipo inativo nao conta');
        const semInfra = CFG.SEMENTE.setores.map((x) => (x.id === 'infra' ? { ...x, ativo: false } : x));
        await assert.rejects(CFG.atualizar(db, 'setores', { versao: 0, itens: semInfra }, ator), (e) => e.status === 409 && e.corpo.codigo === 'setor_em_uso' && e.corpo.tipos.includes('recolhimento'));
        const tiposSemInfra = tipoInativo.map((x) => (x.setor_padrao === 'infra' ? { ...x, setor_padrao: 'suporte' } : x));
        await CFG.atualizar(db, 'tipos', { versao: 1, itens: tiposSemInfra }, ator);
        assert.strictEqual((await CFG.atualizar(db, 'setores', { versao: 0, itens: semInfra }, ator)).versao, 1);
        // e agora o tipo nao pode apontar para o setor desativado
        const volta = tiposSemInfra.map((x) => (x.id === 'recolhimento' ? { ...x, setor_padrao: 'infra' } : x));
        await assert.rejects(CFG.atualizar(db, 'tipos', { versao: 2, itens: volta }, ator), (e) => e.corpo.codigo === 'setor_padrao_invalido');
    });

    test('auditoria do SLA: so as 4 prioridades, so numero', () => {
        assert.deepStrictEqual(
            CFG.corpoParaAuditoria('sla', { versao: 3, valores: { critica: 4, alta: '24', normal: 48, baixa: { x: 1 }, extra: 9, senha: 1 } }),
            { versao: 3, valores: { critica: 4, alta: null, normal: 48, baixa: null } },
        );
        assert.deepStrictEqual(CFG.corpoParaAuditoria('sla', { valores: [1, 2] }), { versao: null, valores: { critica: null, alta: null, normal: null, baixa: null } });
    });

    test('corpo da auditoria normalizado: so campos conhecidos, texto cortado', () => {
        const longo = 'x'.repeat(3000);
        const a = OC.corpoParaAuditoria('abrir', { chave: 'abc-12345', tipo: 'outro', descricao: longo, senha: 'nao', contato: { nome: 'A', telefone: '81', extra: 1 }, lixo: { a: 1 } });
        assert.strictEqual(a.descricao.length, 500);
        assert.strictEqual(a.senha, undefined);
        assert.strictEqual(a.lixo, undefined);
        assert.deepStrictEqual(a.contato, { nome: 'A', telefone: '81' });
        assert.deepStrictEqual(OC.corpoParaAuditoria('status', { status: 'encerrada', versao: 2, solucao: 'ok', x: 1 }), { versao: 2, status: 'encerrada', solucao: 'ok' });
        assert.deepStrictEqual(CFG.corpoParaAuditoria('sla', { versao: 1, valores: { alta: 2 }, z: 1 }), { versao: 1, valores: { critica: null, alta: 2, normal: null, baixa: null } });
    });
});

describe('fronteiras', () => {
    test('nada em services/atendimento importa WhatsApp, rede ou SGP', () => {
        const dir = path.join(__dirname, '..', 'services', 'atendimento');
        const proibidos = /require\([^)]*(whatsapp|baileys|redeJobs|fttxJobs|fttxService|sgpService|sgpRede|mensagemService|cobrancaService|oltHuawei)[^)]*\)/i;
        for (const f of fs.readdirSync(dir)) {
            const codigo = fs.readFileSync(path.join(dir, f), 'utf8');
            assert.ok(!proibidos.test(codigo), `${f} importa modulo proibido`);
            assert.ok(!/sendMessage|notificarDono|enviarMensagem/.test(codigo), `${f} manda mensagem`);
        }
        const rota = fs.readFileSync(path.join(__dirname, '..', 'routes', 'atendimento.js'), 'utf8');
        assert.ok(!proibidos.test(rota), 'routes/atendimento.js importa modulo proibido');
    });

    test('flag desligada por padrao', () => {
        const antes = process.env.ATENDIMENTO_V2_ENABLED;
        delete process.env.ATENDIMENTO_V2_ENABLED;
        assert.strictEqual(OC.ligado(), false);
        process.env.ATENDIMENTO_V2_ENABLED = 'true';
        assert.strictEqual(OC.ligado(), true);
        if (antes === undefined) delete process.env.ATENDIMENTO_V2_ENABLED; else process.env.ATENDIMENTO_V2_ENABLED = antes;
    });
});

describe('indices da fila (revisao do PR #85, item 4)', () => {
    test('toda consulta que a fila faz tem indice declarado em firestore.indexes.json', async () => {
        const indices = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'firestore.indexes.json'), 'utf8')).indexes
            .filter((i) => i.collectionGroup === 'atd_ocorrencias')
            .map((i) => i.fields.map((f) => `${f.fieldPath}:${f.order === 'DESCENDING' ? 'd' : 'a'}`).join(','));
        const db = banco();
        const s = svc(db);
        await s.abrir(base(), ator);
        const filtros = { status: 'aberta', setor: 'suporte', prioridade: 'alta', responsavel_id: 'tec', cliente_id: 'c1', contrato_id: 'k1' };
        const chaves = Object.keys(filtros);
        const formatos = new Set();
        // todas as combinacoes de filtros x (sem POP, ?pop=, escopo) x (fila, atrasadas) x status em_aberto
        for (let m = 0; m < (1 << chaves.length); m++) {
            const f = {};
            chaves.forEach((k, i) => { if (m & (1 << i)) f[k] = filtros[k]; });
            for (const variante of [{}, { status: 'em_aberto' }]) {
                for (const pop of [{}, { pop_id: '1' }]) {
                    for (const escopo of [null, ['1', '2']]) {
                        for (const atr of [{}, { atrasadas: '1' }]) {
                            const antes = db.consultas.length;
                            await s.listar({ ...f, ...(f.status ? {} : variante), ...pop, ...atr }, { popIds: escopo });
                            for (const c of db.consultas.slice(antes).filter((x) => x.colecao === 'atd_ocorrencias')) {
                                const iguais = c.filtros.filter(([, op]) => op === '==' || op === 'in').map(([campo]) => campo);
                                const ordem = c.filtros.some(([campo, op]) => campo === 'prazo_em' && op === '<') ? 'prazo_em:a' : 'criada_em:d';
                                formatos.add([...iguais.map((x) => `${x}:a`), ordem].join(','));
                            }
                        }
                    }
                }
            }
        }
        const semIndice = [...formatos].filter((f) => f !== 'criada_em:d' && !indices.includes(f));
        assert.deepStrictEqual(semIndice, [], `consultas sem indice: ${semIndice.join(' | ')}`);
        assert.ok(formatos.size >= 10, [...formatos].join(' | '));
        for (const f of formatos) assert.ok(f.split(',').length <= 3, `consulta com filtros demais: ${f}`);
    });
});
