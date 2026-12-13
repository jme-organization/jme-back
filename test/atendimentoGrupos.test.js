// test/atendimentoGrupos.test.js — servico da fatia E5 (issue #39)
//
// Prova cada cenario Gherkin e os limites do Firestore (Spark):
//   - ocorrencia de grupo a partir de queda aberta na PON 0/7/2 (1 mae + 12 filhas),
//     sem duplicar quem ja tem ocorrencia aberta do mesmo motivo;
//   - idempotencia por chave (repetir nao duplica, inclusive apos a queda voltar;
//     mesma chave com outro corpo = 409);
//   - encerrar em lote pela mae fecha as filhas abertas com o mesmo motivo/solucao
//     e mantem intactas as ja encerradas/canceladas;
//   - escopo de POP pela regra central (services/popNome.js);
//   - orcamento Spark: batch <= 500 escritas (250 filhas em 2 batches), teto 300
//     com erro claro acima disso, todas as consultas com where + limit e cobertas
//     por firestore.indexes.json.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const OC = require('../services/atendimento/ocorrencias');
const GRUPOS = require('../services/atendimento/grupos');
const rede = require('../services/gestao/rede');
const popNome = require('../services/popNome');

const T0 = Date.parse('2026-12-13T15:00:00Z'); // 12:00 BRT
const ator = { id: 'atend1', nome: 'Atendente' };

/** Monta banco falso com uma queda aberta na PON/POP especificada. */
function bancoComQueda({ qtd = 12, pon = '0/7/2', pop = 'JME-PE', popId = '1', extras = {} } = {}) {
    const sessoesEventos = {};
    const eventosAtual = {};
    const cadContratos = {};
    const cadClientes = {};
    for (let i = 1; i <= qtd; i++) {
        const evId = `ev${i}`;
        const cid = `k${i}`;
        const cliId = `c${i}`;
        const login = `cli${i}`;
        sessoesEventos[evId] = {
            login, contrato_id: cid, pop, pon,
            rua: 'Rua Central', bairro: 'Centro', rua_provavel: 'Rua Central (Centro)',
            caiu_em: '2026-12-13T14:50:00.000Z', confirmada_em: '2026-12-13T14:55:00.000Z',
            voltou_em: null, em_massa: qtd >= 5,
        };
        eventosAtual[login] = { id: evId, caiu_em: '2026-12-13T14:50:00.000Z', voltou_em: null };
        cadContratos[cid] = { cliente_id: cliId, pop_id: popId };
        cadClientes[cliId] = { nome: `Cliente ${i}` };
    }
    return criarFirestoreFalso({
        sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } },
        sessoes_agora: { atual: { lido_em: '2026-12-13T14:58:00.000Z', eventos: eventosAtual } },
        sessoes_eventos: sessoesEventos,
        cad_contratos: cadContratos,
        cad_clientes: cadClientes,
        ...extras,
    }, { exigirLimit: true });
}

let relogio;
const popPorId = async (db, id) => {
    const d = await db.collection('sgp_pops').doc(String(id)).get();
    return d.exists ? { id: String(id), docId: String(id), nome: d.data()?.pop ?? null } : null;
};
const svcGrupo = (db, extra = {}) => GRUPOS.criarGrupos({
    db, agora: () => relogio, popPorId, listarQuedas: rede.listarQuedas, ...extra,
});
const svcOc = (db) => OC.criarOcorrencias({ db, agora: () => relogio, popPorId });

beforeEach(() => {
    relogio = T0;
    CFG._limparCache();
    rede._limparCacheAbertas();
});

describe('Cenario: Ocorrencia de grupo', () => {
    test('PON 0/7/2 com 12 clientes fora nasce 1 mae e 12 filhas ligadas a ela', async () => {
        const avisos = [];
        const db = bancoComQueda({ qtd: 12, pon: '0/7/2', pop: 'JME-PE', popId: '1' });
        const g = svcGrupo(db, { sse: { notificar: (r) => avisos.push(r) } });

        const r = await g.abrirGrupo({ chave: 'grp-pon-072-01', pon: '0/7/2' }, ator);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.repetido, false);
        assert.strictEqual(r.ocorrencia.eh_grupo, true);
        assert.strictEqual(r.ocorrencia.grupo_id, null);
        assert.strictEqual(r.ocorrencia.protocolo, '2026-000001');
        assert.strictEqual(r.ocorrencia.pop_id, '1');
        assert.strictEqual(r.ocorrencia.pop, 'JME-PE');
        assert.strictEqual(r.ocorrencia.origem, 'rede');
        assert.strictEqual(r.ocorrencia.tipo, 'sem_conexao');
        assert.deepStrictEqual(r.ocorrencia.classificacoes, ['queda_pon']);
        assert.deepStrictEqual(r.resumo, { total_afetados: 12, filhas_criadas: 12, ignoradas_duplicadas: 0, ignoradas: 0 });
        assert.strictEqual(r.filhas.length, 12);

        // Todas as 12 filhas gravadas e ligadas a mae, com protocolos contiguos.
        const todas = db._docs('atd_ocorrencias');
        assert.strictEqual(todas.length, 13);
        const filhas = todas.filter(([, d]) => d.grupo_id === r.ocorrencia.id);
        assert.strictEqual(filhas.length, 12);
        assert.deepStrictEqual(
            filhas.map(([, d]) => d.protocolo).sort(),
            Array.from({ length: 12 }, (_, i) => OC.protocoloDe(2026, i + 2)),
        );
        assert.strictEqual(db._doc('atd_contadores', '2026').ultimo, 13);
        assert.deepStrictEqual(avisos, ['ocorrencias']);

        // Fila consegue filtrar pelo grupo_id da mae.
        const lista = await svcOc(db).listar({ grupo_id: r.ocorrencia.id });
        assert.strictEqual(lista.itens.length, 12);
        assert.ok(lista.itens.every((x) => x.grupo_id === r.ocorrencia.id));
    });

    test('nao duplica quem ja tem ocorrencia aberta do mesmo motivo (fechada ou outro motivo nao bloqueia)', async () => {
        const db = bancoComQueda({ qtd: 12, pon: '0/7/2' });
        const oc = svcOc(db);
        // k1: aberta de sem_conexao -> deve ignorar
        await oc.abrir({ chave: 'ja-aberta-k1', contrato_id: 'k1', tipo: 'sem_conexao', descricao: 'Sem sinal' }, ator);
        // c2 (sem contrato_id): em_atendimento de sem_conexao -> deve ignorar k2
        const ocC2 = await oc.abrir({ chave: 'ja-aberta-c2', cliente_id: 'c2', tipo: 'sem_conexao', descricao: 'Caiu' }, ator);
        await oc.mudarStatus(ocC2.ocorrencia.id, { status: 'em_atendimento', versao: 1 }, ator);
        // k3: encerrada de sem_conexao -> NAO bloqueia
        const ocK3 = await oc.abrir({ chave: 'fechada-k3', contrato_id: 'k3', tipo: 'sem_conexao', descricao: 'Ontem' }, ator);
        await oc.mudarStatus(ocK3.ocorrencia.id, { status: 'encerrada', versao: 1, solucao: 'Voltou' }, ator);
        // k4: aberta de outro motivo (cobranca) -> NAO bloqueia
        await oc.abrir({ chave: 'outro-motivo-k4', contrato_id: 'k4', tipo: 'cobranca', descricao: 'Boleto' }, ator);

        const r = await svcGrupo(db).abrirGrupo({ chave: 'grp-dedup-001', pon: '0/7/2' }, ator);
        assert.deepStrictEqual(r.resumo, { total_afetados: 12, filhas_criadas: 10, ignoradas_duplicadas: 2, ignoradas: 0 });
        const contratosFilhas = new Set(r.filhas.map((f) => f.contrato_id));
        assert.strictEqual(contratosFilhas.has('k1'), false, 'k1 ja tinha aberta do mesmo motivo');
        assert.strictEqual(contratosFilhas.has('k2'), false, 'c2 ja tinha aberta do mesmo motivo');
        assert.strictEqual(contratosFilhas.has('k3'), true, 'k3 estava encerrada');
        assert.strictEqual(contratosFilhas.has('k4'), true, 'k4 tinha outro motivo');
    });

    test('casa contrato via sgp_contrato_id (wizard) e via cad_servicos.login_min', async () => {
        const db = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME-PE' } },
            sessoes_agora: {
                atual: {
                    lido_em: '2026-12-13T14:58:00.000Z',
                    eventos: {
                        'wiz.login': { id: 'e1', voltou_em: null },
                        'srv.login': { id: 'e2', voltou_em: null },
                    },
                },
            },
            sessoes_eventos: {
                e1: { login: 'wiz.login', contrato_id: '9001', pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
                e2: { login: 'srv.login', contrato_id: null, pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
            },
            cad_contratos: {
                nosso_1: { cliente_id: 'cli_w1', pop_id: '1', sgp_contrato_id: 9001 },
                nosso_2: { cliente_id: 'cli_s2', pop_id: '1' },
            },
            cad_servicos: {
                sv2: { contrato_id: 'nosso_2', login: 'SRV.LOGIN', login_min: 'srv.login' },
            },
            cad_clientes: { cli_w1: { nome: 'Wizard Um' }, cli_s2: { nome: 'Servico Dois' } },
        }, { exigirLimit: true });

        const r = await svcGrupo(db).abrirGrupo({ chave: 'grp-map-0001', pon: '0/7/2' }, ator);
        assert.strictEqual(r.resumo.filhas_criadas, 2);
        assert.deepStrictEqual(r.filhas.map((f) => [f.contrato_id, f.cliente_id]).sort(), [
            ['nosso_1', 'cli_w1'],
            ['nosso_2', 'cli_s2'],
        ]);
    });

    test('suporta abertura por POP (nome curto resolvido) e sufixo de PON (OLT/PON)', async () => {
        const db = bancoComQueda({ qtd: 5, pon: 'OLT1/0/7/2', pop: 'JME-PE', popId: '1' });
        const g = svcGrupo(db);
        // Sufixo '0/7/2' casa com 'OLT1/0/7/2'
        const r1 = await g.abrirGrupo({ chave: 'grp-sufixo-01', pon: '0/7/2' }, ator);
        assert.strictEqual(r1.ocorrencia.grupo.pon, 'OLT1/0/7/2');
        assert.strictEqual(r1.resumo.filhas_criadas, 5);

        // Por POP usando nome curto 'JME'
        const r2 = await g.abrirGrupo({ chave: 'grp-pop-0001', por: 'pop', pop: 'JME', criar_filhas: false }, ator);
        assert.strictEqual(r2.ocorrencia.grupo.por, 'pop');
        assert.strictEqual(r2.ocorrencia.pop, 'JME-PE');
        assert.strictEqual(r2.resumo.filhas_criadas, 0);
        assert.strictEqual(r2.resumo.total_afetados, 5);
    });
});

describe('Cenario: Repetir nao duplica', () => {
    test('mesma chave devolve o mesmo grupo sem criar nada novo (mesmo se a queda ja voltou)', async () => {
        const avisos = [];
        const db = bancoComQueda({ qtd: 12, pon: '0/7/2' });
        const g = svcGrupo(db, { sse: { notificar: (r) => avisos.push(r) } });

        const a = await g.abrirGrupo({ chave: 'grp-idemp-001', pon: '0/7/2' }, ator);
        // Simula queda voltando antes da repeticao
        await db.collection('sessoes_agora').doc('atual').set({ lido_em: '2026-12-13T15:05:00.000Z', eventos: {} });
        rede._limparCacheAbertas();

        const b = await g.abrirGrupo({ chave: 'grp-idemp-001', pon: '0/7/2' }, ator);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.ocorrencia.id, a.ocorrencia.id);
        assert.strictEqual(b.ocorrencia.protocolo, a.ocorrencia.protocolo);
        assert.deepStrictEqual(b.resumo, a.resumo);
        assert.strictEqual(b.filhas.length, 12);
        assert.strictEqual(db._docs('atd_ocorrencias').length, 13);
        assert.strictEqual(db._doc('atd_contadores', '2026').ultimo, 13);
        assert.deepStrictEqual(avisos, ['ocorrencias']);

        // Reuso da mesma chave com outros dados = 409
        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-idemp-001', pon: '0/7/3' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'chave_reusada',
        );
    });
});

describe('Cenario: Encerrar em lote', () => {
    test('encerrar a mae fecha as filhas abertas com o mesmo motivo e mantem as ja encerradas intactas', async () => {
        const db = bancoComQueda({ qtd: 12, pon: '0/7/2' });
        const g = svcGrupo(db);
        const oc = svcOc(db);
        const aberto = await g.abrirGrupo({ chave: 'grp-enc-0001', pon: '0/7/2' }, ator);
        const maeId = aberto.ocorrencia.id;
        const filhas = aberto.filhas;

        // Fecha 2 filhas manualmente e cancela 1 antes do lote
        await oc.mudarStatus(filhas[0].id, { status: 'encerrada', versao: 1, solucao: 'Voltou sozinho antes' }, ator);
        await oc.mudarStatus(filhas[1].id, { status: 'encerrada', versao: 1, solucao: 'Roteador reiniciado' }, ator);
        await oc.mudarStatus(filhas[2].id, { status: 'cancelada', versao: 1, motivo: 'Cliente pediu cancelamento' }, ator);

        relogio = T0 + 30 * 60 * 1000;
        const res = await g.encerrarEmLote(maeId, { versao: 1, motivo: 'Fibra rompida emendada na caixa 4' }, ator);
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.ocorrencia.status, 'encerrada');
        assert.strictEqual(res.ocorrencia.em_aberto, false);
        assert.strictEqual(res.ocorrencia.solucao, 'Fibra rompida emendada na caixa 4');
        assert.strictEqual(res.ocorrencia.versao, 2);
        assert.strictEqual(res.encerradas, 9);
        assert.strictEqual(res.ja_fechadas, 3);
        assert.strictEqual(res.total_filhas, 12);

        // As 9 que estavam abertas foram encerradas com o mesmo motivo
        for (let i = 3; i < 12; i++) {
            const d = db._doc('atd_ocorrencias', filhas[i].id);
            assert.strictEqual(d.status, 'encerrada');
            assert.strictEqual(d.em_aberto, false);
            assert.strictEqual(d.solucao, 'Fibra rompida emendada na caixa 4');
            assert.strictEqual(d.encerrada_em_lote, true);
            assert.strictEqual(d.versao, 2);
            const evs = db._docs(`atd_ocorrencias/${filhas[i].id}/eventos`).map(([, e]) => e);
            assert.ok(evs.some((e) => e.tipo === 'status' && e.para === 'encerrada' && e.lote === true && e.grupo_id === maeId));
        }

        // As 3 ja fechadas/canceladas permaneceram intactas
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[0].id).solucao, 'Voltou sozinho antes');
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[0].id).versao, 2);
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[0].id).encerrada_em_lote, undefined);
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[1].id).solucao, 'Roteador reiniciado');
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[2].id).status, 'cancelada');
        assert.strictEqual(db._doc('atd_ocorrencias', filhas[2].id).motivo_cancelamento, 'Cliente pediu cancelamento');
        assert.strictEqual(db._docs(`atd_ocorrencias/${filhas[0].id}/eventos`).length, 2);
    });

    test('validacoes de encerrar em lote: versao velha, nao-grupo, ja fechada, solucao curta', async () => {
        const db = bancoComQueda({ qtd: 3, pon: '0/7/2' });
        const g = svcGrupo(db);
        const oc = svcOc(db);
        const normal = (await oc.abrir({ chave: 'oc-normal-01', contrato_id: 'k1', tipo: 'outro', descricao: 'Normal' }, ator)).ocorrencia;
        const grupo = (await g.abrirGrupo({ chave: 'grp-val-0001', pon: '0/7/2' }, ator)).ocorrencia;

        await assert.rejects(g.encerrarEmLote(normal.id, { versao: 1, solucao: 'resolvido' }, ator), (e) => e.status === 409 && e.corpo.codigo === 'nao_eh_grupo');
        await assert.rejects(g.encerrarEmLote(grupo.id, { versao: 99, solucao: 'resolvido' }, ator), (e) => e.status === 409 && e.corpo.codigo === 'versao');
        await assert.rejects(g.encerrarEmLote(grupo.id, { versao: 1, solucao: 'ok' }, ator), (e) => e.status === 400 && e.corpo.codigo === 'solucao_obrigatoria');

        // Mother fechada com lote aceita retry idempotente (nao retorna transicao_invalida)
        await g.encerrarEmLote(grupo.id, { versao: 1, solucao: 'Fibra restaurada' }, ator);
        const retryJaFechada = await g.encerrarEmLote(grupo.id, { versao: 2, solucao: 'De novo' }, ator);
        assert.strictEqual(retryJaFechada.ok, true);
        assert.strictEqual(retryJaFechada.encerradas, 0);
        assert.strictEqual(retryJaFechada.ja_fechadas, 3);
        assert.strictEqual(retryJaFechada.ocorrencia.versao, 2, 'nao incrementa versao da mae ja encerrada em lote');

        // Mother cancelada (sem lote) continua dando 409 transicao_invalida
        const soMae = (await g.abrirGrupo({ chave: 'grp-val-0002', pon: '0/7/2', criar_filhas: false }, ator)).ocorrencia;
        await oc.mudarStatus(soMae.id, { status: 'cancelada', versao: 1, motivo: 'Falso alarme na OLT' }, ator);
        await assert.rejects(g.encerrarEmLote(soMae.id, { versao: 2, solucao: 'Tentar fechar' }, ator), (e) => e.status === 409 && e.corpo.codigo === 'transicao_invalida');
    });
});

describe('Cenario: Escopo de POP', () => {
    test('atendente restrito a OURO nao abre grupo de queda de JME-PE (com ou sem pop no corpo)', async () => {
        const db = bancoComQueda({ qtd: 5, pon: '0/7/2', pop: 'JME-PE', popId: '1' });
        const lista = await popNome.carregarPops(db);
        const podeOuro = (pop) => pop !== null && popNome.casaPop('OURO', pop, lista);
        const g = svcGrupo(db);

        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-pop-neg-1', pon: '0/7/2' }, ator, { restrito: true, podePop: podeOuro }),
            (e) => e.status === 403 && e.corpo.codigo === 'pop_negado',
        );
        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-pop-neg-2', por: 'pop', pop: 'JME' }, ator, { restrito: true, podePop: podeOuro }),
            (e) => e.status === 403 && e.corpo.codigo === 'pop_negado',
        );
        assert.strictEqual(db._docs('atd_ocorrencias').length, 0, 'nada criado');

        // Mas para queda no proprio POP (OURO-PE), consegue abrir
        rede._limparCacheAbertas();
        const dbOuro = bancoComQueda({ qtd: 4, pon: '0/8/1', pop: 'OURO-PE', popId: '2' });
        const ok = await svcGrupo(dbOuro).abrirGrupo({ chave: 'grp-pop-ok-01', pon: '0/8/1' }, ator, { restrito: true, podePop: podeOuro });
        assert.strictEqual(ok.ocorrencia.pop_id, '2');
        assert.strictEqual(ok.resumo.filhas_criadas, 4);
    });
});

describe('Orcamento Firestore (Spark): batch <= 500, teto 300, limit e indices', () => {
    test('250 clientes afetados: divide em batches <= 500 escritas na abertura e no encerramento', async () => {
        const db = bancoComQueda({ qtd: 250, pon: '0/7/2' });
        // Instrumenta batch() para provar que nenhum commit passa de 500 operacoes.
        const tamanhosBatch = [];
        const batchOrig = db.batch.bind(db);
        db.batch = () => {
            const b = batchOrig();
            let ops = 0;
            const wrap = (nome) => {
                const orig = b[nome];
                b[nome] = (...args) => { ops++; return orig(...args); };
            };
            wrap('create'); wrap('set'); wrap('update'); wrap('delete');
            const commitOrig = b.commit;
            b.commit = async () => { tamanhosBatch.push(ops); return commitOrig(); };
            return b;
        };

        const g = svcGrupo(db);
        const r = await g.abrirGrupo({ chave: 'grp-250-batch', pon: '0/7/2' }, ator);
        assert.strictEqual(r.resumo.filhas_criadas, 250);
        assert.deepStrictEqual(tamanhosBatch, [400, 100], '200*2 + 50*2 = dois batches <= 500');

        tamanhosBatch.length = 0;
        const enc = await g.encerrarEmLote(r.ocorrencia.id, { versao: 1, solucao: 'OLT normalizada' }, ator);
        assert.strictEqual(enc.encerradas, 250);
        assert.strictEqual(enc.puladas, 0);
        assert.strictEqual(enc.fora_do_escopo, 0);
        assert.strictEqual(enc.ocorrencia.status, 'encerrada');
        assert.strictEqual(enc.ocorrencia.encerrada_em_lote, true);
        assert.ok(db.consultas.every((c) => c.limite > 0), 'toda consulta tem limit');
        assert.ok(db.consultas.filter((c) => c.colecao !== 'sgp_pops').every((c) => c.filtros.length > 0), 'toda consulta de dados tem where');
    });

    test('acima do teto (301 clientes) recusa com erro claro e 0 escritas; criar_filhas:false abre so a mae', async () => {
        const db = bancoComQueda({ qtd: 301, pon: '0/7/2' });
        const g = svcGrupo(db);
        const escritasAntes = db.escritas.total;

        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-301-erro', pon: '0/7/2' }, ator),
            (e) => e.status === 400 && e.corpo.codigo === 'grupo_muito_grande' && e.corpo.total_afetados === 301 && e.corpo.teto === 300,
        );
        assert.strictEqual(db.escritas.total, escritasAntes, 'nenhuma escrita acima do teto');

        const soMae = await g.abrirGrupo({ chave: 'grp-301-somae', pon: '0/7/2', criar_filhas: false }, ator);
        assert.strictEqual(soMae.resumo.total_afetados, 301);
        assert.strictEqual(soMae.resumo.filhas_criadas, 0);
        assert.strictEqual(db._docs('atd_ocorrencias').length, 1);
    });

    test('toda consulta composta em atd_ocorrencias feita por grupos.js tem indice em firestore.indexes.json', async () => {
        const indices = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'firestore.indexes.json'), 'utf8')).indexes
            .filter((i) => i.collectionGroup === 'atd_ocorrencias')
            .map((i) => i.fields.map((f) => `${f.fieldPath}:${f.order === 'DESCENDING' ? 'd' : 'a'}`).join(','));

        const db = bancoComQueda({ qtd: 5, pon: '0/7/2' });
        // Evento sem contrato nem cliente para acionar tambem a consulta por login
        await db.collection('sessoes_eventos').doc('ev6').set({
            login: 'semcad', contrato_id: null, pop: 'JME-PE', pon: '0/7/2', voltou_em: null,
        });
        const atual = db._doc('sessoes_agora', 'atual');
        atual.eventos.semcad = { id: 'ev6', voltou_em: null };
        rede._limparCacheAbertas();

        const r = await svcGrupo(db).abrirGrupo({ chave: 'grp-idx-0001', pon: '0/7/2' }, ator);
        // Tambem aciona a consulta (grupo_id, em_aberto) do /status em ocorrencias.js
        await assert.rejects(
            svcOc(db).mudarStatus(r.ocorrencia.id, { status: 'encerrada', versao: 1, solucao: 'Tentando direto' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'use_encerrar_lote',
        );
        await svcGrupo(db).encerrarEmLote(r.ocorrencia.id, { versao: 1, solucao: 'Tudo ok agora' }, ator);

        const compostas = db.consultas
            .filter((c) => c.colecao === 'atd_ocorrencias' && (c.filtros.length > 1 || (c.filtros.length >= 1 && c.ordem)))
            .map((c) => {
                const partes = c.filtros.map(([campo]) => `${campo}:a`);
                if (c.ordem) partes.push(`${c.ordem[0]}:${c.ordem[1] === 'desc' ? 'd' : 'a'}`);
                return partes.join(',');
            });
        const faltando = [...new Set(compostas)].filter((f) => !indices.includes(f));
        assert.deepStrictEqual(faltando, [], `consultas sem indice: ${faltando.join(' | ')}`);
    });
});

describe('Revisao E5 — consistencia, retries, concorrencia, escopo e cadastro', () => {
    test('item 1: falha no 2o batch deixa mae em montando e retry com mesma chave completa as filhas faltantes', async () => {
        const db = bancoComQueda({ qtd: 250, pon: '0/7/2' });
        const batchOrig = db.batch.bind(db);
        let numBatch = 0;
        let falharSegundo = true;
        db.batch = () => {
            const b = batchOrig();
            const commitOrig = b.commit;
            b.commit = async () => {
                numBatch++;
                if (falharSegundo && numBatch === 2) throw new Error('UNAVAILABLE: batch 2 falhou');
                return commitOrig();
            };
            return b;
        };

        const g = svcGrupo(db);
        const oc = svcOc(db);
        await assert.rejects(g.abrirGrupo({ chave: 'grp-meio-001', pon: '0/7/2' }, ator), /batch 2 falhou/);

        // Mae gravada com estado_grupo:'montando' e apenas as 200 primeiras filhas no banco
        const maes = db._docs('atd_ocorrencias').filter(([, d]) => d.eh_grupo === true);
        assert.strictEqual(maes.length, 1);
        const [maeId, maeDoc] = maes[0];
        assert.strictEqual(maeDoc.estado_grupo, 'montando');
        const filhasAntes = db._docs('atd_ocorrencias').filter(([, d]) => d.grupo_id === maeId);
        assert.strictEqual(filhasAntes.length, 200);

        // Uma das 200 filhas ja criadas foi atendida antes do retry: retry NAO pode sobrescrever
        const primeiraFilhaId = maeDoc.filhas_ids[0];
        await oc.mudarStatus(primeiraFilhaId, { status: 'encerrada', versao: 1, solucao: 'Voltou antes do retry' }, ator);

        // Mesmo se a queda voltou antes do retry, o retry completa as 50 filhas faltantes
        await db.collection('sessoes_agora').doc('atual').set({ lido_em: '2026-12-13T15:05:00.000Z', eventos: {} });
        rede._limparCacheAbertas();
        falharSegundo = false;

        const r2 = await g.abrirGrupo({ chave: 'grp-meio-001', pon: '0/7/2' }, ator);
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.repetido, true);
        assert.strictEqual(r2.ocorrencia.id, maeId);
        assert.strictEqual(r2.ocorrencia.estado_grupo, 'completo');
        assert.strictEqual(r2.ocorrencia._filhas_plano, undefined, 'campo interno nao vaza');
        assert.strictEqual(r2.filhas.length, 250);

        const filhasDepois = db._docs('atd_ocorrencias').filter(([, d]) => d.grupo_id === maeId);
        assert.strictEqual(filhasDepois.length, 250);
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).estado_grupo, 'completo');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId)._filhas_plano, null);
        // Filha ja atendida manteve o status e solucao
        assert.strictEqual(db._doc('atd_ocorrencias', primeiraFilhaId).status, 'encerrada');
        assert.strictEqual(db._doc('atd_ocorrencias', primeiraFilhaId).solucao, 'Voltou antes do retry');
    });

    test('item 2: encerrarEmLote fecha filhas primeiro e mae por ultimo; retry apos falha parcial e com mae ja encerrada em lote', async () => {
        const db = bancoComQueda({ qtd: 6, pon: '0/7/2' });
        const g = svcGrupo(db);
        const aberto = await g.abrirGrupo({ chave: 'grp-retry-enc1', pon: '0/7/2' }, ator);
        const maeId = aberto.ocorrencia.id;

        // Simula falha na 4a transacao de filha: mae deve permanecer aberta!
        const txOrig = db.runTransaction.bind(db);
        let contaTx = 0;
        let falharNaQuarta = true;
        db.runTransaction = async (fn) => {
            contaTx++;
            if (falharNaQuarta && contaTx === 4) throw new Error('DEADLINE_EXCEEDED');
            return txOrig(fn);
        };

        await assert.rejects(
            g.encerrarEmLote(maeId, { versao: 1, solucao: 'Cabo reparado no poste 12' }, ator),
            /DEADLINE_EXCEEDED/,
        );
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).status, 'aberta', 'mae segue aberta se filhas falharem');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).versao, 1);

        // Retry com mesma versao 1 conclui as filhas restantes e fecha a mae por ultimo
        falharNaQuarta = false;
        const r2 = await g.encerrarEmLote(maeId, { versao: 1, solucao: 'Cabo reparado no poste 12' }, ator);
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.ocorrencia.status, 'encerrada');
        assert.strictEqual(r2.ocorrencia.encerrada_em_lote, true);
        assert.strictEqual(r2.ocorrencia.versao, 2);
        assert.strictEqual(r2.encerradas + r2.ja_fechadas, 6);
        assert.ok(r2.ja_fechadas >= 1 && r2.encerradas >= 1, 'aproveitou as ja fechadas e fechou o restante');

        // Agora simula uma filha que ficou aberta mesmo com a mae ja encerrada com lote
        const filhaSobrouId = aberto.filhas[5].id;
        await db.collection('atd_ocorrencias').doc(filhaSobrouId).update({ status: 'aberta', em_aberto: true, encerrada_em: null, solucao: null, versao: 3 });
        const evsMaeAntes = db._docs(`atd_ocorrencias/${maeId}/eventos`).length;

        const r3 = await g.encerrarEmLote(maeId, { versao: 1, solucao: 'Varredura final da fibra' }, ator);
        assert.strictEqual(r3.ok, true);
        assert.strictEqual(r3.encerradas, 1);
        assert.strictEqual(r3.ja_fechadas, 5);
        assert.strictEqual(db._doc('atd_ocorrencias', filhaSobrouId).status, 'encerrada');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).versao, 2, 'pulou transacao da mae');
        assert.strictEqual(db._docs(`atd_ocorrencias/${maeId}/eventos`).length, evsMaeAntes, 'nenhum evento duplicado na mae');
    });

    test('item 3: filha que mudou no meio (versao, em_aberto ou TRANSICOES) e pulada, nao fecha mae e devolve 409 retry_lote', async () => {
        const db = bancoComQueda({ qtd: 5, pon: '0/7/2' });
        const g = svcGrupo(db);
        const aberto = await g.abrirGrupo({ chave: 'grp-puladas-1', pon: '0/7/2' }, ator);
        const maeId = aberto.ocorrencia.id;
        const [f0, f1, f2, f3] = aberto.filhas;

        // f3 ja nasce com status fora de TRANSICOES mas em_aberto:true (estado anomalo)
        await db.collection('atd_ocorrencias').doc(f3.id).update({ status: 'status_estranho' });

        // Injeta corrida: quando a transacao de f0 ou f1 for ler, outro operador alterou antes
        const txOrig = db.runTransaction.bind(db);
        let injetouF0 = false;
        let injetouF1 = false;
        db.runTransaction = async (fn) => txOrig(async (tx) => {
            const getOrig = tx.get.bind(tx);
            tx.get = async (ref) => {
                if (ref.id === f0.id && !injetouF0) {
                    injetouF0 = true;
                    await db.collection('atd_ocorrencias').doc(f0.id).update({ status: 'em_atendimento', versao: 2 });
                }
                if (ref.id === f1.id && !injetouF1) {
                    injetouF1 = true;
                    await db.collection('atd_ocorrencias').doc(f1.id).update({ status: 'cancelada', em_aberto: false, motivo_cancelamento: 'Duplicada', versao: 2 });
                }
                return getOrig(ref);
            };
            return fn(tx);
        });

        let erroCapturado = null;
        await assert.rejects(
            g.encerrarEmLote(maeId, { versao: 1, solucao: 'Energia voltou no POP' }, ator),
            (e) => {
                erroCapturado = e;
                return e.status === 409 && e.corpo.codigo === 'retry_lote';
            },
        );
        assert.strictEqual(erroCapturado.corpo.encerradas, 2, 'f2 e f4 foram encerradas');
        assert.strictEqual(erroCapturado.corpo.puladas, 3, 'f0 (versao), f1 (fechada no meio) e f3 (TRANSICOES) foram puladas');
        assert.deepStrictEqual(erroCapturado.corpo.puladas_ids, [f0.id, f1.id, f3.id].sort());
        assert.strictEqual(erroCapturado.corpo.ja_fechadas, 0);
        assert.strictEqual(erroCapturado.corpo.total_filhas, 5);

        // Mae NAO pode ter sido fechada enquanto houve puladas
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).status, 'aberta', 'mae segue aberta quando puladas > 0');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).em_aberto, true);
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).versao, 1);
        assert.strictEqual(db._docs(GRUPOS.TRAVAS_GRUPO).length, 1, 'trava mantida com a mae aberta');

        assert.strictEqual(db._doc('atd_ocorrencias', f0.id).status, 'em_atendimento', 'f0 intacta');
        assert.strictEqual(db._doc('atd_ocorrencias', f0.id).versao, 2);
        assert.strictEqual(db._doc('atd_ocorrencias', f1.id).status, 'cancelada', 'f1 intacta');
        assert.strictEqual(db._doc('atd_ocorrencias', f3.id).status, 'status_estranho', 'f3 intacta');
        assert.strictEqual(db._doc('atd_ocorrencias', f2.id).status, 'encerrada');

        // Corrige status anomalo de f3 e repete encerrarEmLote -> fecha f0 e f3 e fecha a mae
        await db.collection('atd_ocorrencias').doc(f3.id).update({ status: 'aberta' });
        const retry = await g.encerrarEmLote(maeId, { versao: 1, solucao: 'Energia voltou no POP' }, ator);
        assert.strictEqual(retry.ok, true);
        assert.strictEqual(retry.encerradas, 2, 'f0 e f3 encerradas no retry');
        assert.strictEqual(retry.ja_fechadas, 3, 'f1, f2 e f4 ja fechadas');
        assert.strictEqual(retry.puladas, 0);
        assert.strictEqual(retry.ocorrencia.status, 'encerrada');
        assert.strictEqual(retry.ocorrencia.versao, 2);
    });

    test('item 4: usuario restrito ao POP so encerra filhas do proprio POP e conta as outras em fora_do_escopo', async () => {
        const db = bancoComQueda({ qtd: 4, pon: '0/8/1', pop: 'OURO-PE', popId: '2' });
        const lista = await popNome.carregarPops(db);
        const podeOuro = (pop) => pop !== null && popNome.casaPop('OURO', pop, lista);
        const g = svcGrupo(db);

        const aberto = await g.abrirGrupo({ chave: 'grp-escopo-enc1', pon: '0/8/1' }, ator);
        const maeId = aberto.ocorrencia.id;
        // Simula 2 filhas cujo contrato/POP pertence a JME-PE (pop_id '1')
        await db.collection('atd_ocorrencias').doc(aberto.filhas[0].id).update({ pop_id: '1', pop: 'JME-PE' });
        await db.collection('atd_ocorrencias').doc(aberto.filhas[1].id).update({ pop_id: '1', pop: 'JME-PE' });

        const res = await g.encerrarEmLote(
            maeId,
            { versao: 1, solucao: 'Link OURO normalizado' },
            ator,
            { restrito: true, podePop: podeOuro },
        );
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.encerradas, 2);
        assert.strictEqual(res.fora_do_escopo, 2);
        assert.strictEqual(res.ja_fechadas, 0);
        assert.strictEqual(res.puladas, 0);
        assert.strictEqual(res.total_filhas, 4);

        // Filhas de JME-PE permaneceram abertas e intactas
        assert.strictEqual(db._doc('atd_ocorrencias', aberto.filhas[0].id).status, 'aberta');
        assert.strictEqual(db._doc('atd_ocorrencias', aberto.filhas[1].id).status, 'aberta');
        // Filhas de OURO-PE foram encerradas
        assert.strictEqual(db._doc('atd_ocorrencias', aberto.filhas[2].id).status, 'encerrada');
        assert.strictEqual(db._doc('atd_ocorrencias', aberto.filhas[3].id).status, 'encerrada');
    });

    test('item 5: deduplicacao filtra por tipo e pagina ate esgotar (limit nunca corta mesmo motivo)', async () => {
        const extras = { atd_ocorrencias: {} };
        // 180 ocorrencias abertas de OUTRO motivo (cobranca) para k1
        for (let i = 0; i < 180; i++) {
            extras.atd_ocorrencias[`a_outro_${String(i).padStart(4, '0')}`] = {
                contrato_id: 'k1', cliente_id: 'c1', tipo: 'cobranca', em_aberto: true, status: 'aberta',
            };
        }
        // 160 ocorrencias abertas do MESMO motivo (sem_conexao) para k1 (> LOTE_DEDUP=150)
        for (let i = 0; i < 160; i++) {
            extras.atd_ocorrencias[`b_mesmo_${String(i).padStart(4, '0')}`] = {
                contrato_id: 'k1', cliente_id: 'c1', tipo: 'sem_conexao', em_aberto: true, status: 'aberta',
            };
        }
        // 1 ocorrencia aberta de sem_conexao para k2 com id no fim da ordem (cai na 2a pagina!)
        extras.atd_ocorrencias.zzz_k2_sem_conexao = {
            contrato_id: 'k2', cliente_id: 'c2', tipo: 'sem_conexao', em_aberto: true, status: 'aberta',
        };

        const db = bancoComQueda({ qtd: 5, pon: '0/7/2', extras });
        const r = await svcGrupo(db).abrirGrupo({ chave: 'grp-dedup-pag1', pon: '0/7/2' }, ator);
        assert.deepStrictEqual(r.resumo, { total_afetados: 5, filhas_criadas: 3, ignoradas_duplicadas: 2, ignoradas: 0 });
        const criadas = new Set(r.filhas.map((f) => f.contrato_id));
        assert.strictEqual(criadas.has('k1'), false, 'k1 deduplicado');
        assert.strictEqual(criadas.has('k2'), false, 'k2 na 2a pagina nao foi cortado pelo limit');
        assert.strictEqual(criadas.has('k3'), true);

        const qDedup = db.consultas.filter((c) => c.colecao === 'atd_ocorrencias' && c.filtros.some(([f]) => f === 'contrato_id'));
        assert.ok(qDedup.length >= 2, 'paginou alem do primeiro lote');
        assert.ok(qDedup.every((c) => c.filtros.some(([f, op, v]) => f === 'tipo' && op === '==' && v === 'sem_conexao')), 'incluiu tipo na query');
    });

    test('item 6: deduplica mae por alvo (PON/POP) com doc-trava na transacao (inclusive concorrente) e libera ao fechar', async () => {
        const db = bancoComQueda({ qtd: 4, pon: '0/7/2' });
        const g = svcGrupo(db);

        // Duas pessoas ao mesmo tempo abrindo a mesma queda (chaves diferentes)
        const [rA, rB] = await Promise.allSettled([
            g.abrirGrupo({ chave: 'grp-conc-a01', pon: '0/7/2' }, { id: 'u1', nome: 'Ana' }),
            g.abrirGrupo({ chave: 'grp-conc-b01', pon: '0/7/2' }, { id: 'u2', nome: 'Beto' }),
        ]);
        const ok = [rA, rB].filter((x) => x.status === 'fulfilled');
        const falha = [rA, rB].filter((x) => x.status === 'rejected');
        assert.strictEqual(ok.length, 1, 'exatamente uma abertura concorrente vence');
        assert.strictEqual(falha.length, 1, 'a outra recebe 409 grupo_ja_aberto');
        const maeAbertaId = ok[0].value.ocorrencia.id;
        assert.strictEqual(falha[0].reason.status, 409);
        assert.strictEqual(falha[0].reason.corpo.codigo, 'grupo_ja_aberto');
        assert.strictEqual(falha[0].reason.corpo.ocorrencia_id, maeAbertaId);

        // Terceira tentativa sequencial tambem devolve 409 grupo_ja_aberto com o id da mae
        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-conc-c01', pon: '0/7/2' }, { id: 'u3', nome: 'Caio' }),
            (e) => e.status === 409 && e.corpo.codigo === 'grupo_ja_aberto' && e.corpo.ocorrencia_id === maeAbertaId,
        );

        // Depois de encerrar em lote, a trava e liberada e nova queda no mesmo alvo abre normalmente
        await g.encerrarEmLote(maeAbertaId, { versao: 1, solucao: 'Queda resolvida' }, ator);
        const nova = await g.abrirGrupo({ chave: 'grp-conc-d01', pon: '0/7/2' }, ator);
        assert.strictEqual(nova.ok, true);
        assert.notStrictEqual(nova.ocorrencia.id, maeAbertaId);

        // Deduplicacao por POP tambem funciona (nome curto 'JME' vs nome completo 'JME-PE')
        const maePop = await g.abrirGrupo({ chave: 'grp-pop-dup1', por: 'pop', pop: 'JME', criar_filhas: false }, ator);
        await assert.rejects(
            g.abrirGrupo({ chave: 'grp-pop-dup2', por: 'pop', pop: 'JME-PE', criar_filhas: false }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'grupo_ja_aberto' && e.corpo.ocorrencia_id === maePop.ocorrencia.id,
        );
    });

    test('item 7: /status (mudarStatus) bloqueia encerrar ou cancelar mae com filhas abertas (409 use_encerrar_lote)', async () => {
        const db = bancoComQueda({ qtd: 2, pon: '0/7/2' });
        const g = svcGrupo(db);
        const oc = svcOc(db);
        const aberto = await g.abrirGrupo({ chave: 'grp-status-blq1', pon: '0/7/2' }, ator);
        const maeId = aberto.ocorrencia.id;

        // Encerrar ou cancelar via mudarStatus com filhas abertas = 409 use_encerrar_lote
        await assert.rejects(
            oc.mudarStatus(maeId, { status: 'encerrada', versao: 1, solucao: 'Tentando fechar so a mae' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'use_encerrar_lote',
        );
        await assert.rejects(
            oc.mudarStatus(maeId, { status: 'cancelada', versao: 1, motivo: 'Tentando cancelar so a mae' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'use_encerrar_lote',
        );

        // Mudar para em_atendimento continua permitido
        const emAtd = await oc.mudarStatus(maeId, { status: 'em_atendimento', versao: 1 }, ator);
        assert.strictEqual(emAtd.ocorrencia.status, 'em_atendimento');

        // Quando todas as filhas ja estao fechadas, fechar a mae via mudarStatus funciona e libera a trava
        for (const f of aberto.filhas) {
            await oc.mudarStatus(f.id, { status: 'encerrada', versao: 1, solucao: 'Resolvida individualmente' }, ator);
        }
        const fechada = await oc.mudarStatus(maeId, { status: 'encerrada', versao: 2, solucao: 'Todas filhas ja fechadas' }, ator);
        assert.strictEqual(fechada.ocorrencia.status, 'encerrada');
        assert.strictEqual(db._docs(GRUPOS.TRAVAS_GRUPO).length, 0, 'trava liberada ao fechar mae sem filhas abertas');
    });

    test('item 9: contrato nao resolvido em cad_contratos grava contrato_id null + login (nunca id cru do SGP)', async () => {
        const db = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME-PE' } },
            sessoes_agora: {
                atual: {
                    lido_em: '2026-12-13T14:58:00.000Z',
                    eventos: {
                        'sem.cad1': { id: 'e1', voltou_em: null },
                        'orfao.srv': { id: 'e2', voltou_em: null },
                    },
                },
            },
            sessoes_eventos: {
                e1: { login: 'SEM.CAD1', contrato_id: '888777', pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
                e2: { login: 'orfao.srv', contrato_id: '888778', pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
            },
            cad_contratos: {},
            cad_servicos: {
                sv_orfao: { contrato_id: 'inexistente_no_cad', login: 'orfao.srv', login_min: 'orfao.srv' },
            },
            cad_clientes: {},
        }, { exigirLimit: true });

        const r = await svcGrupo(db).abrirGrupo({ chave: 'grp-sem-cad-1', pon: '0/7/2' }, ator);
        assert.strictEqual(r.resumo.filhas_criadas, 2);
        for (const f of r.filhas) {
            assert.strictEqual(f.contrato_id, null, `nao deve gravar id cru do SGP (${f.login})`);
            assert.strictEqual(f.cliente_id, null);
            assert.ok(f.login === 'sem.cad1' || f.login === 'orfao.srv');
        }
        assert.strictEqual(db._doc('atd_ocorrencias', r.filhas[0].id).contrato_id, null);
    });
});

describe('Revisao E5 (rodada 2) — montando bloqueia fechamento, create sem overwrite, retry_lote, orfaos e firestoreFalso', () => {
    test('r2-1: mae em estado_grupo montando nao pode ser fechada (/status e encerrar-lote = 409 grupo_montando) e so completa se em_aberto', async () => {
        const db = bancoComQueda({ qtd: 3, pon: '0/7/2' });
        const batchOrig = db.batch.bind(db);
        let falharBatch = true;
        db.batch = () => {
            const b = batchOrig();
            const commitOrig = b.commit;
            b.commit = async () => {
                if (falharBatch) throw new Error('UNAVAILABLE: batch 1 falhou');
                return commitOrig();
            };
            return b;
        };

        const g = svcGrupo(db);
        const oc = svcOc(db);
        await assert.rejects(g.abrirGrupo({ chave: 'grp-r2-mont1', pon: '0/7/2' }, ator), /batch 1 falhou/);

        const [[maeId, maeDoc]] = db._docs('atd_ocorrencias').filter(([, d]) => d.eh_grupo === true);
        assert.strictEqual(maeDoc.estado_grupo, 'montando');
        assert.strictEqual(db._docs('atd_ocorrencias').filter(([, d]) => d.grupo_id === maeId).length, 0);

        // /status (encerrar e cancelar) bloqueia com 409 grupo_montando mesmo com 0 filhas no banco
        await assert.rejects(
            oc.mudarStatus(maeId, { status: 'encerrada', versao: 1, solucao: 'Tentando fechar montando' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'grupo_montando' && /repita a abertura para completar/i.test(e.corpo.erro),
        );
        await assert.rejects(
            oc.mudarStatus(maeId, { status: 'cancelada', versao: 1, motivo: 'Tentando cancelar montando' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'grupo_montando' && /repita a abertura para completar/i.test(e.corpo.erro),
        );

        // encerrar-lote tambem bloqueia com 409 grupo_montando
        await assert.rejects(
            g.encerrarEmLote(maeId, { versao: 1, solucao: 'Tentando encerrar lote montando' }, ator),
            (e) => e.status === 409 && e.corpo.codigo === 'grupo_montando' && /repita a abertura para completar/i.test(e.corpo.erro),
        );

        // Se a mae ja NAO estiver em_aberto (ex.: fechada manualmente no banco), montarRepetido/gravarFilhasFaltantes NAO cria filhas
        falharBatch = false;
        await db.collection('atd_ocorrencias').doc(maeId).update({ status: 'cancelada', em_aberto: false });
        const repFechada = await g.abrirGrupo({ chave: 'grp-r2-mont1', pon: '0/7/2' }, ator);
        assert.strictEqual(repFechada.repetido, true);
        assert.strictEqual(repFechada.filhas.length, 0);
        assert.strictEqual(db._docs('atd_ocorrencias').filter(([, d]) => d.grupo_id === maeId).length, 0, 'nao cria filhas para mae fechada');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).estado_grupo, 'montando', 'nao altera estado_grupo de mae fechada');
    });

    test('r2-2: gravarFilhasFaltantes usa create (nunca set) e ignora ALREADY_EXISTS sem sobrescrever filha ja mexida', async () => {
        const db = bancoComQueda({ qtd: 3, pon: '0/7/2' });
        const batchOrig = db.batch.bind(db);
        let falharPrimeiro = true;
        let chamadasSetBatch = 0;
        let chamadasCreateBatch = 0;
        db.batch = () => {
            const b = batchOrig();
            const setOrig = b.set;
            const createOrig = b.create;
            const commitOrig = b.commit;
            b.set = (...args) => { chamadasSetBatch++; return setOrig(...args); };
            b.create = (...args) => { chamadasCreateBatch++; return createOrig(...args); };
            b.commit = async () => {
                if (falharPrimeiro) {
                    falharPrimeiro = false;
                    throw new Error('UNAVAILABLE: queda antes de gravar filhas');
                }
                return commitOrig();
            };
            return b;
        };

        const g = svcGrupo(db);
        await assert.rejects(g.abrirGrupo({ chave: 'grp-r2-create1', pon: '0/7/2' }, ator), /queda antes de gravar filhas/);
        const [[maeId, maeDoc]] = db._docs('atd_ocorrencias').filter(([, d]) => d.eh_grupo === true);
        const f0Id = maeDoc.filhas_ids[0];
        const f1Id = maeDoc.filhas_ids[1];
        const f2Id = maeDoc.filhas_ids[2];

        // Simula corrida: f0 surge e ja e alterada DEPOIS do lerPorIds da repeticao e ANTES do batch.commit()
        const getAllOrig = db.getAll.bind(db);
        let injetouCorrida = false;
        db.getAll = async (...refs) => {
            const res = await getAllOrig(...refs);
            if (!injetouCorrida && refs.some((r) => r.id === f0Id)) {
                injetouCorrida = true;
                // f0 nasce e ja e encerrada por outro processo apos lerPorIds devolver inexistente
                await db.collection('atd_ocorrencias').doc(f0Id).set({
                    protocolo: maeDoc._filhas_plano[0].protocolo,
                    contrato_id: 'k1', cliente_id: 'c1', login: 'cli1',
                    tipo: 'sem_conexao', status: 'encerrada', em_aberto: false,
                    solucao: 'Editada antes do create', grupo_id: maeId, eh_grupo: false, versao: 2,
                });
            }
            return res;
        };

        chamadasSetBatch = 0;
        chamadasCreateBatch = 0;
        const r = await g.abrirGrupo({ chave: 'grp-r2-create1', pon: '0/7/2' }, ator);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.repetido, true);
        assert.strictEqual(chamadasSetBatch, 0, 'nunca usa batch.set em gravarFilhasFaltantes');
        assert.ok(chamadasCreateBatch > 0, 'usa batch.create');
        assert.strictEqual(db._doc('atd_ocorrencias', maeId).estado_grupo, 'completo');

        // f0 que ja existia e estava mexida NAO foi sobrescrita
        const f0Banco = db._doc('atd_ocorrencias', f0Id);
        assert.strictEqual(f0Banco.status, 'encerrada');
        assert.strictEqual(f0Banco.solucao, 'Editada antes do create');
        assert.strictEqual(f0Banco.versao, 2);

        // f1 e f2 que faltavam foram criadas normalmente
        assert.strictEqual(db._doc('atd_ocorrencias', f1Id).status, 'aberta');
        assert.strictEqual(db._doc('atd_ocorrencias', f2Id).status, 'aberta');
        assert.strictEqual(r.filhas.length, 3);
        assert.strictEqual(r.filhas.find((f) => f.id === f0Id).status, 'encerrada');
    });

    test('r2-4: evento sem contrato, cliente nem login nao cria filha orfa e conta em ignoradas', async () => {
        const db = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME-PE' } },
            sessoes_agora: {
                atual: {
                    lido_em: '2026-12-13T14:58:00.000Z',
                    eventos: {
                        'cli.ok': { id: 'e1', voltou_em: null },
                        'so.login': { id: 'e2', voltou_em: null },
                        'sem.nada1': { id: 'e3', voltou_em: null },
                        'sem.nada2': { id: 'e4', voltou_em: null },
                    },
                },
            },
            sessoes_eventos: {
                e1: { login: 'cli.ok', contrato_id: 'k1', pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
                e2: { login: 'so.login', contrato_id: null, pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
                e3: { login: null, contrato_id: null, pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
                e4: { login: '   ', contrato_id: '999888', pop: 'JME-PE', pon: '0/7/2', voltou_em: null },
            },
            cad_contratos: { k1: { cliente_id: 'c1', pop_id: '1' } },
            cad_clientes: { c1: { nome: 'Cliente Um' } },
        }, { exigirLimit: true });

        const g = svcGrupo(db);
        const r = await g.abrirGrupo({ chave: 'grp-r2-orfao1', pon: '0/7/2' }, ator);
        assert.strictEqual(r.ok, true);
        assert.deepStrictEqual(r.resumo, {
            total_afetados: 4,
            filhas_criadas: 2,
            ignoradas_duplicadas: 0,
            ignoradas: 2,
        });
        assert.strictEqual(r.filhas.length, 2);
        assert.ok(r.filhas.every((f) => f.contrato_id || f.cliente_id || f.login), 'nenhuma filha orfa');
        const filhasBanco = db._docs('atd_ocorrencias').filter(([, d]) => d.grupo_id === r.ocorrencia.id);
        assert.strictEqual(filhasBanco.length, 2);

        // Repeticao devolve o mesmo resumo com ignoradas: 2
        const r2 = await g.abrirGrupo({ chave: 'grp-r2-orfao1', pon: '0/7/2' }, ator);
        assert.strictEqual(r2.repetido, true);
        assert.deepStrictEqual(r2.resumo, r.resumo);
    });

    test('r2-5: firestoreFalso falha em leitura apos escrita na transacao, em batch > 500 ops e em create duplicado', async () => {
        const db = criarFirestoreFalso({ itens: { a: { v: 1 } } });

        // Leitura depois de escrita dentro da transacao deve falhar e nao gravar nada
        await assert.rejects(
            db.runTransaction(async (tx) => {
                const refA = db.collection('itens').doc('a');
                const refB = db.collection('itens').doc('b');
                await tx.get(refA);
                tx.set(refB, { v: 2 });
                await tx.get(refA);
            }),
            /leitura depois de escrita/i,
        );
        assert.strictEqual(db._doc('itens', 'b'), undefined, 'escrita anterior nao e aplicada quando transacao falha');

        // Batch com 501 operacoes falha e nao grava nada
        const grande = db.batch();
        for (let i = 0; i < 501; i++) grande.set(db.collection('lote').doc(`d${i}`), { i });
        await assert.rejects(grande.commit(), /500/);
        assert.strictEqual(db._docs('lote').length, 0);

        // Batch com 500 operacoes passa
        const limite = db.batch();
        for (let i = 0; i < 500; i++) limite.set(db.collection('lote').doc(`d${i}`), { i });
        await limite.commit();
        assert.strictEqual(db._docs('lote').length, 500);

        // batch.create atomico: se 1 doc ja existe, falha com ALREADY_EXISTS (code 6) sem aplicar o resto
        const bCreate = db.batch();
        bCreate.create(db.collection('itens').doc('novo'), { v: 10 });
        bCreate.create(db.collection('itens').doc('a'), { v: 99 });
        await assert.rejects(bCreate.commit(), (e) => e.code === 6 && /ALREADY_EXISTS/.test(e.message));
        assert.strictEqual(db._doc('itens', 'a').v, 1, 'doc existente intacto');
        assert.strictEqual(db._doc('itens', 'novo'), undefined, 'batch atomico nao grava parcialmente');
    });
});
