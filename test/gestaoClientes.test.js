// test/gestaoClientes.test.js — issue #30
// Camada de dados da gestao: Firestore, SGP e OLT todos de mentira (nada de rede).
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');
const gestao = require('../services/gestao/clientes');
const setupRotasGestao = require('../routes/gestao');
const espelho = require('../services/sgpEspelho');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const SERIAL = '485754431234ABCD';
const NOMES_POP = { 1: 'JME', 2: 'OURO', 3: 'ERI', 4: 'MANO' };

// 120 contratos espalhados nos 4 POPs + casos de busca com id conhecido.
function montarBase() {
    const sgp_pops = {};
    for (const [id, pop] of Object.entries(NOMES_POP)) sgp_pops[id] = { id: Number(id), pop };
    const sgp_contratos = {};
    const sgp_clientes = {};
    for (let i = 1; i <= 120; i++) {
        const idContrato = String(1000 + i);
        sgp_contratos[idContrato] = {
            id_contrato: 1000 + i, id_cliente: i, pop_id: (i % 4) + 1,
            status: i % 10 === 0 ? 'cancelado' : 'ativo',
            cobrado_pelo_painel: i <= 5,
        };
        sgp_clientes[String(i)] = {
            id: i, nome: `Cliente Numero ${i}`, cpfcnpj: String(90000000000 + i),
            contratos: [{ id: 1000 + i, contratoCentralLogin: `login${i}`, servicos: [{ login: `login${i}`, plano: { nome: 'Basico' } }] }],
        };
    }
    // Maria: POP JME (1), nao cobrada, fibra com ONU. Joao: cabo.
    sgp_contratos['2001'] = { id_contrato: 2001, id_cliente: 501, pop_id: 1, status: 'ativo', cobrado_pelo_painel: false };
    sgp_clientes['501'] = {
        id: 501, nome: 'Maria da Conceição', cpfcnpj: '11122233344', email: 'maria@x.com',
        endereco: { logradouro: 'Avenida São João', numero: '10', bairro: 'Centro' },
        contratos: [{ id: 2001, vencimento: 10, contratoCentralLogin: 'MariaC', servicos: [{ login: 'MariaC', plano: { nome: 'Fibra Ultra' } }] }],
    };
    sgp_contratos['2002'] = { id_contrato: 2002, id_cliente: 502, pop_id: 2, status: 'ativo', cobrado_pelo_painel: true };
    sgp_clientes['502'] = {
        id: 502, nome: 'Joao Cabo', cpfcnpj: '55566677788',
        contratos: [{ id: 2002, contratoCentralLogin: 'joaocabo', servicos: [{ login: 'joaocabo', plano: { nome: 'Basico 50' } }] }],
    };
    // Cliente com dois contratos (um de cada POP) pra provar que boleto de outro contrato nao entra.
    sgp_contratos['2003'] = { id_contrato: 2003, id_cliente: 503, pop_id: 3, status: 'ativo', cobrado_pelo_painel: false };
    sgp_clientes['503'] = { id: 503, nome: 'Dois Contratos', cpfcnpj: '99988877766', contratos: [{ id: 2003, contratoCentralLogin: 'doisc' }] };
    return {
        sgp_pops, sgp_contratos, sgp_clientes,
        sgp_onus: { 77: { id: 77, login: 'MariaC', phy_addr: SERIAL, onu_login: undefined, olt_name: 'OLT-A', slot: 2, pon: 5 } },
        sgp_espelho: { sessoes_ativas: { logins: ['mariac', 'outro'], atualizado_em: '2026-12-05T06:30:00.000Z' } },
        sgp_planos: {},
    };
}

const sgpFalso = (titulos = [], extra = {}) => ({
    sgpAtivo: () => true,
    listarTitulos: async () => titulos,
    resumoAbertos: () => ({ quantidade: 1 }),
    ...extra,
});
const oltFalsa = ({ ligada = true, config = true, leitura, erro } = {}) => ({
    habilitada: () => ligada,
    configCompleta: () => config,
    TTL: { sinal: 1 },
    lembrar: (_k, _t, f) => f(),
    obterLeituras: () => ({
        sinalDaOnuPorSerial: async (sn) => {
            if (erro) throw erro;
            return leitura || { onu: { estado: 'online', serial: sn }, sinal: { rxDbm: -20.5 }, diagnostico: { causa: 'ok' } };
        },
    }),
});
const semLimite = (db) => db.consultas.filter((c) => !c.limite);

describe('listarClientes', () => {
    test('pagina por cursor, sem repetir nem pular, e nenhuma consulta sem limit', async () => {
        const db = criarFirestoreFalso(montarBase());
        const vistos = [];
        let cursor;
        let paginas = 0;
        do {
            const r = await gestao.listarClientes(db, { limite: 40, cursor });
            assert.ok(r.clientes.length <= 40);
            vistos.push(...r.clientes.map((c) => c.id));
            cursor = r.proximoCursor;
            paginas++;
        } while (cursor && paginas < 10);
        assert.strictEqual(new Set(vistos).size, vistos.length);
        assert.strictEqual(vistos.length, 123);
        assert.strictEqual(paginas, 4);
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('uma pagina le so `limite` contratos, nao a colecao toda', async () => {
        const db = criarFirestoreFalso(montarBase());
        const r = await gestao.listarClientes(db, { limite: 10 });
        assert.strictEqual(r.clientes.length, 10);
        assert.ok(r.proximoCursor);
        const contratos = db.consultas.filter((c) => c.colecao === 'sgp_contratos');
        assert.strictEqual(contratos.length, 1);
        assert.strictEqual(contratos[0].limite, 10);
    });

    test('limite absurdo e travado em 100; limite lixo vira o padrao', async () => {
        const db = criarFirestoreFalso(montarBase());
        assert.strictEqual((await gestao.listarClientes(db, { limite: 100000 })).limite, 100);
        assert.strictEqual((await gestao.listarClientes(db, { limite: 'abc' })).limite, 50);
        assert.strictEqual((await gestao.listarClientes(db, { limite: -3 })).limite, 50);
    });

    test('cada linha traz nome, cpf, pop, plano, status, login e cobrado_pelo_painel', async () => {
        const db = criarFirestoreFalso(montarBase());
        const r = await gestao.listarClientes(db, { busca: 'conceicao' });
        assert.strictEqual(r.clientes.length, 1);
        assert.deepStrictEqual(r.clientes[0], {
            id: '2001', id_cliente: '501', nome: 'Maria da Conceição', cpf: '11122233344',
            pop: 'JME', plano: 'Fibra Ultra', status: 'ativo', login: 'MariaC', cobrado_pelo_painel: false,
            endereco: { logradouro: 'Avenida São João', numero: '10', bairro: 'Centro' },
            vencimento: 10, onu: { olt: 'OLT-A', slot: 2, pon: 5 },
        });
    });

    test('filtra por POP (nome sem diferenciar caixa, ou id)', async () => {
        const db = criarFirestoreFalso(montarBase());
        const porNome = await gestao.listarClientes(db, { pop: 'jme', limite: 100 });
        assert.ok(porNome.clientes.length > 0);
        assert.ok(porNome.clientes.every((c) => c.pop === 'JME'));
        const porId = await gestao.listarClientes(db, { pop: '2', limite: 100 });
        assert.ok(porId.clientes.every((c) => c.pop === 'OURO'));
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('POP que nao existe e erro, nao lista vazia', async () => {
        const db = criarFirestoreFalso(montarBase());
        assert.deepStrictEqual(await gestao.listarClientes(db, { pop: 'XYZ' }), { erro: 'pop_desconhecido' });
    });

    test('cursor com cara de caminho e recusado antes de tocar o banco', async () => {
        const db = criarFirestoreFalso(montarBase());
        assert.deepStrictEqual(await gestao.listarClientes(db, { cursor: 'a/b' }), { erro: 'cursor_invalido' });
        assert.strictEqual(db.consultas.length, 0);
    });

    test('busca por nome (sem acento), cpf e login, em lotes com limit', async () => {
        const db = criarFirestoreFalso(montarBase());
        assert.strictEqual((await gestao.listarClientes(db, { busca: 'MARIA DA CONCEICAO' })).clientes[0].id, '2001');
        assert.strictEqual((await gestao.listarClientes(db, { busca: '111.222.333' })).clientes[0].id, '2001');
        assert.strictEqual((await gestao.listarClientes(db, { busca: 'marIAc' })).clientes[0].id, '2001');
        assert.strictEqual((await gestao.listarClientes(db, { busca: 'zzznaoexiste' })).clientes.length, 0);
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('busca + POP: so entra quem bate nos dois', async () => {
        const db = criarFirestoreFalso(montarBase());
        assert.strictEqual((await gestao.listarClientes(db, { busca: 'maria', pop: 'OURO' })).clientes.length, 0);
        assert.strictEqual((await gestao.listarClientes(db, { busca: 'maria', pop: 'JME' })).clientes.length, 1);
    });

    test('busca para no limite e devolve cursor pra continuar de onde parou', async () => {
        const db = criarFirestoreFalso(montarBase());
        const a = await gestao.listarClientes(db, { busca: 'cliente numero', limite: 5 });
        assert.strictEqual(a.clientes.length, 5);
        assert.ok(a.proximoCursor);
        const b = await gestao.listarClientes(db, { busca: 'cliente numero', limite: 5, cursor: a.proximoCursor });
        assert.ok(b.clientes.every((c) => !a.clientes.some((x) => x.id === c.id)));
    });

    test('a busca tem teto de lotes: nunca varre sem fim', async () => {
        const base = montarBase();
        for (let i = 3000; i < 3000 + 1500; i++) base.sgp_contratos[String(i)] = { id_contrato: i, id_cliente: 1, pop_id: 1, status: 'ativo' };
        const db = criarFirestoreFalso(base);
        const r = await gestao.listarClientes(db, { busca: 'naoexistenada' });
        assert.ok(db.consultas.filter((c) => c.colecao === 'sgp_contratos').length <= gestao.MAX_LOTES_BUSCA);
        assert.ok(r.proximoCursor, 'ainda ha o que varrer: devolve cursor');
    });

    test('cobrado_pelo_painel reflete a copia, nao o POP', async () => {
        const db = criarFirestoreFalso(montarBase());
        const r = await gestao.listarClientes(db, { pop: 'JME', limite: 100 });
        const maria = r.clientes.find((c) => c.id === '2001');
        assert.strictEqual(maria.cobrado_pelo_painel, false);              // e do POP JME e nao e cobrada
        const cobrados = r.clientes.filter((c) => c.cobrado_pelo_painel);
        assert.ok(cobrados.every((c) => Number(c.id) <= 1005));             // so quem a copia marcou
        const joao = (await gestao.listarClientes(db, { busca: 'joao cabo' })).clientes[0];
        assert.strictEqual(joao.cobrado_pelo_painel, true);                 // OURO e cobrado porque esta na lista
    });
});

describe('listarPops', () => {
    test('os 4 POPs com ativos, total e cobrados, so por count()', async () => {
        const db = criarFirestoreFalso(montarBase());
        const { pops } = await gestao.listarPops(db);
        assert.deepStrictEqual(pops.map((p) => p.nome), ['ERI', 'JME', 'MANO', 'OURO']);
        const jme = pops.find((p) => p.nome === 'JME');
        assert.ok(jme.total > jme.ativos);                // ha cancelados
        assert.strictEqual(pops.reduce((n, p) => n + p.total, 0), 123);
        assert.strictEqual(pops.reduce((n, p) => n + p.cobrados, 0), 5 + 1);
        assert.strictEqual(db.leituras.docs, 4);          // so os 4 docs de POP; nenhum contrato lido
    });
});

describe('fichaCliente', () => {
    test('fibra com OLT desligada: ficha completa e onu.disponivel=false/olt_desligada', async () => {
        const db = criarFirestoreFalso(montarBase());
        const f = await gestao.fichaCliente(db, '2001', {
            sgp: sgpFalso([{ id: 1, status: 'aberto', dataVencimento: '2026-12-10', clienteContrato: 2001 }]),
            olt: oltFalsa({ ligada: false }),
        });
        assert.strictEqual(f.tipo, 'fibra');
        assert.deepStrictEqual(f.onu, { disponivel: false, motivo: 'olt_desligada' });
        assert.strictEqual(f.onu_sgp.phy_addr, SERIAL);
        assert.strictEqual(f.cliente.nome, 'Maria da Conceição');
        assert.strictEqual(f.cliente.contratos, undefined);
        assert.strictEqual(f.contrato.pop, 'JME');
        assert.strictEqual(f.contrato.plano, 'Fibra Ultra');
        assert.strictEqual(f.cobrado_pelo_painel, false);
        assert.strictEqual(f.financeiro.disponivel, true);
        assert.strictEqual(f.financeiro.titulos.length, 1);
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('fibra com OLT ligada: estado, sinal e diagnostico da ONU casada pelo login', async () => {
        const db = criarFirestoreFalso(montarBase());
        let pedido;
        const olt = oltFalsa();
        olt.obterLeituras = () => ({ sinalDaOnuPorSerial: async (sn) => { pedido = sn; return { onu: { estado: 'online' }, sinal: { rxDbm: -19 }, diagnostico: { causa: 'ok' } }; } });
        const f = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(), olt });
        assert.strictEqual(pedido, SERIAL);
        assert.strictEqual(f.onu.disponivel, true);
        assert.strictEqual(f.onu.estado, 'online');
        assert.strictEqual(f.onu.sinal.rxDbm, -19);
        assert.strictEqual(f.onu.diagnostico.causa, 'ok');
    });

    test('OLT ligada mas falhando nao quebra a ficha', async () => {
        const db = criarFirestoreFalso(montarBase());
        const erro = Object.assign(new Error('x'), { name: 'ErroOlt', codigo: 'timeout' });
        const f = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(), olt: oltFalsa({ erro }) });
        assert.deepStrictEqual(f.onu, { disponivel: false, motivo: 'olt_indisponivel', codigo: 'timeout' });
        const naoAchou = Object.assign(new Error('x'), { name: 'ErroOlt', codigo: 'onu_nao_encontrada' });
        const g = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(), olt: oltFalsa({ erro: naoAchou }) });
        assert.strictEqual(g.onu.motivo, 'onu_nao_encontrada_na_olt');
    });

    test('OLT ligada sem configuracao, ou serial fora do padrao: motivo claro, sem abrir a OLT', async () => {
        const db = criarFirestoreFalso(montarBase());
        const olt = oltFalsa({ config: false });
        olt.obterLeituras = () => { throw new Error('nao devia abrir a OLT'); };
        assert.strictEqual((await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(), olt })).onu.motivo, 'olt_sem_configuracao');
        const base = montarBase();
        base.sgp_onus[77].phy_addr = 'ZZ';
        const db2 = criarFirestoreFalso(base);
        olt.configCompleta = () => true;
        assert.strictEqual((await gestao.fichaCliente(db2, '2001', { sgp: sgpFalso(), olt })).onu.motivo, 'serial_invalido');
    });

    test('cabo: tipo cabo, onu null e a OLT nem e consultada', async () => {
        const db = criarFirestoreFalso(montarBase());
        const olt = oltFalsa();
        olt.obterLeituras = () => { throw new Error('nao devia abrir a OLT'); };
        const f = await gestao.fichaCliente(db, '2002', { sgp: sgpFalso(), olt });
        assert.strictEqual(f.tipo, 'cabo');
        assert.strictEqual(f.onu, null);
        assert.strictEqual(f.cobrado_pelo_painel, true);
    });

    test('plano de fibra sem ONU cadastrada: fibra, onu_nao_encontrada', async () => {
        const base = montarBase();
        delete base.sgp_onus[77];
        const f = await gestao.fichaCliente(criarFirestoreFalso(base), '2001', { sgp: sgpFalso(), olt: oltFalsa() });
        assert.strictEqual(f.tipo, 'fibra');
        assert.deepStrictEqual(f.onu, { disponivel: false, motivo: 'onu_nao_encontrada' });
    });

    test('duas ONUs com o mesmo login: ambigua, nao escolhe', async () => {
        const base = montarBase();
        base.sgp_onus[78] = { id: 78, login: 'MariaC', phy_addr: '485754431234ABCE' };
        const f = await gestao.fichaCliente(criarFirestoreFalso(base), '2001', { sgp: sgpFalso(), olt: oltFalsa() });
        assert.strictEqual(f.onu.motivo, 'onu_ambigua');
    });

    test('conexao vem da copia: conectado, desconectado, sem dado e sem login', async () => {
        const db = criarFirestoreFalso(montarBase());
        const ok = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(), olt: oltFalsa({ ligada: false }) });
        assert.deepStrictEqual(ok.conexao, { disponivel: true, origem: 'copia', conectado: true, atualizado_em: '2026-12-05T06:30:00.000Z' });
        assert.strictEqual((await gestao.fichaCliente(db, '2002', { sgp: sgpFalso(), olt: oltFalsa() })).conexao.conectado, false);

        const base = montarBase();
        delete base.sgp_espelho.sessoes_ativas;
        const semDado = await gestao.fichaCliente(criarFirestoreFalso(base), '2001', { sgp: sgpFalso(), olt: oltFalsa({ ligada: false }) });
        assert.deepStrictEqual(semDado.conexao, { disponivel: false, motivo: 'sem_dado_de_sessao' });
    });

    test('boletos so do contrato da ficha; SGP fora do ar nao quebra', async () => {
        const db = criarFirestoreFalso(montarBase());
        const titulos = [
            { id: 1, dataVencimento: '2026-11-10', clienteContrato: 2001 },
            { id: 2, dataVencimento: '2026-12-10', clienteContrato: 2001 },
            { id: 3, dataVencimento: '2026-12-10', clienteContrato: 9999 },
        ];
        const f = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso(titulos), olt: oltFalsa() });
        assert.deepStrictEqual(f.financeiro.titulos.map((t) => t.id), [2, 1]);
        assert.strictEqual(f.financeiro.total_titulos, 2);

        const fora = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso([], { listarTitulos: async () => null }), olt: oltFalsa() });
        assert.deepStrictEqual(fora.financeiro, { disponivel: false, motivo: 'sgp_indisponivel' });
        const quebra = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso([], { listarTitulos: async () => { throw new Error('boom'); } }), olt: oltFalsa() });
        assert.strictEqual(quebra.financeiro.motivo, 'sgp_indisponivel');
        const off = await gestao.fichaCliente(db, '2001', { sgp: sgpFalso([], { sgpAtivo: () => false }), olt: oltFalsa() });
        assert.strictEqual(off.financeiro.motivo, 'sgp_desligado');
    });

    test('aceita id de cliente, lista os outros contratos e nao quebra com id inexistente/invalido', async () => {
        const base = montarBase();
        base.sgp_contratos['2004'] = { id_contrato: 2004, id_cliente: 502, pop_id: 2, status: 'ativo' };
        const db = criarFirestoreFalso(base);
        const f = await gestao.fichaCliente(db, '502', { sgp: sgpFalso(), olt: oltFalsa() });
        assert.strictEqual(f.contrato.id, '2002');
        assert.deepStrictEqual(f.outros_contratos, ['2004']);
        assert.deepStrictEqual(await gestao.fichaCliente(db, '777777', { sgp: sgpFalso(), olt: oltFalsa() }), { erro: 'nao_encontrado' });
        assert.deepStrictEqual(await gestao.fichaCliente(db, 'a/b', { sgp: sgpFalso(), olt: oltFalsa() }), { erro: 'id_invalido' });
        assert.deepStrictEqual(semLimite(db), []);
    });
});

describe('loginsAtivos (espelho)', () => {
    test('so login de sessao aberta, minusculo, unico e ordenado', () => {
        const r = espelho.loginsAtivos([
            { username: 'Bob' }, { username: 'bob ' }, { username: 'ana' },
            { username: 'velho', acctstoptime: '2026-12-05 10:00' }, {}, { username: '' },
        ]);
        assert.deepStrictEqual(r, ['ana', 'bob']);
    });
});

describe('rotas /api/gestao', () => {
    const montar = () => {
        const app = express();
        setupRotasGestao(app, { db: criarFirestoreFalso(montarBase()) });
        return app;
    };

    test('GET /clientes pagina e repassa pop/busca', async () => {
        const app = montar();
        const r = await request(app).get('/api/gestao/clientes').query({ pop: 'JME', busca: 'maria', limite: '5' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.clientes.length, 1);
        assert.strictEqual(r.body.clientes[0].pop, 'JME');
        assert.strictEqual(r.body.proximoCursor, null);
    });

    test('erros viram 400/404 limpos', async () => {
        const app = montar();
        assert.strictEqual((await request(app).get('/api/gestao/clientes?pop=XYZ')).status, 400);
        assert.strictEqual((await request(app).get('/api/gestao/clientes?cursor=a/b')).status, 400);
        assert.strictEqual((await request(app).get('/api/gestao/cliente/777777')).status, 404);
        const r = await request(app).get('/api/gestao/cliente/777777');
        assert.deepStrictEqual(r.body, { erro: 'Cliente nao encontrado', codigo: 'nao_encontrado' });
    });

    test('GET /pops e GET /cliente/:id (sem SGP configurado: financeiro indisponivel, OLT desligada)', async () => {
        const app = montar();
        const pops = await request(app).get('/api/gestao/pops');
        assert.strictEqual(pops.status, 200);
        assert.strictEqual(pops.body.pops.length, 4);
        const ficha = await request(app).get('/api/gestao/cliente/2001');
        assert.strictEqual(ficha.status, 200);
        assert.strictEqual(ficha.body.tipo, 'fibra');
        assert.deepStrictEqual(ficha.body.onu, { disponivel: false, motivo: 'olt_desligada' });
        assert.strictEqual(ficha.body.financeiro.disponivel, false);
    });

    test('so GET: nenhuma rota de escrita foi registrada', async () => {
        const app = montar();
        for (const m of ['post', 'put', 'patch', 'delete']) {
            assert.strictEqual((await request(app)[m]('/api/gestao/clientes')).status, 404, m);
        }
    });
});

describe('filtros, endereco, contagem e agrupar', () => {
    // Joao (2002, OURO) vira Suspenso, cobrado; contrato 1003 vira "Cancelado" com status em caixa mista.
    const base = () => {
        const d = montarBase();
        d.sgp_contratos['2002'].status = 'Suspenso';
        d.sgp_contratos['1003'].status = 'Cancelado';
        d.sgp_contratos['1004'].status = 'em teste';
        d.sgp_clientes['502'].endereco = { logradouro: 'Rua das Flores', numero: '5', bairro: 'Vila Nova' };
        d.sgp_contratos['2001'].endereco = undefined;
        d.sgp_onus[78] = { id: 78, login: 'joaocabo', olt_name: 'OLT-A', slot: 2, pon: 5 };
        d.sgp_onus[79] = { id: 79, login: 'login1', olt_name: 'OLT-B', slot: 1, pon: 0 };
        return d;
    };

    test('linha traz endereco (fallback do cliente), vencimento e onu; sem dado vira null', async () => {
        const db = criarFirestoreFalso(base());
        const r = await gestao.listarClientes(db, { busca: 'joao cabo' });
        assert.deepStrictEqual(r.clientes[0].endereco, { logradouro: 'Rua das Flores', numero: '5', bairro: 'Vila Nova' });
        assert.deepStrictEqual(r.clientes[0].onu, { olt: 'OLT-A', slot: 2, pon: 5 });
        const sem = await gestao.listarClientes(db, { busca: 'Cliente Numero 7' });
        assert.strictEqual(sem.clientes[0].endereco, null);
        assert.strictEqual(sem.clientes[0].vencimento, null);
        assert.strictEqual(sem.clientes[0].onu, null);
    });

    test('lookup de ONU usa `in` em blocos de 30, sempre com limit', async () => {
        const db = criarFirestoreFalso(base());
        await gestao.listarClientes(db, { limite: 100 });
        const onus = db.consultas.filter((c) => c.colecao === 'sgp_onus');
        assert.strictEqual(onus.length, 4);   // 100 logins da pagina / 30
        assert.ok(onus.every((c) => c.limite && c.limite <= 90));
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('filtra por status sem diferenciar caixa, e "outros" pega o resto', async () => {
        const db = criarFirestoreFalso(base());
        const susp = await gestao.listarClientes(db, { status: 'SUSPENSO', limite: 100 });
        assert.deepStrictEqual(susp.clientes.map((c) => c.id), ['2002']);
        const canc = await gestao.listarClientes(db, { status: 'cancelado', limite: 100 });
        assert.ok(canc.clientes.some((c) => c.id === '1003'));
        assert.ok(canc.clientes.every((c) => String(c.status).toLowerCase() === 'cancelado'));
        const outros = await gestao.listarClientes(db, { status: 'outros', limite: 100 });
        assert.deepStrictEqual(outros.clientes.map((c) => c.id), ['1004']);
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('filtra por cobrado sim/nao e combina com pop e status', async () => {
        const db = criarFirestoreFalso(base());
        const sim = await gestao.listarClientes(db, { cobrado: 'sim', limite: 100 });
        assert.ok(sim.clientes.length > 0 && sim.clientes.every((c) => c.cobrado_pelo_painel === true));
        const nao = await gestao.listarClientes(db, { cobrado: 'nao', limite: 100 });
        assert.ok(nao.clientes.every((c) => c.cobrado_pelo_painel === false));
        assert.strictEqual(sim.clientes.length, 6);   // 5 primeiros + Joao
        assert.strictEqual(nao.clientes.length, 100);
        assert.ok(nao.proximoCursor);
        const comb = await gestao.listarClientes(db, { pop: 'OURO', status: 'suspenso', cobrado: 'sim' });
        assert.deepStrictEqual(comb.clientes.map((c) => c.id), ['2002']);
    });

    test('paginacao com filtro continua por cursor sem repetir', async () => {
        const db = criarFirestoreFalso(base());
        const a = await gestao.listarClientes(db, { status: 'ativo', limite: 30 });
        assert.strictEqual(a.clientes.length, 30);
        assert.ok(a.proximoCursor);
        const b = await gestao.listarClientes(db, { status: 'ativo', limite: 30, cursor: a.proximoCursor });
        const ids = new Set(a.clientes.map((c) => c.id));
        assert.ok(b.clientes.every((c) => !ids.has(c.id)));
    });

    test('valor invalido de status/cobrado e erro 400', async () => {
        const db = criarFirestoreFalso(base());
        assert.deepStrictEqual(await gestao.listarClientes(db, { status: 'x' }), { erro: 'status_invalido' });
        assert.deepStrictEqual(await gestao.listarClientes(db, { cobrado: 'talvez' }), { erro: 'cobrado_invalido' });
    });

    test('busca acha por rua e bairro, sem acento e sem caixa', async () => {
        const db = criarFirestoreFalso(base());
        const rua = await gestao.listarClientes(db, { busca: 'avenida sao joao' });
        assert.deepStrictEqual(rua.clientes.map((c) => c.id), ['2001']);
        const bairro = await gestao.listarClientes(db, { busca: 'VILA nova' });
        assert.deepStrictEqual(bairro.clientes.map((c) => c.id), ['2002']);
    });

    test('contagem por status, cobrados, com cache pela rodada e leitura capada', async () => {
        gestao.limparCacheContagem();
        const dados = base();
        dados.sgp_espelho.ultima_rodada = { concluida_em: '2026-12-05T06:30:00.000Z' };
        const db = criarFirestoreFalso(dados);
        const r = await gestao.contagemClientes(db, {});
        assert.strictEqual(r.total, 123);
        assert.deepStrictEqual(r.por_status, { ativo: 108, suspenso: 1, cancelado: 13, outros: 1 });
        assert.strictEqual(r.cobrados + r.nao_cobrados, r.total);
        assert.ok(r.lido_em);
        assert.strictEqual(r.truncado, undefined);
        const lidas = db.consultas.filter((c) => c.colecao === 'sgp_contratos');
        assert.ok(lidas.length <= 12 && lidas.every((c) => c.limite === 100));
        await gestao.contagemClientes(db, {});
        assert.strictEqual(db.consultas.filter((c) => c.colecao === 'sgp_contratos').length, lidas.length);
        const jme = await gestao.contagemClientes(db, { pop: 'JME' });
        assert.ok(jme.total > 0 && jme.total < r.total);
    });

    test('contagem sem rodada nao cacheia; pop desconhecido e erro', async () => {
        gestao.limparCacheContagem();
        const db = criarFirestoreFalso(base());
        await gestao.contagemClientes(db, {});
        const antes = db.consultas.length;
        await gestao.contagemClientes(db, {});
        assert.ok(db.consultas.length > antes);
        assert.deepStrictEqual(await gestao.contagemClientes(db, { pop: 'XYZ' }), { erro: 'pop_desconhecido' });
    });

    test('contagem marca truncado quando a base passa de 12 x 100', async () => {
        gestao.limparCacheContagem();
        const dados = { sgp_pops: { 1: { id: 1, pop: 'JME' } }, sgp_contratos: {}, sgp_clientes: {}, sgp_espelho: {} };
        for (let i = 0; i < 1250; i++) dados.sgp_contratos[`c${String(i).padStart(5, '0')}`] = { pop_id: 1, status: 'ativo' };
        const db = criarFirestoreFalso(dados);
        const r = await gestao.contagemClientes(db, {});
        assert.strictEqual(r.truncado, true);
        assert.strictEqual(r.total, 1200);
    });

    test('agrupar por pon: ordena por total, une logins sem ONU em sem_dado, nunca sem limit', async () => {
        const db = criarFirestoreFalso(base());
        const r = await gestao.agruparClientes(db, { por: 'pon' });
        assert.strictEqual(r.por, 'pon');
        const a = r.grupos.find((g) => g.chave === 'OLT-A/2/5');
        assert.strictEqual(a.total, 2);
        assert.deepStrictEqual(a.clientes.map((c) => c.login).sort(), ['MariaC', 'joaocabo']);
        assert.strictEqual(a.online, null);
        assert.deepStrictEqual(Object.keys(a.clientes[0]).sort(), ['id', 'login', 'nome', 'status']);
        assert.strictEqual(r.grupos[0].chave, 'sem_dado');
        for (let i = 1; i < r.grupos.length; i++) assert.ok(r.grupos[i - 1].total >= r.grupos[i].total);
        assert.deepStrictEqual(semLimite(db), []);
    });

    test('agrupar por rua/bairro com filtro de pop e status', async () => {
        const db = criarFirestoreFalso(base());
        const rua = await gestao.agruparClientes(db, { por: 'rua', pop: 'OURO', status: 'suspenso' });
        assert.deepStrictEqual(rua.grupos.map((g) => [g.chave, g.total]), [['Rua das Flores', 1]]);
        const bairro = await gestao.agruparClientes(db, { por: 'bairro' });
        assert.ok(bairro.grupos.some((g) => g.chave === 'Centro' && g.total === 1));
    });

    test('agrupar: por invalido e erro; grupos e clientes por grupo tem teto', async () => {
        const db = criarFirestoreFalso(base());
        assert.deepStrictEqual(await gestao.agruparClientes(db, { por: 'x' }), { erro: 'por_invalido' });
        const dados = { sgp_pops: { 1: { id: 1, pop: 'JME' } }, sgp_contratos: {}, sgp_clientes: {}, sgp_espelho: {} };
        for (let i = 0; i < 250; i++) {
            dados.sgp_contratos[`c${String(i).padStart(4, '0')}`] = { pop_id: 1, status: 'ativo', id_cliente: i, endereco: { logradouro: i < 150 ? 'Rua Unica' : `Rua ${i}`, bairro: 'B' } };
        }
        const grande = await gestao.agruparClientes(criarFirestoreFalso(dados), { por: 'rua' });
        assert.strictEqual(grande.grupos[0].total, 150);
        assert.strictEqual(grande.grupos[0].clientes.length, 100);
        assert.strictEqual(grande.total_clientes, 250);
    });

    test('rotas: contagem, agrupar e filtros novos; erros viram 400', async () => {
        gestao.limparCacheContagem();
        const app = express();
        setupRotasGestao(app, { db: criarFirestoreFalso(base()) });
        const c = await request(app).get('/api/gestao/clientes/contagem?pop=jme');
        assert.strictEqual(c.status, 200);
        assert.ok(c.body.total > 0 && c.body.por_status);
        const g = await request(app).get('/api/gestao/clientes/agrupar?por=bairro');
        assert.strictEqual(g.status, 200);
        assert.ok(Array.isArray(g.body.grupos));
        const f = await request(app).get('/api/gestao/clientes?status=suspenso&cobrado=sim');
        assert.deepStrictEqual(f.body.clientes.map((x) => x.id), ['2002']);
        assert.strictEqual((await request(app).get('/api/gestao/clientes?status=zzz')).status, 400);
        assert.strictEqual((await request(app).get('/api/gestao/clientes/agrupar?por=zzz')).status, 400);
        assert.strictEqual((await request(app).get('/api/gestao/clientes/contagem?pop=XYZ')).status, 400);
    });
});
