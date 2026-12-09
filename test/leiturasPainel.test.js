// test/leiturasPainel.test.js — PR perf/paginacao-leituras
// Prova, rota por rota, que o codigo novo devolve EXATAMENTE a mesma resposta que
// o antigo (test/fixtures/rotasLegado.js, copia congelada do "antes") sobre o
// mesmo Firestore falso, e que le menos (leituras cobradas e/ou idas ao banco).
'use strict';

// routes/cobranca e routes/clientes puxam config/firebase (sem credencial no CI).
const { instalarFirebaseFalso, criarDbFalso } = require('./helpers/ambienteSeguro');
instalarFirebaseFalso(criarDbFalso());

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const montarLegado = require('./fixtures/rotasLegado');
const cacheLeituras = require('../services/cacheLeituras');
const sseService = require('../services/sseService');
const { getCicloAtual } = require('../services/statusService');

const DIA_MS = 86400000;

function montarDados({ logsBot = 250, cancelamentos = 0 } = {}) {
    const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const hojeStr = new Date().toISOString().split('T')[0];
    const amanhaStr = new Date(Date.now() + DIA_MS).toISOString().split('T')[0];
    const hoje = new Date();
    const mesAtual = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`;
    const mesPassadoD = new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1);
    const mesPassado = `${mesPassadoD.getFullYear()}-${String(mesPassadoD.getMonth() + 1).padStart(2, '0')}`;

    const dados = {
        bases: {
            1: { nome: 'JME', criado_em: '2025-01-01T00:00:00.000Z' },
            2: { nome: 'Outra', criado_em: '2025-03-01T00:00:00.000Z' },
        },
        'bases/1/datas_base': { d1: { dia: 10 }, d2: { dia: 20 } },
        'bases/2/datas_base': { x: { dia: 30 } },
        clientes: {},
        promessas: {
            p1: { status: 'pendente', data_promessa: hojeStr, nome: 'Ana', numero: '5511' },
            p2: { status: 'pendente', data_promessa: hojeStr, nome: 'Bia', numero: '5512' },
            p3: { status: 'pendente', data_promessa: amanhaStr, nome: 'Caio' },
            p4: { status: 'pendente', data_promessa: amanhaStr, nome: 'Duda' },
            p5: { status: 'pendente', data_promessa: amanhaStr, nome: 'Edu' },
            p6: { status: 'pago', data_promessa: hojeStr, nome: 'Fabi' },
        },
        chamados: {
            c1: { status: 'aberto', aberto_em: Date.now() - 2 * DIA_MS, assunto: 'x' },
            c2: { status: 'aberto', aberto_em: Date.now(), assunto: 'y' },
            c3: { status: 'fechado', aberto_em: Date.now() - 9 * DIA_MS },
        },
        conversas: {
            v1: { ultima_em: '2026-12-01T10:00:00.000Z', nao_lidas: 2 },
            v2: { ultima_em: '2026-12-02T10:00:00.000Z', nao_lidas: 0 },
        },
        novos_clientes: {
            n1: { status: 'finalizado', finalizado_em: `${mesAtual}-05T10:00:00.000Z`, cadastrado_em: '2026-11-01T00:00:00.000Z', nome: 'N1' },
            n2: { status: 'confirmado', finalizado_em: `${mesPassado}-15T10:00:00.000Z`, cadastrado_em: '2026-11-02T00:00:00.000Z', nome: 'N2' },
            n3: { status: 'pendente', cadastrado_em: '2026-11-03T00:00:00.000Z', nome: 'N3' },
        },
        cancelamentos: {
            k1: { status: 'confirmado', confirmado_em: `${mesAtual}-02T10:00:00.000Z`, solicitado_em: '2026-11-20T00:00:00.000Z', nome: 'K1' },
            k2: { status: 'solicitado', solicitado_em: '2026-11-21T00:00:00.000Z', nome: 'K2' },
            k3: { status: 'confirmado', confirmado_em: `${mesPassado}-09T10:00:00.000Z`, solicitado_em: '2026-11-19T00:00:00.000Z', nome: 'K3' },
        },
        carne_solicitacoes: {
            s1: { cliente_id: 'c01', status: 'solicitado', solicitado_em: '2026-11-25T00:00:00.000Z', nome: 'S1' },
            s2: { status: 'impresso', solicitado_em: '2026-11-26T00:00:00.000Z', nome: 'S2' },
        },
        instalacoes_agendadas: {
            a1: { status: 'agendado', data: '2026-12-10', criado_em: '2026-12-01' },
            a2: { status: 'concluido', data: '2026-12-08', criado_em: '2026-12-02' },
        },
        log_cobrancas: {},
        log_bot: {},
    };

    const STATUS = ['pago', 'pendente', 'isento', 'promessa', 'bloqueado', 'cancelado', 'em_dia', undefined, 'pendente', 'outro'];
    const DIAS = [10, 20, 30, '20', undefined, 10, 20];
    for (let i = 1; i <= 45; i++) {
        const id = `c${String(i).padStart(2, '0')}`;
        const c = {
            nome: `Cliente ${String(46 - i).padStart(2, '0')}`,
            base_id: i === 7 ? '1' : (i % 3 === 0 ? 2 : 1),
            forma_pagamento: i % 2 ? 'pix' : 'dinheiro',
            ...(i % 4 ? { telefones: [`55${i}`] } : { telefone: `55${i}` }),
        };
        const st = STATUS[i % STATUS.length];
        if (st !== undefined) c.status = st;
        const dia = DIAS[i % DIAS.length];
        if (dia !== undefined) c.dia_vencimento = dia;
        if (i % 5 === 0) c.baixa_sgp = 1;
        dados.clientes[id] = c;
        // Historico do ciclo atual pra parte dos clientes de dia 10/20/30
        // (pago, isento ou pendente) e um registro de ciclo velho que nao conta.
        if (typeof dia === 'number' && i % 2 === 0) {
            const ciclo = getCicloAtual(dia, agoraBR);
            dados[`clientes/${id}/historico_pagamentos`] = {
                [ciclo.docId]: { status: ['pago', 'isento', 'pendente'][i % 3] },
                '2001-01': { status: 'pago' },
            };
        }
    }
    for (let i = 0; i < 30; i++) {
        dados.log_cobrancas[`lc${i}`] = { enviado_em: new Date(Date.now() - (i % 10) * DIA_MS - i * 1000).toISOString() };
    }
    for (let i = 0; i < logsBot; i++) {
        dados.log_bot[`lb${String(i).padStart(4, '0')}`] = {
            criado_em: new Date(Date.UTC(2026, 10, 1) + i * 60000).toISOString(),
            numero: i % 2 ? 'A' : 'B', direcao: 'entrada', conteudo: `m${i}`,
        };
    }
    for (let i = 0; i < cancelamentos; i++) {
        dados.cancelamentos[`kx${String(i).padStart(3, '0')}`] = { status: 'solicitado', solicitado_em: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() };
    }
    return dados;
}

const clonar = (o) => JSON.parse(JSON.stringify(o));

function montarApps(dados) {
    const dbVelho = criarFirestoreFalso(clonar(dados));
    const dbNovo = criarFirestoreFalso(clonar(dados));
    const velho = express();
    montarLegado(velho, { db: dbVelho });
    const novo = express();
    novo.use(express.json());
    novo.use(cacheLeituras.invalidarEmEscrita);
    const ctx = { db: dbNovo, banco: {}, sseService: null, ADMINISTRADORES: [] };
    for (const r of ['dashboard', 'relatorios', 'clientes', 'logs', 'cancelamentos', 'instalacoes', 'instalacoes-agendadas', 'cobranca']) {
        require(`../routes/${r}`)(novo, ctx);
    }
    // Rota de escrita qualquer, pra provar o middleware de invalidacao.
    novo.post('/api/escrita-teste', async (req, res) => {
        await dbNovo.collection('clientes').doc(req.body.id).update(req.body.campos);
        res.json({ ok: true });
    });
    return { velho, novo, dbVelho, dbNovo };
}

async function medir(app, db, url) {
    const antes = { total: db.leituras.total, idas: db.leituras.idas };
    const r = await request(app).get(url);
    return { status: r.status, body: r.body, leituras: db.leituras.total - antes.total, idas: db.leituras.idas - antes.idas };
}

// Mudanca de SEMANTICA de proposito, depois do legado congelado: desde
// 08/12/2026 o pedido de cancelamento deixa o cliente na base com status
// 'cancelado' (antes apagava). /api/bases e o dashboard tiram o cancelado do
// total; a planilha tira todo fora-do-ciclo (bloqueado e cancelado) e devolve
// `fora_do_ciclo` e `cancelados` a parte. `ajustar` leva a resposta do
// legado para a semantica nova, calculada direto dos dados — o resto da
// resposta continua tendo que ser identico.
const canceladosDaBase = (dados, baseId) => Object.values(dados.clientes)
    .filter(c => c.base_id === parseInt(baseId) && c.status === 'cancelado').length;
const AJUSTE_CANCELADO = {
    '/api/dashboard/resumo-bases': (body, dados) => {
        for (const b of body.bases) { const k = canceladosDaBase(dados, b.id); b.total -= k; b.cancelados = k; }
        return body;
    },
    '/api/bases': (body, dados) => {
        for (const b of body) { const k = canceladosDaBase(dados, b.id); b.total -= k; b.cancelados = k; }
        return body;
    },
    '/api/planilha/resumo': (body, dados) => {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        for (const [dia, aba] of Object.entries(body)) {
            const ciclo = getCicloAtual(parseInt(dia), agoraBR);
            const daAba = Object.entries(dados.clientes).filter(([, c]) => c.dia_vencimento === parseInt(dia));
            const fora = daAba.filter(([, c]) => ['cancelado', 'bloqueado'].includes(c.status));
            const noCiclo = daAba.filter(([, c]) => !['cancelado', 'bloqueado'].includes(c.status));
            const pago = ([id]) => ['pago', 'isento'].includes(dados[`clientes/${id}/historico_pagamentos`]?.[ciclo.docId]?.status);
            aba.pagos = noCiclo.filter(pago).length;
            aba.total = noCiclo.length;
            aba.pendentes = aba.total - aba.pagos;
            aba.fora_do_ciclo = fora.length;
            aba.cancelados = fora.filter(([, c]) => c.status === 'cancelado').length;
            for (const [, c] of fora) aba.clientes.find(x => x.nome === c.nome).status = c.status;
        }
        return body;
    },
};

async function compararMesmaResposta(url, { menosLeituras = true, menosIdas = false } = {}) {
    const dados = montarDados();
    const { velho, novo, dbVelho, dbNovo } = montarApps(dados);
    const v = await medir(velho, dbVelho, url);
    const n = await medir(novo, dbNovo, url);
    assert.strictEqual(v.status, 200, `legado ${url} respondeu ${v.status}`);
    assert.strictEqual(n.status, 200, `novo ${url} respondeu ${n.status}`);
    const esperado = AJUSTE_CANCELADO[url] ? AJUSTE_CANCELADO[url](clonar(v.body), dados) : v.body;
    assert.deepStrictEqual(n.body, esperado, `${url}: resposta diferente do legado`);
    if (menosLeituras) assert.ok(n.leituras < v.leituras, `${url}: leu ${n.leituras}, legado ${v.leituras}`);
    else assert.ok(n.leituras <= v.leituras, `${url}: leu ${n.leituras}, legado ${v.leituras}`);
    if (menosIdas) assert.ok(n.idas < v.idas, `${url}: ${n.idas} idas, legado ${v.idas}`);
    // Segunda abertura dentro do TTL: zero leitura (cache).
    const n2 = await medir(novo, dbNovo, url);
    return { v, n, n2, novo, dbNovo };
}

describe('leituras do painel: mesma resposta, menos leitura', () => {
    beforeEach(() => cacheLeituras.invalidar());

    test('fixture cobre os casos que mudam numero (sanidade)', async () => {
        const { velho, dbVelho } = montarApps(montarDados());
        const r = (await medir(velho, dbVelho, '/api/dashboard/resumo-bases')).body;
        const jme = r.bases.find(b => b.id === '1');
        assert.ok(jme.pagos > 0 && jme.pendentes > 0 && jme.promessas > 0 && jme.bloqueados > 0);
        const p = (await medir(velho, dbVelho, '/api/planilha/resumo')).body;
        assert.ok(p['10'].pagos > 0 && p['10'].pendentes > 0);
        const a = (await medir(velho, dbVelho, '/api/dashboard/alertas')).body;
        assert.ok(a.promessasHoje === 2 && a.promessasAmanha === 3 && a.chamadosAbertos === 1);
    });

    test('/api/dashboard/resumo-bases: count() no lugar de ler a base; cache 60s', async () => {
        const { n2 } = await compararMesmaResposta('/api/dashboard/resumo-bases');
        assert.strictEqual(n2.leituras, 0);
    });

    test('/api/dashboard/alertas: count() em promessasAmanha; cache 30s', async () => {
        const { n2 } = await compararMesmaResposta('/api/dashboard/alertas');
        assert.strictEqual(n2.leituras, 0);
    });

    test('/api/dashboard/fluxo-clientes: sem consulta duplicada, count() nos totais', async () => {
        const { n, v, n2 } = await compararMesmaResposta('/api/dashboard/fluxo-clientes', { menosIdas: true });
        assert.ok(n.idas <= 4 && v.idas === 6);
        assert.strictEqual(n2.leituras, 0);
    });

    test('/api/bases: count() por base; cache 60s', async () => {
        const { n2 } = await compararMesmaResposta('/api/bases');
        assert.strictEqual(n2.leituras, 0);
    });

    test('/api/graficos/cobrancas: mesma serie; cache 60s', async () => {
        const { n2 } = await compararMesmaResposta('/api/graficos/cobrancas', { menosLeituras: false });
        assert.strictEqual(n2.leituras, 0);
    });

    test('/api/planilha/resumo: historico do ciclo via getAll (menos idas), cache por (dia, ciclo)', async () => {
        const { n, v, n2 } = await compararMesmaResposta('/api/planilha/resumo', { menosLeituras: false, menosIdas: true });
        assert.strictEqual(n.leituras, v.leituras, 'a primeira abertura le o mesmo (historico por ciclo e semantica)');
        assert.ok(n.idas <= 6, `idas: ${n.idas}`);
        assert.strictEqual(n2.leituras, 0);
    });

    test('planilha: escrita pela API invalida o cache e a proxima leitura ve o dado novo', async () => {
        const { novo, dbNovo } = montarApps(montarDados());
        const antes = (await medir(novo, dbNovo, '/api/planilha/resumo')).body;
        const alvo = antes['10'].clientes.find(c => c.status === 'pendente');
        const [id] = Object.entries(dbNovo._docs('clientes').reduce((m, [k, d]) => ({ ...m, [k]: d }), {}))
            .find(([, d]) => d.nome === alvo.nome);
        await request(novo).post('/api/escrita-teste').send({ id, campos: { status: 'promessa' } }).expect(200);
        const depois = await medir(novo, dbNovo, '/api/planilha/resumo');
        assert.ok(depois.leituras > 0, 'cache tinha que ter sido apagado');
        assert.strictEqual(depois.body['10'].clientes.find(c => c.nome === alvo.nome).status, 'promessa');
    });

    test('sseService.notificar invalida o cache (escrita de timer)', async () => {
        const { novo, dbNovo } = montarApps(montarDados());
        await medir(novo, dbNovo, '/api/dashboard/alertas');
        assert.strictEqual((await medir(novo, dbNovo, '/api/dashboard/alertas')).leituras, 0);
        sseService.notificar('clientes');
        assert.ok((await medir(novo, dbNovo, '/api/dashboard/alertas')).leituras > 0);
    });

    test('sseService.notificar("conversas") NAO invalida o cache', async () => {
        const { novo, dbNovo } = montarApps(montarDados());
        await medir(novo, dbNovo, '/api/dashboard/alertas');
        sseService.notificar('conversas');
        assert.strictEqual((await medir(novo, dbNovo, '/api/dashboard/alertas')).leituras, 0);
        for (const r of ['promessas', 'chamados', 'cancelamentos']) {
            sseService.notificar(r);
            assert.ok((await medir(novo, dbNovo, '/api/dashboard/alertas')).leituras > 0, r);
        }
    });

    test('cache: calculo que comecou antes de invalidar nao e guardado', async () => {
        let n = 0;
        let soltar;
        const lento = cacheLeituras.lembrar('t', 60000, () => new Promise(r => { soltar = r; }));
        cacheLeituras.invalidar();
        soltar(++n);
        assert.strictEqual(await lento, 1);
        assert.strictEqual(await cacheLeituras.lembrar('t', 60000, async () => ++n), 2);
        assert.strictEqual(await cacheLeituras.lembrar('t', 60000, async () => ++n), 2, 'agora sim do cache');
    });

    test('cache: erro nao fica guardado', async () => {
        await assert.rejects(cacheLeituras.lembrar('e', 60000, async () => { throw new Error('x'); }));
        assert.strictEqual(await cacheLeituras.lembrar('e', 60000, async () => 'ok'), 'ok');
    });
});

describe('/api/logs/bot: cursor, teto e compatibilidade', () => {
    test('mesmas linhas e mesmo `total` do legado na primeira pagina', async () => {
        const { velho, novo, dbVelho, dbNovo } = montarApps(montarDados());
        for (const url of ['/api/logs/bot?limit=50', '/api/logs/bot?limit=50&numero=A', '/api/logs/bot']) {
            const v = await medir(velho, dbVelho, url);
            const n = await medir(novo, dbNovo, url);
            assert.deepStrictEqual(n.body.rows, v.body.rows, url);
            assert.strictEqual(n.body.total, v.body.total, url);
        }
    });

    test('paginas seguidas pelo cursor cobrem tudo, em ordem, sem repetir', async () => {
        const { novo, dbNovo } = montarApps(montarDados({ logsBot: 120 }));
        const vistos = [];
        let cursor = null;
        let paginas = 0;
        do {
            const r = await medir(novo, dbNovo, `/api/logs/bot?limit=50${cursor ? `&cursor=${cursor}` : ''}`);
            assert.strictEqual(r.body.totalGeral, 120);
            vistos.push(...r.body.rows.map(x => x.id));
            cursor = r.body.proximoCursor;
            paginas++;
        } while (cursor && paginas < 10);
        assert.strictEqual(paginas, 3);
        assert.strictEqual(new Set(vistos).size, 120);
        const esperado = Object.keys(montarDados({ logsBot: 120 }).log_bot).sort().reverse();
        assert.deepStrictEqual(vistos, esperado);
    });

    test('limit acima de 200 vira 200 (legado lia a colecao inteira)', async () => {
        const { velho, novo, dbVelho, dbNovo } = montarApps(montarDados({ logsBot: 250 }));
        const v = await medir(velho, dbVelho, '/api/logs/bot?limit=5000');
        const n = await medir(novo, dbNovo, '/api/logs/bot?limit=5000');
        assert.strictEqual(v.body.rows.length, 250);
        assert.strictEqual(n.body.rows.length, 200);
        assert.ok(n.leituras < v.leituras);
        assert.ok(n.body.proximoCursor);
    });

    test('cursor que nao existe responde 400', async () => {
        const { novo } = montarApps(montarDados());
        await request(novo).get('/api/logs/bot?cursor=nao-existe').expect(400);
    });
});

describe('listas com teto de 200 + cursor', () => {
    for (const url of ['/api/cancelamentos', '/api/cancelamentos?status=confirmado', '/api/instalacoes', '/api/instalacoes-agendadas', '/api/instalacoes-agendadas?status=agendado', '/api/carne']) {
        test(`${url}: abaixo do teto, mesmo array do legado`, async () => {
            await compararMesmaResposta(url, { menosLeituras: false });
        });
    }

    test('acima do teto: array corta em 200; ?paginar=1 + cursor devolve o resto', async () => {
        const { velho, novo, dbVelho, dbNovo } = montarApps(montarDados({ cancelamentos: 230 }));
        const v = await medir(velho, dbVelho, '/api/cancelamentos');
        assert.strictEqual(v.body.length, 233);
        const n = await medir(novo, dbNovo, '/api/cancelamentos');
        assert.ok(Array.isArray(n.body));
        assert.deepStrictEqual(n.body, v.body.slice(0, 200));
        const p1 = (await medir(novo, dbNovo, '/api/cancelamentos?paginar=1')).body;
        assert.strictEqual(p1.itens.length, 200);
        const p2 = (await medir(novo, dbNovo, `/api/cancelamentos?cursor=${p1.proximoCursor}`)).body;
        assert.strictEqual(p2.proximoCursor, null);
        assert.deepStrictEqual([...p1.itens, ...p2.itens], v.body);
    });
});
