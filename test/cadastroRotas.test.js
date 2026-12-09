// test/cadastroRotas.test.js — rotas /api/cadastro pela porta de verdade (fatia A1)
//
// Prova: flag desligada = 503; permissao por papel (atendente muda status, nao
// cancela; tecnico de campo nao muda status; socio so le); formato do corpo
// = 400 para todos; POP do contrato derivado no servidor (outro POP = 404);
// auditoria com intencao ANTES e resultado depois, com o contrato no alvo.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    cad_contratos: {
        100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 3, autoridade_registro: 'nosso' },
        101: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso' },
        102: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', sgp_contrato_id: '102', vencimento_dia: 10, origem: 'sgp' },
        200: { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp' },
    },
    cad_clientes: { 10: { nome: 'Ana' }, 20: { nome: 'Beto' } },
    cad_recolhimentos: { r1: { contrato_id: '100', pop_id: '1', estado: 'aberto', criado_em: '2026-12-06' } },
    sgp_contratos: { 102: { id_contrato: 102, id_cliente: 10, pop_id: 1, status: 'Suspenso' } },
    sgp_clientes: { 10: { id: 10, contratos: [{ id: 102, vencimento: 10, servicos: [] }] } },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');

let silencio, app, atendente, campo, socio, admin, atendOuro, interno;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['cadastro'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-c', papeis: ['atendente'] });
    campo = await H.gravarUsuario(db, { login: 'campo-c', papeis: ['tecnico_campo'] });
    socio = await H.gravarUsuario(db, { login: 'socio-c', papeis: ['socio_pop'] });
    admin = await H.gravarUsuario(db, { login: 'admin-c', papeis: ['administrador'] });
    atendOuro = await H.gravarUsuario(db, { login: 'atend-ouro', papeis: ['atendente'], pops: ['OURO'] });
    interno = await H.gravarUsuario(db, { login: 'interno-c', papeis: ['tecnico_interno'] });
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.CADASTRO_PROPRIO_ENABLED = 'true'; delete process.env.PONTE_SGP_STATUS; });

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const STATUS = { para: 'suspenso', motivo_id: 'inadimplencia', versao: 3 };

describe('/api/cadastro', () => {
    test('flag desligada (padrao) = 503 em tudo', async () => {
        delete process.env.CADASTRO_PROPRIO_ENABLED;
        const r = await chamar('get', '/api/cadastro/estado', admin);
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.codigo, 'cadastro_desligado');
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/100/status', admin, STATUS)).status, 503);
    });

    test('PR #76 item 15: estado tambem com atendimento.ver (sem clientes.ver)', async () => {
        const u = await H.gravarUsuario(db, { login: 'so-atend', papeis: [], extras: ['atendimento.ver'] });
        assert.strictEqual((await chamar('get', '/api/cadastro/estado', u)).status, 200);
        assert.strictEqual((await chamar('get', '/api/cadastro/motivos', u)).status, 403);
        const nada = await H.gravarUsuario(db, { login: 'sem-nada', papeis: [], extras: ['painel.ver'] });
        assert.strictEqual((await chamar('get', '/api/cadastro/estado', nada)).status, 403);
    });

    test('ligada: estado, motivos (lista nossa), contrato e historico', async () => {
        const e = await chamar('get', '/api/cadastro/estado', socio);
        assert.strictEqual(e.status, 200);
        assert.strictEqual(e.body.ponte_sgp_status, false);
        const m = await chamar('get', '/api/cadastro/motivos', socio);
        assert.ok(m.body.motivos.some((x) => x.id === 'inadimplencia'));
        const c = await chamar('get', '/api/cadastro/contratos/101', socio);
        assert.strictEqual(c.status, 200);
        assert.strictEqual(c.body.contrato.autoridade_rede, 'sgp');
        assert.deepStrictEqual(c.body.contrato.transicoes_possiveis, ['reduzido', 'suspenso', 'inativo', 'cancelado']);
        assert.strictEqual((await chamar('get', '/api/cadastro/contratos/999', admin)).status, 404);
    });

    test('formato do corpo vale para todos (400 antes da permissao)', async () => {
        for (const corpo of [{ ...STATUS, para: 'xx' }, { ...STATUS, motivo_id: undefined }, { ...STATUS, versao: '3' }]) {
            const r = await chamar('post', '/api/cadastro/contratos/100/status', admin, corpo);
            assert.strictEqual(r.status, 400, JSON.stringify(corpo));
            assert.strictEqual(r.body.codigo, 'requisicao_invalida');
        }
        const c = await chamar('post', '/api/cadastro/contratos/100/cancelar', admin, { motivo_id: 'pedido_cliente', versao: 3 });
        assert.strictEqual(c.status, 400, 'sem confirmacao');
        assert.strictEqual((await chamar('post', '/api/cadastro/divergencias/100/aceitar', admin, { campo: 'nome' })).status, 400);
    });

    test('papeis: campo nao muda status; atendente muda mas nao cancela; socio nao escreve', async () => {
        const c = await chamar('post', '/api/cadastro/contratos/100/status', campo, STATUS);
        assert.strictEqual(c.status, 403);
        assert.strictEqual(c.body.permissao, 'cliente.status');
        const s = await chamar('post', '/api/cadastro/contratos/100/status', socio, STATUS);
        assert.strictEqual(s.status, 403);
        const can = await chamar('post', '/api/cadastro/contratos/100/cancelar/simular', atendente);
        assert.strictEqual(can.status, 403);
        assert.strictEqual(can.body.permissao, 'contrato.cancelar');
        assert.strictEqual(can.body.alvo, 'contrato:100', 'pedido de permissao amarrado ao contrato');
    });

    test('atendente suspende: 200, Aplicar no SGP, auditoria intencao + resultado com o contrato', async () => {
        const r = await chamar('post', '/api/cadastro/contratos/100/status', atendente, STATUS);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.para, 'suspenso');
        assert.strictEqual(r.body.rede.estado, 'aplicar_no_sgp');
        assert.strictEqual(db._doc('cad_contratos', '100').status, 'suspenso');
        await new Promise((ok) => setTimeout(ok, 30));
        const regs = db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === '/api/cadastro/contratos/:id/status' && d.usuario_id === 'atend-c');
        assert.deepStrictEqual(regs.map((d) => d.fase).sort(), ['intencao', 'resultado']);
        assert.ok(regs.every((d) => d.alvo?.contrato_id === '100'));
        assert.strictEqual(regs.find((d) => d.fase === 'intencao').antes['cad_contratos/100'].status, 'ativo');
        assert.strictEqual(regs.find((d) => d.fase === 'resultado').depois['cad_contratos/100'].status, 'suspenso');
        const l = await chamar('get', '/api/cadastro/aplicar-sgp', atendente);
        assert.deepStrictEqual(l.body.itens.map((i) => i.contrato_id), ['100']);
        // Repetir com a versao antiga = 409.
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/100/status', atendente, STATUS)).status, 409);
    });

    test('POP do contrato derivado no servidor: atendente do OURO nao ve nem mexe no JME (404)', async () => {
        assert.strictEqual((await chamar('get', '/api/cadastro/contratos/101', atendOuro)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/101/status', atendOuro, { ...STATUS, versao: 1 })).status, 404);
        assert.strictEqual((await chamar('get', '/api/cadastro/contratos/200', atendOuro)).status, 200);
        const f = await chamar('get', '/api/cadastro/clientes/10', atendOuro);
        assert.strictEqual(f.status, 404, 'cliente so com contrato do JME');
        assert.strictEqual((await chamar('get', '/api/cadastro/clientes/20', atendOuro)).status, 200);
        const l = await chamar('get', '/api/cadastro/aplicar-sgp', atendOuro);
        assert.deepStrictEqual(l.body.itens, []);
        const rec = await chamar('post', '/api/cadastro/recolhimentos/r1/concluir', atendOuro);
        assert.strictEqual(rec.status, 404);
        // POP de socio sem ponte: o registro e do SGP.
        const s = await chamar('post', '/api/cadastro/contratos/200/status', atendOuro, { ...STATUS, versao: 1 });
        assert.strictEqual(s.status, 409);
        assert.strictEqual(s.body.codigo, 'registro_do_sgp');
    });

    test('revisao #74 itens 5-7: aceitar status pede cliente.status e audita como dinheiro; GET nao grava; fechar e POST', async () => {
        const antes = db.escritas.total;
        const g = await chamar('get', '/api/cadastro/divergencias', atendente);
        assert.strictEqual(g.status, 200);
        assert.ok(g.body.itens.some((i) => i.contrato_id === '102' && i.campo === 'status'));
        await new Promise((ok) => setTimeout(ok, 20));
        assert.strictEqual(db.escritas.total, antes, 'GET de divergencias nao escreve');

        const corpo = { campo: 'status', versao: 1, valor: 'suspenso' };
        // PR #76 item 13: sem o valor visto = 400 para todos.
        assert.strictEqual((await chamar('post', '/api/cadastro/divergencias/102/aceitar', atendente, { campo: 'status', versao: 1 })).status, 400);
        const n = await chamar('post', '/api/cadastro/divergencias/102/aceitar', interno, corpo);
        assert.strictEqual(n.status, 403, 'tecnico interno edita cadastro mas nao muda status');
        assert.strictEqual(n.body.permissao, 'cliente.status');
        assert.strictEqual((await chamar('post', '/api/cadastro/divergencias/102/aceitar', interno, { campo: 'vencimento_dia', versao: 1, valor: 10 })).status, 409, 'campo simples: passa a porta (ja igual = 409)');
        assert.strictEqual((await chamar('post', '/api/cadastro/divergencias/102/aceitar', atendente, { campo: 'status' })).status, 400, 'sem versao');
        const ok = await chamar('post', '/api/cadastro/divergencias/102/aceitar', atendente, corpo);
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(db._doc('cad_contratos', '102').status, 'suspenso');
        await new Promise((r) => setTimeout(r, 30));
        const regs = db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === '/api/cadastro/divergencias/:id/aceitar' && d.usuario_id === 'atend-c');
        assert.deepStrictEqual(regs.map((d) => d.fase).sort(), ['intencao', 'resultado']);

        const f = await chamar('post', '/api/cadastro/aplicar-sgp/fechar-cumpridos', atendente);
        assert.strictEqual(f.status, 200);
        assert.ok(Array.isArray(f.body.fechados));
        assert.strictEqual((await chamar('post', '/api/cadastro/aplicar-sgp/fechar-cumpridos', socio)).status, 403);
    });

    test('revisao 2 item 8: "Aplicar no SGP" cumprido so aparece para quem tem o POP', async () => {
        await db.collection('pendencias_sgp').doc('102-status').set({ contrato_id: '102', pop_id: '1', tipo: 'status', campos: { status: 'suspenso' }, estado: 'aberta' });
        const a = await chamar('get', '/api/cadastro/divergencias', admin);
        assert.deepStrictEqual(a.body.aplicar_no_sgp_cumpridos.map((i) => i.id), ['102-status']);
        const o = await chamar('get', '/api/cadastro/divergencias', atendOuro);
        assert.deepStrictEqual(o.body.aplicar_no_sgp_cumpridos, []);
        const f = await chamar('post', '/api/cadastro/aplicar-sgp/fechar-cumpridos', atendOuro);
        assert.deepStrictEqual(f.body.fechados, [], 'nao fecha item do JME');
        assert.strictEqual(db._doc('pendencias_sgp', '102-status').estado, 'aberta');
    });

    test('dono cancela com confirmacao digitada e recolhimento', async () => {
        const r = await chamar('post', '/api/cadastro/contratos/101/cancelar', admin, {
            confirmacao: '101', motivo_id: 'pedido_cliente', versao: 1, abrir_recolhimento: true,
        });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.para, 'cancelado');
        assert.ok(r.body.recolhimento.id);
        const lista = await chamar('get', '/api/cadastro/recolhimentos', atendente);
        assert.ok(lista.body.itens.some((i) => i.contrato_id === '101'));
    });
});
