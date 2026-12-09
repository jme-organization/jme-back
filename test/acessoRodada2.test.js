// test/acessoRodada2.test.js — segunda rodada da revisao de seguranca do PR #66
// (decisoes em .specs/planos/acesso-e-auditoria.md, "Revisao de seguranca — rodada 2").
// Itens 9 (chave por pessoa) em test/fttxJobs.test.js; 10, 12-14 em
// test/acessoRevisao.test.js.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    sgp_contratos: {
        100: { pop_id: 1, contratoCentralLogin: 'cli.jme' },
        200: { pop_id: 2, contratoCentralLogin: 'cli.ouro' },
        301: { pop_id: 1, contratoCentralLogin: 'cli.duplo' },
        302: { pop_id: 2, contratoCentralLogin: 'cli.duplo' },
    },
    clientes: {
        c1: { nome: 'Lista', dia_vencimento: 10, sgp_contrato: 'K1' },
        c2: { nome: 'Sem ligacao', dia_vencimento: 10 },
    },
    promessas: {
        'p-ts': { data_promessa: { _seconds: Math.floor((Date.now() - 4 * 86400000) / 1000) } },
        'p-lixo': { data_promessa: 'semana que vem' },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const H = require('./helpers/acessoApp');
const popRede = require('../services/popRede');
const pedidos = require('../services/pedidosPermissao');
const avisoDono = require('../services/avisoDono');
const auditoria = require('../services/auditoria');
const escopo = require('../middleware/permissao');
const { resolverAcesso } = require('../config/papeis');
const { dataDaPromessa, diasDoCiclo, DIAS_MAX } = require('../config/permissoesRotas');

let silencio, app;
const enviados = [];
const DONO = { id: 'dono-r2', nome: 'Dono', acesso: resolverAcesso({ papeis: ['dono'] }) };
before(() => {
    silencio = capturarConsole();
    avisoDono.configurar({
        getClient: () => ({ sendMessage: async (para, texto) => { enviados.push({ para, texto }); } }),
        administradores: ['5599999990000@c.us'],
    });
    app = H.montarApp(db, { reais: ['permissoes', 'auditoria'] });
});
after(() => { silencio.restaurar(); avisoDono.configurar({}); });
beforeEach(() => { escopo._limparCachePopPainel(); popRede._limparCaches(); delete process.env.POP_LISTA_PAINEL; });

const chamar = (metodo, caminho, token, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${token}`).send(corpo);
const tique = () => new Promise((ok) => setTimeout(ok, 20));

describe('1 e 2. POP da lista do painel por nome OU id; atendimento/agenda/bot sao do JME', () => {
    test('usuario com o POP guardado pelo id do SGP ("1") entra na lista do painel', async () => {
        const porId = H.tokenPessoa(await H.gravarUsuario(db, { login: 'jme-id', papeis: ['atendente'], pops: ['1'] }));
        const porNome = H.tokenPessoa(await H.gravarUsuario(db, { login: 'jme-nome', papeis: ['atendente'], pops: ['jme'] }));
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'ouro-l', papeis: ['atendente'], pops: ['OURO', '2'] }));
        assert.strictEqual((await chamar('get', '/api/clientes/buscar', porId)).status, 200);
        assert.strictEqual((await chamar('get', '/api/clientes/buscar', porNome)).status, 200);
        assert.strictEqual((await chamar('get', '/api/clientes/buscar', ouro)).status, 403);
    });

    test('rotas do painel fora da lista de clientes tambem sao POP JME', async () => {
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, {
            login: 'ouro-tudo', papeis: ['atendente'], extras: ['logs.ver', 'baixa.retroativa_lote', 'bot.configurar'], pops: ['OURO'],
        }));
        const rotas = [['get', '/api/conversas'], ['get', '/api/chamados'], ['get', '/api/agendamentos'], ['get', '/api/instalacoes'],
            ['get', '/api/instalacoes-agendadas'], ['get', '/api/cancelamentos'], ['post', '/api/cancelamentos/1/confirmar'],
            ['get', '/api/estados'], ['get', '/api/sgp/divergencias'], ['get', '/api/dashboard/alertas'], ['post', '/api/sgp/confirmar'],
            ['post', '/api/admin/baixa-retroativa'], ['get', '/api/atendimentos'], ['get', '/api/metricas'], ['get', '/api/logs/bot']];
        for (const [m, c] of rotas) {
            const r = await chamar(m, c, ouro);
            assert.strictEqual(r.status, 403, c);
            assert.strictEqual(r.body.codigo, 'pop_negado', c);
        }
        assert.strictEqual((await chamar('get', '/api/gestao/clientes?pop=OURO', ouro)).status, 200, 'gestao segue pelo POP do SGP');
    });
});

describe('3 a 8. popRede: sem truncar, PON exata, mapa opcional, serial obrigatorio, ambiguo some, cache por rodada', () => {
    test('3. login com mais contratos que o teto: ambiguo (null), nunca o primeiro pedaco', async () => {
        const local = criarFirestoreFalso({
            sgp_pops: { 1: { pop: 'JME' } },
            sgp_contratos: Object.fromEntries([1, 2, 3, 4].map((i) => [`k${i}`, { pop_id: 1, contratoCentralLogin: 'muitos' }])),
        });
        assert.strictEqual(await popRede.popIdsDosLogins(local, ['muitos']), popRede.AMBIGUO);
        assert.strictEqual(await popRede.popDoLogin(local, 'muitos'), null);
        assert.strictEqual((await popRede.popDoLogin(db, 'cli.ouro')).nome, 'OURO');
    });

    test('4. PON: slot == e pon in, com limite+1; PON cheia demais = null', async () => {
        const onus = {};
        for (let i = 0; i < 501; i++) onus[`o${i}`] = { slot: 4, pon: 4, login: 'cli.ouro', phy_addr: `S${i}` };
        onus.outra = { slot: 4, pon: 5, login: 'cli.jme', phy_addr: 'X' };
        const local = criarFirestoreFalso({ sgp_pops: { 2: { pop: 'OURO' } }, sgp_contratos: { 200: { pop_id: 2, contratoCentralLogin: 'cli.ouro' } }, sgp_onus: onus });
        assert.strictEqual(await popRede.popDaPon(local, 4, 4), null, '501 ONUs: nao cabe, ambiguo');
        const q = local.consultas.find((c) => c.colecao === 'sgp_onus');
        assert.deepStrictEqual(q.filtros.map(([c, op]) => `${c} ${op}`), ['slot ==', 'pon in']);
        assert.strictEqual(q.limite, 501);
        delete onus.o0;
        const local2 = criarFirestoreFalso({ sgp_pops: { 2: { pop: 'OURO' } }, sgp_contratos: { 200: { pop_id: 2, contratoCentralLogin: 'cli.ouro' } }, sgp_onus: onus });
        assert.strictEqual((await popRede.popDaPon(local2, '4', '4')).nome, 'OURO', '500 cabem; slot em texto acha o numero');
    });

    test('5. PON sem ONU com login: mapa config/pon_pop se existir; sem ele, null (so quem tem todos os POPs)', async () => {
        const base = { sgp_pops: { 2: { pop: 'OURO' } }, sgp_onus: { b: { slot: 6, pon: 1, login: null, phy_addr: 'B' } } };
        assert.strictEqual(await popRede.popDaPon(criarFirestoreFalso(base), 6, 1), null);
        popRede._limparCaches();
        const comMapa = criarFirestoreFalso({ ...base, config: { pon_pop: { mapa: { '6/1': 2 } } } });
        assert.strictEqual((await popRede.popDaPon(comMapa, 6, 1)).nome, 'OURO');
    });

    test('6. ONU sem serial na copia = null', async () => {
        const local = criarFirestoreFalso({
            sgp_pops: { 2: { pop: 'OURO' } }, sgp_contratos: { 200: { pop_id: 2, contratoCentralLogin: 'cli.ouro' } },
            sgp_onus: { 9: { login: 'cli.ouro', slot: 1, pon: 1 }, 10: { login: 'cli.ouro', phy_addr: 'ABC', slot: 1, pon: 1 } },
        });
        assert.strictEqual(await popRede.popDaOnu(local, 9, 'QUALQUER'), null);
        assert.strictEqual(await popRede.popDaOnu(local, 10, undefined), null, 'sem serial da tela tambem');
        assert.strictEqual((await popRede.popDaOnu(local, 10, 'abc')).nome, 'OURO');
    });

    test('7. lista: login em dois POPs some (igual a escrita), sem cair na PON', async () => {
        const r = popRede.criarResolvedor(db);
        assert.strictEqual(await r.onuDaLista({ login: 'cli.duplo', slot: 9, pon: 9 }), null);
        assert.strictEqual((await r.onuDaLista({ login: 'cli.ouro' })).nome, 'OURO');
    });

    test('8. resolvedor compartilhado: o mesmo ate a proxima rodada do espelho', async () => {
        const local = criarFirestoreFalso({ sgp_espelho: { ultima_rodada: { concluida_em: '2026-12-01T03:30:00Z' } } });
        const a = await popRede.resolvedorCompartilhado(local);
        assert.strictEqual(await popRede.resolvedorCompartilhado(local), a, 'mesma rodada, mesma memoria');
        await local.collection('sgp_espelho').doc('ultima_rodada').set({ concluida_em: '2026-12-02T03:30:00Z' });
        assert.strictEqual(await popRede.resolvedorCompartilhado(local), a, 'conferido no maximo 1x por minuto');
        popRede._limparCaches();
        const b = await popRede.resolvedorCompartilhado(local);
        assert.notStrictEqual(b, a);
    });
});

describe('11. promessa: data ilegivel fecha; Timestamp e DD-MM-AAAA entendidos', () => {
    test('dataDaPromessa', () => {
        const ms = Date.parse('2026-12-01T15:00:00Z');
        assert.strictEqual(dataDaPromessa({ toDate: () => new Date(ms) }), '2026-12-01');
        assert.strictEqual(dataDaPromessa({ _seconds: ms / 1000 }), '2026-12-01');
        assert.strictEqual(dataDaPromessa('01-12-2026'), '2026-12-01');
        assert.strictEqual(dataDaPromessa('1/12/2026'), '2026-12-01');
        assert.strictEqual(dataDaPromessa('2026-12-01T10:00:00Z'), '2026-12-01');
        for (const ruim of ['31/02/2026', 'semana que vem', '', null, {}, '2026-13-01']) assert.strictEqual(dataDaPromessa(ruim), null, String(ruim));
    });

    test('promessa com data ilegivel ou sem data = teto (precisa de permissao); Timestamp conta os dias', async () => {
        const campo = H.tokenPessoa(await H.gravarUsuario(db, { login: 'campo-r2', papeis: ['tecnico_campo'] }));
        const lixo = await chamar('post', '/api/promessas/p-lixo/pago', campo);
        assert.strictEqual(lixo.status, 403);
        assert.strictEqual(lixo.body.limite.pedido, DIAS_MAX);
        const ts = await chamar('post', '/api/promessas/p-ts/pago', campo);
        assert.strictEqual(ts.body.limite.pedido, 4);
        assert.strictEqual((await chamar('post', '/api/promessas/nao-existe/pago', campo)).status, 200, 'sem promessa: o handler responde 404');
        assert.strictEqual(diasDoCiclo('03-2027', 10, Date.parse('2026-12-20T12:00:00Z')), DIAS_MAX);
    });
});

describe('15. pedidos: sem duplicar pendente, no maximo 5 por hora', () => {
    test('pedido igual pendente volta o mesmo, sem novo WhatsApp; o 6o novo na hora = 429', async () => {
        const t = H.tokenPessoa(await H.gravarUsuario(db, { login: 'pede-muito', papeis: ['tecnico_campo'] }));
        enviados.length = 0;
        const corpo = { permissao: 'estorno', alvo: 'cliente_id:1', motivo: 'acerto do mes' };
        const a = await chamar('post', '/api/permissoes/pedidos', t, corpo);
        assert.strictEqual(a.status, 201);
        await tique();
        const b = await chamar('post', '/api/permissoes/pedidos', t, corpo);
        assert.strictEqual(b.status, 200);
        assert.strictEqual(b.body.existente, true);
        assert.strictEqual(b.body.pedido.id, a.body.pedido.id);
        await tique();
        assert.strictEqual(enviados.length, 1, 'um aviso so');
        for (let i = 2; i <= 5; i++) {
            assert.strictEqual((await chamar('post', '/api/permissoes/pedidos', t, { ...corpo, alvo: `cliente_id:${i}` })).status, 201);
        }
        const sexto = await chamar('post', '/api/permissoes/pedidos', t, { ...corpo, alvo: 'cliente_id:6' });
        assert.strictEqual(sexto.status, 429);
        assert.strictEqual(sexto.body.codigo, 'muitos_pedidos');
    });
});

describe('16. revogar pedido aprovado', () => {
    test('so quem aprova revoga; aprovado/em_uso viram revogado e param de valer; pendente = 409', async () => {
        const p = await pedidos.criar(db, { usuario: { id: 'rv' }, permissao: 'estorno', alvo: 'cliente_id:9', motivo: 'vai ser revogado' });
        const tec = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-rv', papeis: ['tecnico_interno'] }));
        assert.strictEqual((await chamar('post', `/api/permissoes/pedidos/${p.id}/revogar`, H.tokenLegado())).status, 409, 'pendente');
        await pedidos.decidir(db, p.id, { aprovar: true, validade: new Date(Date.now() + 86400000).toISOString(), ator: DONO });
        assert.strictEqual((await chamar('post', `/api/permissoes/pedidos/${p.id}/revogar`, tec)).status, 403);
        const r = await chamar('post', `/api/permissoes/pedidos/${p.id}/revogar`, H.tokenLegado());
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.pedido.status, 'revogado');
        assert.strictEqual(await pedidos.reservar(db, { usuario_id: 'rv', permissao: 'estorno', alvo: 'cliente_id:9', exigeAlvo: true }), null);

        const q = await pedidos.criar(db, { usuario: { id: 'rv2' }, permissao: 'estorno', alvo: 'cliente_id:9', motivo: 'revogado em uso' });
        await pedidos.decidir(db, q.id, { aprovar: true, ator: DONO });
        const reserva = await pedidos.reservar(db, { usuario_id: 'rv2', permissao: 'estorno', alvo: 'cliente_id:9', exigeAlvo: true });
        await pedidos.revogar(db, q.id, { ator: DONO });
        await pedidos.confirmar(db, reserva);
        assert.strictEqual(db._doc('pedidos_permissao', q.id).status, 'revogado', 'a acao em curso termina, o pedido nao vira "usado" por cima');
    });
});

describe('17. sem financeiro.ver: nenhum valor na ficha', () => {
    test('contrato cru, outros contratos e "R$" no nome do plano', () => {
        const ficha = {
            contrato: { id: '200', status: 'Ativo', plano: 'Fibra 200MB R$ 99,90', valor: 99.9, valor_desconto: 10, dia_vencimento: 10 },
            outros_contratos: [{ id: '201', valorPlano: 50, mensalidade: 50, plano: 'Cabo R$50' }, '202'],
            cliente: { nome: 'Ana', saldo: 12 },
            financeiro: { disponivel: true, resumo_abertos: { vencidos: 1, total: 99.9 } },
        };
        const limpa = escopo.semDinheiro(ficha);
        const json = JSON.stringify(limpa);
        assert.doesNotMatch(json, /99[.,]9|"valor|mensalidade|saldo|R\$\s*\d/);
        assert.strictEqual(limpa.contrato.plano, 'Fibra 200MB R$ •••');
        assert.strictEqual(limpa.contrato.dia_vencimento, 10, 'vencimento nao e dinheiro');
        assert.deepStrictEqual(limpa.financeiro, { disponivel: true, oculto: true, situacao: 'em_atraso' });
        assert.strictEqual(limpa.outros_contratos[1], '202');
    });
});

describe('18. auditoria do cliente pelos dois ids (lista do painel e contrato do SGP)', () => {
    test('escrita grava cliente_id e contrato_id (sgp_contrato do cliente); sem ligacao, contrato_id null', async () => {
        const antes = db._docs('auditoria').length;
        const r = await H.req(app, 'put', '/api/bases/1/clientes/c1').set('Authorization', `Bearer ${H.tokenLegado()}`).send({ nome: 'x' });
        assert.strictEqual(r.status, 200);
        await H.req(app, 'put', '/api/bases/1/clientes/c2').set('Authorization', `Bearer ${H.tokenLegado()}`).send({ nome: 'y' });
        await tique();
        const novos = db._docs('auditoria').slice(antes).map(([, d]) => d);
        assert.deepStrictEqual(novos.find((d) => d.alvo?.cliente_id === 'c1').alvo, { cliente_id: 'c1', contrato_id: 'K1' });
        assert.deepStrictEqual(novos.find((d) => d.alvo?.cliente_id === 'c2').alvo, { cliente_id: 'c2', contrato_id: null });
        const doContrato = await chamar('get', '/api/auditoria/cliente/K1', H.tokenLegado());
        assert.ok(doContrato.body.itens.some((i) => i.alvo?.cliente_id === 'c1'), 'a ficha (id do SGP) acha a escrita da lista');
    });

    test('GET /api/auditoria/cliente/:id junta os dois campos, por data, paginando sem repetir nem pular', async () => {
        const base = Date.parse('2026-11-01T00:00:00Z');
        const regs = [
            { alvo: { cliente_id: 'cx', contrato_id: null } },
            { alvo: { contrato_id: 'KX' } },
            { alvo: { cliente_id: 'cx', contrato_id: 'KX' } },   // os dois: aparece uma vez
            { alvo: { contrato_id: 'KX' } },
            { alvo: { cliente_id: 'outro' } },
            { alvo: { contrato_id: 'KX' } },
        ];
        const ids = [];
        for (const [i, r] of regs.entries()) {
            ids.push(await auditoria.registrar(db, { ...r, acao: `t${i}`, quando: new Date(base + i * 60000).toISOString() }));
        }
        const esperados = [ids[5], ids[3], ids[2], ids[1]];
        const vistos = [];
        let cursor = null;
        for (let pagina = 0; pagina < 5; pagina++) {
            const url = `/api/auditoria/cliente/KX?limite=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
            const r = await chamar('get', url, H.tokenLegado());
            assert.strictEqual(r.status, 200);
            vistos.push(...r.body.itens.map((i) => i.id));
            cursor = r.body.proximo;
            if (!cursor) break;
        }
        assert.deepStrictEqual(vistos, esperados);
        const porLista = await chamar('get', '/api/auditoria/cliente/cx', H.tokenLegado());
        assert.deepStrictEqual(porLista.body.itens.map((i) => i.id), [ids[2], ids[0]]);
    });
});
