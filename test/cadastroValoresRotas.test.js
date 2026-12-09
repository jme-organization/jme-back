// test/cadastroValoresRotas.test.js — rotas da fatia A4 pela porta de verdade
//
// Prova: dinheiro do contrato so com `contrato.financeiro` e auditado como dinheiro
// (intencao antes, corpo normalizado); reajuste em lote so dono/administrador (quem
// ganhou `contrato.financeiro` sem acesso total = 403 lote_requer_acesso_total);
// planos com `plano.editar` e auditados como dinheiro; contrato do cadastro sem
// `financeiro.ver` sai sem valor nenhum (nem ajustes, isencao ou valores).
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    planos: { p1: { nome: 'Fibra 300', tipo: 'fibra', valor_centavos: 9990, ativo: true, versao: 1 } },
    cad_clientes: { 10: { nome: 'Ana', tipo: 'PF', origem: 'sgp', versao: 1 } },
    cad_contratos: {
        100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100', vencimento_dia: 10, plano_id: 'p1', plano_nome: 'Fibra 300', valor_centavos: 9990 },
        101: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '101', vencimento_dia: 10, plano_id: 'p1', plano_nome: 'Fibra 300', valor_centavos: 8990 },
    },
    cad_servicos: { s100: { contrato_id: '100', login: 'ana', login_min: 'ana', origem: 'sgp', versao: 1 } },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');

let silencio, app, atendente, campo, admin, financeiroSemTotal, interno;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['cadastro', 'efi-carne'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-a4', papeis: ['atendente'] });
    campo = await H.gravarUsuario(db, { login: 'campo-a4', papeis: ['tecnico_campo'] });
    admin = await H.gravarUsuario(db, { login: 'admin-a4', papeis: ['administrador'] });
    financeiroSemTotal = await H.gravarUsuario(db, { login: 'fin-a4', papeis: ['atendente'], extras: ['contrato.financeiro'] });
    interno = await H.gravarUsuario(db, { login: 'interno-a4', papeis: ['tecnico_interno'] });
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.CADASTRO_PROPRIO_ENABLED = 'true'; });

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = () => new Promise((ok) => setTimeout(ok, 30));
const auditoria = (rota, usuario) => db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === rota && d.usuario_id === usuario);

describe('dinheiro do contrato (A4) pela porta', () => {
    test('valor diferenciado: atendente = 403; dono passa; auditoria de dinheiro com o corpo normalizado', async () => {
        const corpo = { chave: 'k-dif-0001', versao: 1, valor_diferenciado_centavos: 8500, motivo: 'cliente antigo', lixo_ignorado: undefined };
        const neg = await chamar('patch', '/api/cadastro/contratos/100/financeiro', atendente, corpo);
        assert.strictEqual(neg.status, 403);
        assert.strictEqual(neg.body.permissao, 'contrato.financeiro');
        const ok = await chamar('patch', '/api/cadastro/contratos/100/financeiro', admin, corpo);
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.valores.depois.efetivo_centavos, 8500);
        await esperar();
        const regs = auditoria('/api/cadastro/contratos/:id/financeiro', 'admin-a4');
        const intencao = regs.find((d) => d.fase === 'intencao');
        assert.ok(intencao, 'intencao antes');
        assert.deepStrictEqual(intencao.corpo.campos, { valor_diferenciado_centavos: 8500 });
        assert.strictEqual(intencao.corpo.extras.motivo, 'cliente antigo');
        assert.strictEqual(regs.find((d) => d.fase === 'resultado').depois['cad_contratos/100'].valor_diferenciado_centavos, 8500);
    });

    test('contrato do cadastro sem financeiro.ver: sem valor, ajustes, isencao nem valores', async () => {
        const v = await chamar('get', '/api/cadastro/contratos/100', admin);
        assert.strictEqual(v.status, 200);
        assert.strictEqual(v.body.contrato.valores.efetivo_centavos, 8500);
        const r = await chamar('get', '/api/cadastro/contratos/100', campo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        for (const k of ['valor_centavos', 'valor_diferenciado_centavos', 'valores', 'ajustes', 'isencao']) assert.strictEqual(r.body.contrato[k], undefined, k);
        assert.strictEqual(r.body.contrato.status, 'ativo');
        const f = await chamar('get', '/api/cadastro/clientes/10', campo);
        assert.strictEqual(f.status, 200);
        assert.ok(f.body.contratos.every((c) => c.valor_centavos === undefined && c.valores === undefined));
    });
});

describe('reajuste em lote (A4) pela porta', () => {
    test('sem contrato.financeiro = 403; com a permissao mas sem acesso total = 403 lote_requer_acesso_total', async () => {
        const corpo = { filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } };
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/simular', atendente, corpo)).status, 403);
        const r = await chamar('post', '/api/cadastro/reajustes/simular', financeiroSemTotal, corpo);
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'lote_requer_acesso_total');
    });

    test('porta: aplicar sem chave ou sem itens = 400 para todos', async () => {
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/aplicar', admin, { motivo: 'x', regra: { tipo: 'preco_do_plano' }, itens: [{}] })).status, 400);
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/aplicar', admin, { chave: 'lote-k-001', motivo: 'x', regra: { tipo: 'preco_do_plano' } })).status, 400);
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/simular', admin, { filtros: { plano_id: 'p1' } })).status, 400);
    });

    test('dono: simula, aplica so o selecionado (202 + andamento), mesma chave = 200; relatorio pela rota; auditoria de dinheiro', async () => {
        await db.collection('planos').doc('p1').update({ valor_centavos: 10990 });
        const s = await chamar('post', '/api/cadastro/reajustes/simular', admin, { filtros: { plano_id: 'p1' }, regra: { tipo: 'preco_do_plano' } });
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        const item = s.body.itens.find((i) => i.contrato_id === '101');
        assert.strictEqual(item.valor_depois, 10990);
        const corpo = { chave: 'lote-rota-001', motivo: 'reajuste 2027', regra: { tipo: 'preco_do_plano' }, itens: [{ contrato_id: '101', versao: item.versao, valor_depois: 10990 }] };
        const a = await chamar('post', '/api/cadastro/reajustes/aplicar', admin, corpo);
        assert.strictEqual(a.status, 202, JSON.stringify(a.body));
        assert.strictEqual(a.body.estado, 'em_andamento');
        assert.strictEqual(a.body.acompanhar.rota, `GET /api/cadastro/reajustes/${a.body.lote_id}`);
        let g0;
        for (let i = 0; i < 50; i++) {
            g0 = await chamar('get', `/api/cadastro/reajustes/${a.body.lote_id}`, admin);
            if (g0.body.reajuste?.estado === 'concluido') break;
            await esperar();
        }
        assert.deepStrictEqual(g0.body.reajuste.relatorio.aplicados.map((x) => [x.contrato_id, x.de, x.para]), [['101', 8990, 10990]]);
        assert.deepStrictEqual(g0.body.reajuste.progresso, { feitos: 1, total: 1, aplicados: 1, recusados: 0 });
        assert.strictEqual(db._doc('cad_contratos', '100').valor_centavos, 9990, 'nao selecionado');
        const b = await chamar('post', '/api/cadastro/reajustes/aplicar', admin, corpo);
        assert.strictEqual(b.status, 200);
        assert.strictEqual(b.body.repetido, true);
        assert.strictEqual(b.body.aplicados.length, 1);
        const g = await chamar('get', `/api/cadastro/reajustes/${a.body.lote_id}`, admin);
        assert.strictEqual(g.status, 200);
        assert.strictEqual(g.body.reajuste.estado, 'concluido');
        assert.strictEqual(g.body.reajuste.corpo_hash, undefined);
        assert.strictEqual((await chamar('get', '/api/cadastro/reajustes/nao-existe', admin)).status, 404);
        assert.strictEqual((await chamar('get', `/api/cadastro/reajustes/${a.body.lote_id}`, financeiroSemTotal)).status, 403);
        await esperar();
        const regs = auditoria('/api/cadastro/reajustes/aplicar', 'admin-a4');
        const intencao = regs.find((d) => d.fase === 'intencao');
        assert.ok(intencao, 'intencao antes');
        assert.deepStrictEqual(intencao.corpo.itens, [{ contrato_id: '101', versao: item.versao, valor_depois: 10990 }]);
        assert.strictEqual(intencao.corpo.regra.tipo, 'preco_do_plano');
    });
});

describe('retomar lote pela porta (revisao 2 do PR #81, item 10)', () => {
    test('sem contrato.financeiro = 403; lote inexistente = 404; concluido = 200 com o relatorio', async () => {
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/rqualquer/retomar', atendente)).status, 403);
        assert.strictEqual((await chamar('post', '/api/cadastro/reajustes/rnaoexiste/retomar', admin)).status, 404);
        const lote = db._docs('cad_reajustes').map(([id]) => id)[0];
        const r = await chamar('post', `/api/cadastro/reajustes/${lote}/retomar`, admin);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.estado, 'concluido');
        const outro = await chamar('post', `/api/cadastro/reajustes/${lote}/retomar`, financeiroSemTotal);
        assert.strictEqual(outro.status, 403);
        assert.strictEqual(outro.body.codigo, 'lote_de_outro_usuario');
    });
});

describe('planos (A4) pela porta', () => {
    test('PUT: atendente = 403; dono muda preco, ve a contagem, auditado como dinheiro; versao velha = 409', async () => {
        assert.strictEqual((await chamar('put', '/api/planos/p1', atendente, { valor_centavos: 11990 })).status, 403);
        const p = await chamar('put', '/api/planos/p1', admin, { valor_centavos: 11990, politica_bloqueio: { dias_aviso: 3, dias_bloqueio: 5 } });
        assert.strictEqual(p.status, 200, JSON.stringify(p.body));
        assert.strictEqual(p.body.contratos_no_plano, 2);
        assert.strictEqual(p.body.preco_mudou.para, 11990);
        assert.strictEqual(db._doc('cad_contratos', '100').valor_centavos, 9990, 'preco novo so vale para contrato novo');
        const v = await chamar('put', '/api/planos/p1', admin, { ativo: true, versao: 1 });
        assert.strictEqual(v.status, 409);
        assert.strictEqual(v.body.codigo, 'versao');
        const bad = await chamar('put', '/api/planos/p1', admin, { politica_bloqueio: { dias_aviso: 9, dias_bloqueio: 5 } });
        assert.strictEqual(bad.status, 400);
        const lista = await chamar('get', '/api/planos?contagem=1', admin);
        assert.strictEqual(lista.body.planos.find((x) => x.id === 'p1').contratos_no_plano, 2);
        await esperar();
        assert.ok(auditoria('/api/planos/:id', 'admin-a4').some((d) => d.fase === 'intencao'));
    });
});

describe('revisao do PR #81: dinheiro escondido de quem nao ve financeiro', () => {
    test('409 versao devolve o atual sem valor para quem nao tem financeiro.ver (item 6)', async () => {
        const r = await chamar('patch', '/api/cadastro/contratos/100', interno, { chave: 'k-ver-0001', versao: 0, observacao: 'x' });
        assert.strictEqual(r.status, 409, JSON.stringify(r.body));
        assert.strictEqual(r.body.codigo, 'versao');
        assert.strictEqual(r.body.atual.status, 'ativo');
        for (const k of ['valor_centavos', 'valor_diferenciado_centavos', 'valores']) assert.strictEqual(r.body.atual[k], undefined, k);
        const d = await chamar('patch', '/api/cadastro/contratos/100', atendente, { chave: 'k-ver-0002', versao: 0, observacao: 'x' });
        assert.strictEqual(d.body.atual.valor_centavos, 9990, 'quem ve financeiro ve o valor');
    });

    test('"Aplicar no SGP" de valor/excecoes sem campos nem descricao para quem nao ve financeiro (item 10)', async () => {
        const lista = (u) => chamar('get', '/api/cadastro/aplicar-sgp', u);
        const ad = (await lista(admin)).body.itens.find((i) => i.tipo === 'valor');
        assert.ok(ad?.campos?.valor_mensal_centavos, 'dono ve o valor');
        const it = (await lista(interno)).body.itens.find((i) => i.tipo === 'valor');
        assert.strictEqual(it.campos, null);
        assert.strictEqual(it.oculto, true);
        assert.ok(!/R\$/.test(it.descricao));
        const c = await chamar('post', `/api/cadastro/aplicar-sgp/${it.id}/concluir`, interno, { estado: 'feita' });
        assert.strictEqual(c.status, 200, JSON.stringify(c.body));
        assert.strictEqual(c.body.item.campos, null);
        const de = await chamar('post', `/api/cadastro/aplicar-sgp/${it.id}/concluir`, interno, { estado: 'feita' });
        assert.strictEqual(de.status, 409);
        assert.strictEqual(de.body.item.campos, null);
    });
});

describe('planos: versao obrigatoria atras da flag (item 11)', () => {
    test('flag desligada (padrao): PUT sem versao passa; ligada: 409 versao_obrigatoria, com a versao passa', async () => {
        delete process.env.PLANOS_VERSAO_OBRIGATORIA;
        assert.strictEqual((await chamar('put', '/api/planos/p1', admin, { nome: 'Fibra 300 B' })).status, 200);
        process.env.PLANOS_VERSAO_OBRIGATORIA = 'true';
        try {
            const r = await chamar('put', '/api/planos/p1', admin, { nome: 'Fibra 300 C' });
            assert.strictEqual(r.status, 409);
            assert.strictEqual(r.body.codigo, 'versao_obrigatoria');
            const v = db._doc('planos', 'p1').versao;
            assert.strictEqual((await chamar('put', '/api/planos/p1', admin, { nome: 'Fibra 300 C', versao: v })).status, 200);
        } finally { delete process.env.PLANOS_VERSAO_OBRIGATORIA; }
    });
});
