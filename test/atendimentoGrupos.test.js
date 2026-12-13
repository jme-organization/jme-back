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
        assert.deepStrictEqual(r.resumo, { total_afetados: 12, filhas_criadas: 12, ignoradas_duplicadas: 0 });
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
        assert.deepStrictEqual(r.resumo, { total_afetados: 12, filhas_criadas: 10, ignoradas_duplicadas: 2 });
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

        await g.encerrarEmLote(grupo.id, { versao: 1, solucao: 'Fibra restaurada' }, ator);
        await assert.rejects(g.encerrarEmLote(grupo.id, { versao: 2, solucao: 'De novo' }, ator), (e) => e.status === 409 && e.corpo.codigo === 'transicao_invalida');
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
            wrap('set'); wrap('update'); wrap('delete');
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
        assert.deepStrictEqual(tamanhosBatch, [400, 100], 'encerramento tambem em batches <= 500');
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
