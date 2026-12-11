// test/popNomeCurto.test.js — issue #11: POP pelo nome curto (JME, OURO, MANO)
//
// O painel guarda/manda o POP pelo nome curto ("JME"); a copia do SGP guarda o
// completo ("JME-PE"). Prova a regra unica (services/popNome.js) e cada porta que
// a usa: popPermitido (string e objeto, filtro curto ou completo), popParaLista,
// o `?pop=` e o recorte (popIds) do atendimento, e a auditoria. Curto ambiguo
// (dois POPs com o mesmo prefixo) nao libera nenhum dos dois. Dados ficticios.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

// Nomes como a copia do SGP grava (com o estado), nao o curto do painel.
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' }, 3: { id: 3, pop: 'MANO-PE' } },
    cad_clientes: { c1: { nome: 'Cliente Um' }, c2: { nome: 'Cliente Dois' }, c3: { nome: 'Cliente Tres' } },
    cad_contratos: {
        k1: { cliente_id: 'c1', pop_id: '1' },
        k2: { cliente_id: 'c2', pop_id: '2' },
        k3: { cliente_id: 'c3', pop_id: '3' },
    },
});
instalarFirebaseFalso(db);

// Dois POPs com o mesmo curto ("JME"): o curto nao identifica nenhum.
const dbAmbiguo = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 4: { id: 4, pop: 'JME-PB' } },
    cad_clientes: { c1: { nome: 'Cliente Um' }, c4: { nome: 'Cliente Quatro' } },
    cad_contratos: { k1: { cliente_id: 'c1', pop_id: '1' }, k4: { cliente_id: 'c4', pop_id: '4' } },
});

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const popNome = require('../services/popNome');
const escopo = require('../middleware/permissao');
const CFG = require('../services/atendimento/config');

const POPS = [
    { id: '1', docId: '1', nome: 'JME-PE' },
    { id: '2', docId: '2', nome: 'OURO-PE' },
    { id: '3', docId: '3', nome: 'MANO-PE' },
];
const AMBIGUOS = [{ id: '1', docId: '1', nome: 'JME-PE' }, { id: '4', docId: '4', nome: 'JME-PB' }];
const reqDe = (pops, conhecidos = POPS) => ({ acesso: { pops }, popsConhecidos: conhecidos });

describe('regra unica (services/popNome)', () => {
    test('resolve nome completo, id e curto unico; sem caixa/acento', () => {
        for (const v of ['JME-PE', 'jme-pe', 'JME', 'jme', ' Jme ', '1']) assert.strictEqual(popNome.resolverPop(v, POPS)?.docId, '1', v);
        assert.strictEqual(popNome.resolverPop('OURO', POPS)?.docId, '2');
        assert.strictEqual(popNome.resolverPop('ERI', POPS), null, 'POP que nao existe');
        assert.strictEqual(popNome.resolverPop('J', POPS), null, 'prefixo solto nao e nome curto');
        assert.strictEqual(popNome.resolverPop('PE', POPS), null, 'o que vem depois do hifen nao conta');
        assert.strictEqual(popNome.resolverPop('JME', null), null, 'sem lista, curto nao resolve');
    });

    test('curto ambiguo nao resolve; o nome completo continua resolvendo', () => {
        assert.strictEqual(popNome.resolverPop('JME', AMBIGUOS), null);
        assert.strictEqual(popNome.resolverPop('JME-PB', AMBIGUOS)?.docId, '4');
        assert.strictEqual(popNome.curtoUnico(AMBIGUOS[0], AMBIGUOS), false);
        assert.strictEqual(popNome.chavesDoPop(AMBIGUOS[0], AMBIGUOS).has('jme'), false);
        assert.strictEqual(popNome.chavesDoPop(POPS[0], POPS).has('jme'), true);
    });

    test('objeto com campos que apontam para POPs diferentes = nenhum', () => {
        assert.strictEqual(popNome.resolverObjeto({ id: '1', docId: '1', nome: 'OURO-PE' }, POPS), null);
        assert.strictEqual(popNome.resolverObjeto({ id: '1', docId: '1', nome: 'JME-PE' }, POPS)?.docId, '1');
        assert.strictEqual(popNome.resolverObjeto({ nome: 'JME' }, POPS)?.docId, '1', 'POP da lista do painel pelo curto');
    });

    test('o id decide: id desconhecido nao resolve pelo nome', () => {
        assert.strictEqual(popNome.resolverObjeto({ id: '9', docId: '9', nome: 'JME-PE' }, POPS), null);
        assert.strictEqual(popNome.resolverObjeto({ id: '9', nome: 'JME' }, POPS), null);
        assert.strictEqual(popNome.resolverObjeto({ docId: '1', id: '9', nome: 'JME-PE' }, POPS), null, 'id e docId de POPs diferentes');
        assert.strictEqual(popNome.resolverObjeto({ id: 1, nome: 'JME-PE' }, POPS)?.docId, '1', 'id numerico');
        // Nome que nao resolve nao derruba o id conhecido.
        assert.strictEqual(popNome.resolverObjeto({ id: '1', docId: '1', nome: 'Nome antigo' }, POPS)?.docId, '1');
    });

    test('carregarPops: lista da copia, cache por banco', async () => {
        popNome.limparCache(db);
        const pops = await popNome.carregarPops(db);
        assert.deepStrictEqual(pops.map((p) => p.nome).sort(), ['JME-PE', 'MANO-PE', 'OURO-PE']);
        assert.strictEqual(await popNome.carregarPops(db), pops, 'cache');
        const outro = await popNome.carregarPops(dbAmbiguo);
        assert.deepStrictEqual(outro.map((p) => p.nome).sort(), ['JME-PB', 'JME-PE'], 'banco diferente, lista diferente');
    });
});

describe('popPermitido', () => {
    test('usuario salvo com o curto ["JME"] ve o POP "JME-PE" (objeto e string)', () => {
        const req = reqDe(['JME']);
        assert.strictEqual(escopo.popPermitido(req, { id: '1', docId: '1', nome: 'JME-PE' }), true);
        assert.strictEqual(escopo.popPermitido(req, 'JME-PE'), true);
        assert.strictEqual(escopo.popPermitido(req, '1'), true);
        assert.strictEqual(escopo.popPermitido(req, 'jme'), true);
    });

    test('...e um POP de outro curto continua fora', () => {
        const req = reqDe(['JME']);
        assert.strictEqual(escopo.popPermitido(req, { id: '3', docId: '3', nome: 'MANO-PE' }), false);
        assert.strictEqual(escopo.popPermitido(req, 'MANO-PE'), false);
        assert.strictEqual(escopo.popPermitido(req, 'MANO'), false);
        assert.strictEqual(escopo.popPermitido(req, '3'), false);
    });

    test('usuario salvo com o completo ["JME-PE"] aceita o curto que o painel manda', () => {
        const req = reqDe(['JME-PE']);
        assert.strictEqual(escopo.popPermitido(req, 'JME'), true);
        assert.strictEqual(escopo.popPermitido(req, { nome: 'JME' }), true, 'POP da lista do painel (POP_LISTA_PAINEL=JME)');
        assert.strictEqual(escopo.popPermitido(req, 'OURO'), false);
    });

    test('curto ambiguo nao libera nenhum dos dois', () => {
        const req = reqDe(['JME'], AMBIGUOS);
        assert.strictEqual(escopo.popPermitido(req, { id: '1', docId: '1', nome: 'JME-PE' }), false);
        assert.strictEqual(escopo.popPermitido(req, { id: '4', docId: '4', nome: 'JME-PB' }), false);
        assert.strictEqual(escopo.popPermitido(req, 'JME-PB'), false);
        // Quem tem o completo segue com o dele, e so com ele.
        const completo = reqDe(['JME-PE'], AMBIGUOS);
        assert.strictEqual(escopo.popPermitido(completo, { id: '1', docId: '1', nome: 'JME-PE' }), true);
        assert.strictEqual(escopo.popPermitido(completo, { id: '4', docId: '4', nome: 'JME-PB' }), false);
    });

    test('sem a lista conhecida, so o exato (nunca alarga)', () => {
        const req = reqDe(['JME'], null);
        assert.strictEqual(escopo.popPermitido(req, { id: '1', docId: '1', nome: 'JME-PE' }), false);
        assert.strictEqual(escopo.popPermitido(req, 'JME'), true);
        assert.strictEqual(escopo.popPermitido(reqDe(['JME-PE'], null), { id: '1', nome: 'JME-PE' }), true);
    });

    test('POP fora da lista conhecida (novo, ainda nao no cache) nao casa pelo curto', () => {
        assert.strictEqual(escopo.popPermitido(reqDe(['JME']), { id: '9', docId: '9', nome: 'JME-PB' }), false);
    });

    test('objeto com id desconhecido nao casa pelo nome, nem pelo nome exato', () => {
        assert.strictEqual(escopo.popPermitido(reqDe(['JME-PE']), { id: '9', docId: '9', nome: 'JME-PE' }), false);
        assert.strictEqual(escopo.popPermitido(reqDe(['JME']), { id: '9', docId: '9', nome: 'JME-PE' }), false);
        assert.strictEqual(escopo.popPermitido(reqDe(['9']), { id: '9', docId: '9', nome: 'JME-PE' }), true, 'quem tem o id guardado continua');
    });

    test('todos os POPs (null) continua passando', () => {
        assert.strictEqual(escopo.popPermitido(reqDe(null), { id: '3', nome: 'MANO-PE' }), true);
    });
});

describe('popParaLista e popsDoFiltro', () => {
    test('?pop= curto ou completo, para usuario salvo de qualquer jeito: devolve o docId resolvido', () => {
        assert.deepStrictEqual(escopo.popParaLista(reqDe(['JME-PE']), 'JME'), { pop: 'docid:1' });
        assert.deepStrictEqual(escopo.popParaLista(reqDe(['JME']), 'JME-PE'), { pop: 'docid:1' });
        assert.deepStrictEqual(escopo.popParaLista(reqDe(['JME']), '1'), { pop: 'docid:1' });
        assert.deepStrictEqual(escopo.popParaLista(reqDe(['JME'])), { pop: 'docid:1' }, 'sem ?pop=, o unico POP dele');
        assert.deepStrictEqual(escopo.popParaLista(reqDe(null), 'JME'), { pop: 'JME' }, 'todos os POPs: passa o texto');
        assert.deepStrictEqual(escopo.popParaLista(reqDe(['JME'], null), 'JME'), { pop: 'JME' }, 'sem lista: so o exato');
        assert.strictEqual(escopo.popParaLista(reqDe(['JME'], null), 'JME-PE').status, 403);
        assert.strictEqual(escopo.popParaLista(reqDe(['JME']), 'MANO').status, 403);
        assert.strictEqual(escopo.popParaLista(reqDe(['JME']), 'MANO-PE').status, 403);
    });

    test('docId marcado: a consulta acha por docId so (docId de um = id do SGP de outro)', () => {
        const cruzados = [{ docId: '1', id: 7, nome: 'JME-PE' }, { docId: '5', id: 1, nome: 'OURO-PE' }];
        const escolha = escopo.popParaLista(reqDe(['JME'], cruzados), 'JME');
        assert.deepStrictEqual(escolha, { pop: 'docid:1' });
        const lista = { pops: cruzados, completa: true };
        assert.strictEqual(popNome.resolverNaLista(escolha.pop, lista)?.nome, 'JME-PE');
        assert.strictEqual(popNome.resolverNaLista('1', lista), null, 'sem a marca, "1" e ambiguo');
        assert.strictEqual(popNome.resolverNaLista('docid:9', lista), null, 'docId que nao existe');
        assert.strictEqual(popNome.resolverNaLista('docid:1', { pops: cruzados, completa: false })?.nome, 'JME-PE', 'lista incompleta tambem');
        // Objeto do popPorId (id = docId) e da copia (id do SGP): o docId decide.
        assert.strictEqual(popNome.resolverObjeto({ id: '1', docId: '1', nome: 'JME-PE' }, cruzados)?.nome, 'JME-PE');
        assert.strictEqual(popNome.resolverObjeto({ id: 7, docId: '1' }, cruzados)?.nome, 'JME-PE');
        assert.strictEqual(popNome.resolverObjeto({ id: 7, docId: '5' }, cruzados), null, 'id de outro POP');
        assert.strictEqual(escopo.popPermitido(reqDe(['JME'], cruzados), { id: '1', docId: '1', nome: 'JME-PE' }), true);
        assert.strictEqual(escopo.popPermitido(reqDe(['JME'], cruzados), { id: '5', docId: '5', nome: 'OURO-PE' }), false);
    });

    test('sgp_pops vazio = sem lista: o exato (nome incluso) continua valendo', () => {
        const req = reqDe(['JME-PE'], []);
        assert.strictEqual(escopo.popPermitido(req, { id: '1', docId: '1', nome: 'JME-PE' }), true);
        assert.strictEqual(escopo.popPermitido(req, 'JME-PE'), true);
        assert.strictEqual(escopo.popPermitido(req, { id: '3', nome: 'MANO-PE' }), false);
        assert.deepStrictEqual(escopo.popParaLista(req, 'JME-PE'), { pop: 'JME-PE' });
        assert.deepStrictEqual(escopo.popParaLista(req), { pop: 'JME-PE' });
        assert.strictEqual(escopo.popParaLista(req, 'MANO-PE').status, 403);
        assert.strictEqual(escopo.popPermitido(reqDe(['JME'], []), { id: '1', nome: 'JME-PE' }), false, 'curto sem lista nao casa');
    });

    test('curto ambiguo: o outro POP do mesmo prefixo da 403', () => {
        assert.strictEqual(escopo.popParaLista(reqDe(['JME'], AMBIGUOS), 'JME-PB').status, 403);
        assert.strictEqual(escopo.popParaLista(reqDe(['JME'], AMBIGUOS), 'JME-PE').status, 403);
        assert.strictEqual(escopo.popParaLista(reqDe(['JME'], AMBIGUOS), 'JME').status, 403);
        assert.strictEqual(escopo.popParaLista(reqDe(['JME'], AMBIGUOS)).status, 403, 'sem ?pop= tambem');
    });

    test('cache velho nao alarga: POP novo com o mesmo curto fica fora e a consulta recebe o docId conferido', async () => {
        const dbv = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME-PE' } },
            sgp_contratos: {
                101: { id_contrato: 101, id_cliente: 1, pop_id: 1, status: 'ativo' },
                104: { id_contrato: 104, id_cliente: 4, pop_id: 4, status: 'ativo' },
            },
            sgp_clientes: { 1: { id: 1, nome: 'Cliente Um' }, 4: { id: 4, nome: 'Cliente Quatro' } },
        });
        const velha = await popNome.carregarPops(dbv);
        // POP novo gravado DEPOIS do cache (fora da sincronizacao, que limparia).
        await dbv.collection('sgp_pops').doc('4').set({ id: 4, pop: 'JME-PB' });
        const req = reqDe(['JME'], await popNome.carregarPops(dbv));
        assert.strictEqual(req.popsConhecidos, velha, 'ainda o cache velho');
        assert.strictEqual(escopo.popParaLista(req, 'JME-PB').status, 403);
        assert.strictEqual(escopo.popParaLista(req, '4').status, 403);
        const escolha = escopo.popParaLista(req, 'JME');
        assert.deepStrictEqual(escolha, { pop: 'docid:1' });
        // A gestao recebe o docId e le a MESMA lista: so o JME-PE.
        const gestao = require('../services/gestao/clientes');
        const r = await gestao.listarClientes(dbv, { pop: escolha.pop });
        assert.ok(!r.erro, JSON.stringify(r));
        assert.deepStrictEqual(r.clientes.map((c) => String(c.contrato_id ?? c.id_contrato ?? c.id)).filter((x) => ['101', '104'].includes(x)), ['101']);
        // Cache limpo (o que a sincronizacao faz ao gravar sgp_pops): agora e ambiguo.
        popNome.limparCache(dbv);
        const novo = reqDe(['JME'], await popNome.carregarPops(dbv));
        assert.strictEqual(escopo.popParaLista(novo, 'JME').status, 403);
        assert.strictEqual(escopo.popPermitido(novo, { id: '1', docId: '1', nome: 'JME-PE' }), false);
    });

    test('popsDoFiltro: o que o registro grava (nome completo, id), so do curto unico', () => {
        assert.deepStrictEqual(escopo.popsDoFiltro(reqDe(['JME'])).sort(), ['1', 'JME', 'JME-PE'], 'sem repetir id/docId');
        assert.deepStrictEqual(escopo.popsDoFiltro(reqDe(['JME'], AMBIGUOS)), ['JME']);
        assert.strictEqual(escopo.popsDoFiltro(reqDe(null)), null);
    });
});

describe('auditoria: where pop in em lotes de 30', () => {
    test('mais de 30 POPs: nada fica de fora nem repete', async () => {
        const dba = criarFirestoreFalso({
            auditoria: {
                a1: { pop: 'POP-01', quando: '2026-12-01T10:00:00.000Z' },
                a2: { pop: 'POP-35', quando: '2026-12-01T11:00:00.000Z' },
                a3: { pop: 'OUTRO', quando: '2026-12-01T12:00:00.000Z' },
            },
        });
        const auditoria = require('../services/auditoria');
        const pops = Array.from({ length: 40 }, (_, i) => `POP-${String(i + 1).padStart(2, '0')}`);
        const r = await auditoria.listar(dba, { pops: [...pops, 'POP-01'] });
        assert.deepStrictEqual(r.itens.map((x) => x.id), ['a2', 'a1'], 'o do 35o POP entra; outro POP nao');
        assert.strictEqual(r.proximo, null);
        const p1 = await auditoria.listar(dba, { pops, limite: 1 });
        assert.deepStrictEqual(p1.itens.map((x) => x.id), ['a2']);
        const p2 = await auditoria.listar(dba, { pops, limite: 1, cursor: p1.proximo });
        assert.deepStrictEqual(p2.itens.map((x) => x.id), ['a1'], 'pagina seguinte');
    });
});

describe('rotas (porta de verdade)', () => {
    let silencio, app, appAmb, admin, adminAmb, curtoJme, completoJme, curtoAmb;
    const chamar = (a, metodo, caminho, u, corpo = {}) => H.req(a, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
    let seq = 0;
    const abrir = (a, u, contrato) => chamar(a, 'post', '/api/atendimento/ocorrencias', u, { chave: `pop-curto-${++seq}-abc`, tipo: 'sem_conexao', descricao: 'Sem internet', contrato_id: contrato });
    const oc = {};

    before(async () => {
        silencio = capturarConsole();
        process.env.ATENDIMENTO_V2_ENABLED = 'true';
        app = H.montarApp(db, { reais: ['atendimento', 'auditoria'] });
        appAmb = H.montarApp(dbAmbiguo, { reais: ['atendimento'] });
        admin = await H.gravarUsuario(db, { login: 'admin-curto', papeis: ['administrador'] });
        curtoJme = await H.gravarUsuario(db, { login: 'atend-jme-curto', papeis: ['atendente'], pops: ['JME'], extras: ['auditoria.ver'] });
        completoJme = await H.gravarUsuario(db, { login: 'atend-jme-completo', papeis: ['atendente'], pops: ['JME-PE'] });
        adminAmb = await H.gravarUsuario(dbAmbiguo, { login: 'admin-amb', papeis: ['administrador'] });
        curtoAmb = await H.gravarUsuario(dbAmbiguo, { login: 'atend-amb', papeis: ['atendente'], pops: ['JME'] });
        for (const [k, contrato] of [['jme', 'k1'], ['ouro', 'k2'], ['mano', 'k3']]) {
            const r = await abrir(app, admin, contrato);
            assert.strictEqual(r.status, 201, JSON.stringify(r.body));
            oc[k] = r.body.ocorrencia;
        }
        for (const [k, contrato] of [['ambPe', 'k1'], ['ambPb', 'k4']]) {
            const r = await abrir(appAmb, adminAmb, contrato);
            assert.strictEqual(r.status, 201, JSON.stringify(r.body));
            oc[k] = r.body.ocorrencia;
        }
    });
    after(() => { silencio.restaurar(); delete process.env.ATENDIMENTO_V2_ENABLED; delete process.env.OS_ENABLED; });
    beforeEach(() => { process.env.ATENDIMENTO_V2_ENABLED = 'true'; process.env.OS_ENABLED = 'true'; CFG._limparCache(); });

    test('Cenario: fila filtrada pelo seletor do topo (pop=JME, POP gravado "JME-PE")', async () => {
        assert.strictEqual(oc.jme.pop, 'JME-PE', 'fixture com o nome completo do SGP');
        for (const q of ['JME', 'jme', 'JME-PE', '1']) {
            const r = await chamar(app, 'get', `/api/atendimento/ocorrencias?pop=${q}`, admin);
            assert.strictEqual(r.status, 200, `${q}: ${JSON.stringify(r.body)}`);
            assert.ok(r.body.itens.length >= 1, q);
            assert.ok(r.body.itens.every((x) => x.pop_id === '1'), `${q}: so as do JME-PE`);
        }
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=ERI', admin)).body.codigo, 'pop_desconhecido');
        // A mesma regra na lista de OS.
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/os?pop=JME', admin)).status, 200);
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/os?pop=JME', curtoJme)).status, 200);
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/os?pop=MANO', curtoJme)).status, 403);
        assert.strictEqual((await chamar(appAmb, 'get', '/api/atendimento/os?pop=JME', adminAmb)).body.codigo, 'pop_desconhecido');
    });

    test('Cenario: usuario restrito salvo com ["JME"] ve o JME-PE e o MANO continua 404', async () => {
        const l = await chamar(app, 'get', '/api/atendimento/ocorrencias', curtoJme);
        assert.strictEqual(l.status, 200, JSON.stringify(l.body));
        assert.ok(l.body.itens.some((x) => x.id === oc.jme.id), 'popIds com o docId do JME-PE');
        assert.ok(l.body.itens.every((x) => x.pop_id === '1'), 'so o POP dele');
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=JME', curtoJme)).status, 200);
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=JME-PE', curtoJme)).status, 200);
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=MANO', curtoJme)).status, 403);
        assert.strictEqual((await chamar(app, 'get', `/api/atendimento/ocorrencias/${oc.jme.id}`, curtoJme)).status, 200);
        assert.strictEqual((await chamar(app, 'get', `/api/atendimento/ocorrencias/${oc.mano.id}`, curtoJme)).status, 404);
        assert.strictEqual((await chamar(app, 'get', `/api/atendimento/ocorrencias/${oc.ouro.id}`, curtoJme)).status, 404);
        assert.strictEqual((await abrir(app, curtoJme, 'k1')).status, 201, 'abre no POP dele');
        assert.strictEqual((await abrir(app, curtoJme, 'k3')).status, 404, 'nao abre no MANO');
    });

    test('usuario salvo com o completo ["JME-PE"] usa o seletor curto do painel', async () => {
        const r = await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=JME', completoJme);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(r.body.itens.every((x) => x.pop_id === '1'));
        assert.strictEqual((await chamar(app, 'get', '/api/atendimento/ocorrencias?pop=OURO', completoJme)).status, 403);
    });

    test('auditoria: usuario com ["JME"] le os registros gravados com "JME-PE"', async () => {
        // Escrita com POP derivado na porta: a auditoria grava pop = 'JME-PE'.
        const c = await chamar(app, 'post', `/api/atendimento/ocorrencias/${oc.jme.id}/comentarios`, curtoJme, { chave: 'pop-curto-coment-1', texto: 'Cliente avisado' });
        assert.strictEqual(c.status, 201, JSON.stringify(c.body));
        await new Promise((ok) => setTimeout(ok, 30));
        const r = await chamar(app, 'get', '/api/auditoria', curtoJme);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(r.body.itens.some((x) => x.pop === 'JME-PE'), 'o abrir dele no JME-PE');
        assert.ok(r.body.itens.every((x) => ['JME', 'JME-PE', '1'].includes(x.pop)), 'nada de outro POP');
    });

    test('Cenario: nome curto ambiguo nao libera nenhum dos dois', async () => {
        assert.strictEqual((await chamar(appAmb, 'get', '/api/atendimento/ocorrencias?pop=JME', adminAmb)).body.codigo, 'pop_desconhecido');
        assert.strictEqual((await chamar(appAmb, 'get', '/api/atendimento/ocorrencias?pop=JME-PB', adminAmb)).status, 200, 'completo resolve');
        const l = await chamar(appAmb, 'get', '/api/atendimento/ocorrencias', curtoAmb);
        assert.strictEqual(l.status, 200);
        assert.deepStrictEqual(l.body.itens, [], 'popIds vazio');
        assert.strictEqual((await chamar(appAmb, 'get', `/api/atendimento/ocorrencias/${oc.ambPe.id}`, curtoAmb)).status, 404);
        assert.strictEqual((await chamar(appAmb, 'get', `/api/atendimento/ocorrencias/${oc.ambPb.id}`, curtoAmb)).status, 404);
        assert.strictEqual((await abrir(appAmb, curtoAmb, 'k1')).status, 404);
    });
});
