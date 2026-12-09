// test/cadastroEdicaoRotas.test.js — rotas da edicao por bloco (fatia A3) pela porta de verdade
//
// Prova: permissao por papel (atendente edita Dados/Contrato; plano/vencimento/forma
// so dono/administrador com `contrato.financeiro`; login/MAC/IP/ONU com
// `servico.rede_editar` = tecnico interno; CTO/porta com `cliente.editar`);
// formato do corpo = 400 para todos (chave, versao, segredo); POP derivado no
// servidor (cliente, contrato, servico de outro POP = 404); auditoria com o corpo
// NORMALIZADO, antes/depois do doc e intencao antes no dinheiro e na rede.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    bases: { 1: { nome: 'JME', criado_em: '2026-01-01' } },
    'bases/1/datas_base': { d10: { dia: 10 } },
    clientes: { cb1: { base_id: 1, nome: 'Cobrado', status: 'pago' } },
    planos: { p2: { nome: 'Fibra 500', valor_centavos: 12990, ativo: true, origem_sgp_id: '2' } },
    cad_clientes: {
        10: { nome: 'Ana', tipo: 'PF', origem: 'sgp', versao: 1 },
        20: { nome: 'Beto', tipo: 'PF', origem: 'sgp', versao: 1 },
    },
    cad_contratos: {
        100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100', vencimento_dia: 10, plano_id: 'p1', plano_nome: 'Fibra 300', valor_centavos: 9990, vendedor: { nome: 'Joao', comissao_pct: 5 } },
        200: { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp', sgp_contrato_id: '200' },
    },
    cad_servicos: {
        s100: { contrato_id: '100', login: 'ana', login_min: 'ana', origem: 'sgp', versao: 1 },
        s200: { contrato_id: '200', login: 'beto', login_min: 'beto', origem: 'sgp', versao: 1 },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const { PAPEIS, catalogo } = require('../config/papeis');

let silencio, app, atendente, campo, socio, admin, atendOuro, interno, internoOuro;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['cadastro', 'gestao', 'clientes'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e', papeis: ['atendente'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e', papeis: ['tecnico_campo'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e', papeis: ['socio_pop'] });
    admin = await H.gravarUsuario(db, { login: 'admin-e', papeis: ['administrador'] });
    atendOuro = await H.gravarUsuario(db, { login: 'atend-ouro-e', papeis: ['atendente'], pops: ['OURO'] });
    interno = await H.gravarUsuario(db, { login: 'interno-e', papeis: ['tecnico_interno'] });
    internoOuro = await H.gravarUsuario(db, { login: 'interno-ouro-e', papeis: ['tecnico_interno'], pops: ['OURO'] });
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.CADASTRO_PROPRIO_ENABLED = 'true'; });

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const versao = (col, id) => db._doc(col, id).versao;
const esperar = () => new Promise((ok) => setTimeout(ok, 30));

describe('papeis da fatia A3', () => {
    test('contrato.financeiro e servico.rede_editar ativas; so o tecnico interno ganha rede_editar', () => {
        const cat = catalogo().permissoes;
        assert.strictEqual(cat.find((p) => p.id === 'contrato.financeiro').reservada, null);
        assert.strictEqual(cat.find((p) => p.id === 'servico.rede_editar').reservada, null);
        assert.ok(PAPEIS.tecnico_interno.permissoes.includes('servico.rede_editar'));
        for (const p of ['tecnico_campo', 'atendente', 'socio_pop', 'recebedor', 'tecnico_interno']) {
            assert.ok(!PAPEIS[p].permissoes.includes('contrato.financeiro'), `${p} sem contrato.financeiro`);
        }
        for (const p of ['tecnico_campo', 'atendente', 'socio_pop', 'recebedor']) assert.ok(!PAPEIS[p].permissoes.includes('servico.rede_editar'), p);
    });
});

describe('/api/cadastro edicao por bloco', () => {
    test('porta: sem chave, sem versao, segredo ou corpo nao-objeto = 400 para todos', async () => {
        for (const [caminho, corpo] of [
            ['/api/cadastro/clientes/10', { versao: 1, nome: 'Ana B' }],
            ['/api/cadastro/clientes/10', { chave: 'k-0000001', nome: 'Ana B' }],
            ['/api/cadastro/contratos/100', { chave: 'k-0000001', versao: 1, observacao: { senha: 'x' } }],
            ['/api/cadastro/servicos/s100', { chave: 'k-0000001', versao: '1', login: 'ana2' }],
            ['/api/cadastro/contratos/100/financeiro', { chave: 'curta', versao: 1, vencimento_dia: 20 }],
        ]) {
            const r = await chamar('patch', caminho, admin, corpo);
            assert.strictEqual(r.status, 400, `${caminho} ${JSON.stringify(corpo)}`);
            assert.strictEqual(r.body.codigo, 'requisicao_invalida');
        }
        const sem = await chamar('post', '/api/cadastro/clientes/10/anotacoes', admin, { texto: 'sem chave' });
        assert.strictEqual(sem.status, 400);
    });

    test('atendente edita Dados e Contrato; tecnico de campo e socio nao', async () => {
        assert.strictEqual((await chamar('patch', '/api/cadastro/clientes/10', campo, { chave: 'k-campo-01', versao: 1, nome: 'Ana C' })).status, 403);
        assert.strictEqual((await chamar('patch', '/api/cadastro/clientes/10', socio, { chave: 'k-socio-01', versao: 1, nome: 'Ana C' })).status, 403);
        const r = await chamar('patch', '/api/cadastro/clientes/10', atendente, { chave: 'k-atend-01', versao: 1, nome: 'Ana Cliente' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.versao, 2);
        const k = await chamar('patch', '/api/cadastro/contratos/100', atendente, { chave: 'k-atend-02', versao: 1, observacao: 'cachorro bravo' });
        assert.strictEqual(k.status, 200, JSON.stringify(k.body));
        // 409 de versao devolve o registro atual.
        const v = await chamar('patch', '/api/cadastro/contratos/100', atendente, { chave: 'k-atend-03', versao: 1, observacao: 'outra' });
        assert.strictEqual(v.status, 409);
        assert.strictEqual(v.body.codigo, 'versao');
        assert.strictEqual(v.body.atual.observacao, 'cachorro bravo');
    });

    test('plano/vencimento/forma: so com contrato.financeiro (atendente e interno pedem permissao); dono passa', async () => {
        const corpo = { chave: 'k-fin-0001', versao: versao('cad_contratos', '100'), vencimento_dia: 20 };
        for (const u of [atendente, interno]) {
            const r = await chamar('patch', '/api/cadastro/contratos/100/financeiro', u, corpo);
            assert.strictEqual(r.status, 403);
            assert.strictEqual(r.body.permissao, 'contrato.financeiro');
            assert.strictEqual(r.body.alvo, 'contrato:100');
        }
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/100/financeiro/simular', atendente, { vencimento_dia: 20 })).status, 403);
        const s = await chamar('post', '/api/cadastro/contratos/100/financeiro/simular', admin, { vencimento_dia: 20 });
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        assert.strictEqual(s.body.simulacao, true);
        const ok = await chamar('patch', '/api/cadastro/contratos/100/financeiro', admin, corpo);
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(db._doc('cad_contratos', '100').vencimento_dia, 20);
        assert.strictEqual(db._doc('pendencias_sgp', '100-vencimento').campos.vencimento_dia, 20);
        await esperar();
        const regs = db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === '/api/cadastro/contratos/:id/financeiro' && d.usuario_id === 'admin-e');
        assert.deepStrictEqual(regs.map((d) => d.fase).sort(), ['intencao', 'resultado']);
        const intencao = regs.find((d) => d.fase === 'intencao');
        assert.deepStrictEqual(intencao.corpo.campos, { vencimento_dia: 20 }, 'corpo normalizado');
        assert.strictEqual(intencao.antes['cad_contratos/100'].vencimento_dia, 10);
        assert.strictEqual(regs.find((d) => d.fase === 'resultado').depois['cad_contratos/100'].vencimento_dia, 20);
    });

    test('servico: login pede servico.rede_editar (interno sim, atendente pede); CTO so cliente.editar', async () => {
        const at = await chamar('patch', '/api/cadastro/servicos/s100', atendente, { chave: 'k-srv-0001', versao: 1, login: 'ana.nova' });
        assert.strictEqual(at.status, 403);
        assert.strictEqual(at.body.permissao, 'servico.rede_editar');
        assert.strictEqual(at.body.alvo, 'servico:s100');
        const cto = await chamar('patch', '/api/cadastro/servicos/s100', atendente, { chave: 'k-srv-0002', versao: 1, cto: 'CTO-9' });
        assert.strictEqual(cto.status, 200, JSON.stringify(cto.body));
        const r = await chamar('patch', '/api/cadastro/servicos/s100', interno, { chave: 'k-srv-0003', versao: 2, login: 'ana.nova', lixo: 1 });
        assert.strictEqual(r.status, 400, 'campo desconhecido');
        const ok = await chamar('patch', '/api/cadastro/servicos/s100', interno, { chave: 'k-srv-0004', versao: 2, login: 'ana.nova' });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.rede.estado, 'aplicar_no_sgp');
        await esperar();
        const regs = db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === '/api/cadastro/servicos/:id' && d.usuario_id === 'interno-e' && d.status_http !== 400);
        assert.ok(regs.some((d) => d.fase === 'intencao' && d.corpo.campos.login === 'ana.nova'));
        assert.ok(regs.some((d) => d.fase === 'resultado' && d.depois['cad_servicos/s100'].login === 'ana.nova'));
    });

    test('POP derivado no servidor: OURO nao ve nem edita cliente/contrato/servico do JME (404)', async () => {
        assert.strictEqual((await chamar('patch', '/api/cadastro/clientes/10', atendOuro, { chave: 'k-ouro-001', versao: 2, nome: 'Ana X' })).status, 404);
        assert.strictEqual((await chamar('get', '/api/cadastro/clientes/10/anotacoes', atendOuro)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/anotacoes', atendOuro, { chave: 'k-ouro-002', texto: 'oi oi' })).status, 404);
        assert.strictEqual((await chamar('patch', '/api/cadastro/contratos/100', atendOuro, { chave: 'k-ouro-003', versao: 2, observacao: 'x' })).status, 404);
        assert.strictEqual((await chamar('patch', '/api/cadastro/servicos/s100', internoOuro, { chave: 'k-ouro-004', versao: 3, mac: 'AA:BB:CC:DD:EE:FF' })).status, 404);
        // No POP dele: o registro e do SGP (409), mas anotacao pode.
        const s = await chamar('patch', '/api/cadastro/servicos/s200', internoOuro, { chave: 'k-ouro-005', versao: 1, mac: 'AA:BB:CC:DD:EE:FF' });
        assert.strictEqual(s.status, 409);
        assert.strictEqual(s.body.codigo, 'registro_do_sgp');
        const c = await chamar('patch', '/api/cadastro/clientes/20', atendOuro, { chave: 'k-ouro-006', versao: 1, nome: 'Beto X' });
        assert.strictEqual(c.body.codigo, 'registro_do_sgp');
        const a = await chamar('post', '/api/cadastro/clientes/20/anotacoes', atendOuro, { chave: 'k-ouro-007', texto: 'Cliente pediu visita', alerta: true });
        assert.strictEqual(a.status, 201, JSON.stringify(a.body));
        const l = await chamar('get', '/api/cadastro/clientes/20/anotacoes', socio);
        assert.strictEqual(l.status, 200);
        assert.strictEqual(l.body.alertas.length, 1);
    });

    test('ficha traz contatos com tipo/avisos e se o bloco Dados e editavel', async () => {
        const f = await chamar('get', '/api/cadastro/clientes/10', socio);
        assert.strictEqual(f.status, 200);
        assert.strictEqual(f.body.cliente.registro_editavel, true);
        assert.ok(Array.isArray(f.body.cliente.contatos_lista));
        const g = await chamar('get', '/api/cadastro/clientes/20', socio);
        assert.strictEqual(g.body.cliente.registro_editavel, false);
    });
});

describe('pedidos do coordenador na A3', () => {
    test('GET /api/planos e /api/bases: financeiro.ver OU cliente.cadastrar (tecnico de campo vende)', async () => {
        for (const caminho of ['/api/planos', '/api/bases']) {
            assert.notStrictEqual((await chamar('get', caminho, campo)).status, 403, `campo ${caminho}`);
            assert.notStrictEqual((await chamar('get', caminho, socio)).status, 403, `socio ${caminho}`);
        }
        const nada = await H.gravarUsuario(db, { login: 'so-painel-e', papeis: [], extras: ['painel.ver'] });
        assert.strictEqual((await chamar('get', '/api/planos', nada)).status, 403);
        assert.strictEqual((await chamar('post', '/api/planos', campo, { nome: 'x' })).status, 403, 'escrever plano continua plano.editar');
    });

    test('ficha /api/gestao/cliente/:id de contrato que so existe no cad_* (wizard): origem cadastro_proprio, POP e dinheiro', async () => {
        const r = await chamar('get', '/api/gestao/cliente/100', atendente);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.origem, 'cadastro_proprio');
        assert.strictEqual(r.body.contrato.pop, 'JME');
        assert.strictEqual(r.body.contrato.valor_centavos, 9990);
        assert.deepStrictEqual(r.body.contrato.logins, ['ana.nova']);
        assert.strictEqual(r.body.financeiro.motivo, 'cadastro_proprio');
        assert.strictEqual(r.body.conexao.disponivel, false);
        const semDinheiro = await chamar('get', '/api/gestao/cliente/100', campo);
        assert.strictEqual(semDinheiro.status, 200);
        assert.strictEqual(semDinheiro.body.contrato.valor_centavos, undefined, 'sem financeiro.ver: sem valor');
        assert.strictEqual(semDinheiro.body.financeiro.oculto, true);
        // Revisao do PR #79, item 14: vendedor/comissao tambem e dinheiro.
        assert.strictEqual(semDinheiro.body.contrato.vendedor, undefined);
        assert.strictEqual(r.body.contrato.vendedor.comissao_pct, 5);
        assert.strictEqual((await chamar('get', '/api/gestao/cliente/100', atendOuro)).status, 404, 'outro POP');
        assert.strictEqual((await chamar('get', '/api/gestao/cliente/nao-existe', admin)).status, 404);
    });
});

describe('revisao adversarial do PR #79, item 15', () => {
    test('/api/bases sem financeiro.ver: so id, nome e dias (sem contagem da cobranca)', async () => {
        const c = await chamar('get', '/api/bases', campo);
        assert.strictEqual(c.status, 200, JSON.stringify(c.body));
        assert.deepStrictEqual(c.body, [{ id: '1', nome: 'JME', dias: [10] }]);
        const a = await chamar('get', '/api/bases', atendente);
        assert.strictEqual(a.status, 200);
        assert.strictEqual(a.body[0].total, 1, 'com financeiro.ver: as contagens');
        assert.strictEqual(a.body[0].pagos, 1);
    });
});
