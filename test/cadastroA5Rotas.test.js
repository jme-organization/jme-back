// test/cadastroA5Rotas.test.js — rotas da fatia A5 pela porta de verdade
//
// Prova: permissao por papel (documento: lista com clientes.ver, abrir o arquivo
// com cliente.editar; lista negra e remover cliente so acesso total; titular com
// contrato.financeiro; comodato com cliente.editar; ofertados: wizard le, so
// plano.editar muda); POP derivado no servidor (cliente/contrato de outro POP =
// 404); download SO por POST com intencao antes na auditoria (LGPD); o base64
// nunca vai para a auditoria; sem bucket = 503; cliente.remover ativa e nao pedivel.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

function cpf(base9) {
    const d = String(base9).split('').map(Number);
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    d.push(dv(9)); d.push(dv(10));
    return d.join('');
}
const CPF_ANA = cpf('123456789');
const CPF_BIA = cpf('987654321');
const CPF_NEGRO = cpf('222333444');
const END = { cep: '55000000', logradouro: 'Rua A', numero: '1', bairro: 'Centro', cidade: 'Caruaru', uf: 'PE' };

const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    bases: { 1: { nome: 'JME', criado_em: '2026-01-01' } },
    'bases/1/datas_base': { d10: { dia: 10 }, d20: { dia: 20 } },
    planos: { p1: { nome: 'Fibra 300', valor_centavos: 9990, ativo: true } },
    cad_clientes: {
        10: { nome: 'Ana', tipo: 'PF', cpfcnpj: CPF_ANA, origem: 'nosso', versao: 1, contatos: { celulares: ['81999990000'], telefones: [], emails: [] } },
        20: { nome: 'Bia', tipo: 'PF', cpfcnpj: CPF_BIA, origem: 'nosso', versao: 1, contatos: { celulares: ['81977776666'], telefones: [], emails: [] } },
        30: { nome: 'Ouro', tipo: 'PF', origem: 'nosso', versao: 1 },
        40: { nome: 'Vazio', tipo: 'PF', origem: 'nosso', versao: 1 },
    },
    cad_contratos: {
        100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', endereco_instalacao: END },
        200: { cliente_id: '20', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso' },
        300: { cliente_id: '30', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso' },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const { PAPEIS, catalogo } = require('../config/papeis');
const armazenamento = require('../services/armazenamento');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]).toString('base64');
const arm = {
    disponivel: true, urls: [],
    async salvar() {},
    async urlAssinada(c) { arm.urls.push(c); return `https://storage.test/${c}?x=1`; },
    async apagar() {},
};

let silencio, app, atendente, socio, admin, atendOuro, interno, campo;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['cadastro'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-a5', papeis: ['atendente'] });
    socio = await H.gravarUsuario(db, { login: 'socio-a5', papeis: ['socio_pop'] });
    admin = await H.gravarUsuario(db, { login: 'admin-a5', papeis: ['administrador'] });
    atendOuro = await H.gravarUsuario(db, { login: 'atend-ouro-a5', papeis: ['atendente'], pops: ['OURO'] });
    interno = await H.gravarUsuario(db, { login: 'interno-a5', papeis: ['tecnico_interno'] });
    campo = await H.gravarUsuario(db, { login: 'campo-a5', papeis: ['tecnico_campo'] });
});
after(() => { armazenamento._definir(null); silencio.restaurar(); });
beforeEach(() => {
    process.env.CADASTRO_PROPRIO_ENABLED = 'true';
    armazenamento._definir(arm);
});

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = () => new Promise((ok) => setTimeout(ok, 30));
const auditoria = (rota) => db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === rota);

describe('papeis da fatia A5', () => {
    test('cliente.remover ativa, nao pedivel, so dono/administrador', () => {
        const p = catalogo().permissoes.find((x) => x.id === 'cliente.remover');
        assert.strictEqual(p.reservada, null);
        assert.strictEqual(p.pedivel, false);
        for (const [nome, papel] of Object.entries(PAPEIS)) {
            if (papel.permissoes === '*') continue;
            assert.ok(!papel.permissoes.includes('cliente.remover'), nome);
        }
    });
});

describe('documentos', () => {
    let docId;
    test('enviar: atendente envia; socio e tecnico de campo nao; corpo sem arquivo = 400', async () => {
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/documentos', atendente, { chave: 'doc-r-0001', tipo: 'rg' })).status, 400);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/documentos', socio, { chave: 'doc-r-0001', tipo: 'rg', conteudo_base64: PNG })).status, 403);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/documentos', campo, { chave: 'doc-r-0001', tipo: 'rg', conteudo_base64: PNG })).status, 403);
        const r = await chamar('post', '/api/cadastro/clientes/10/documentos', atendente, { chave: 'doc-r-0001', tipo: 'rg', nome_arquivo: 'rg.png', conteudo_base64: PNG });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        docId = r.body.documento.id;
        await esperar();
        const regs = auditoria('/api/cadastro/clientes/:id/documentos');
        assert.ok(regs.length >= 1);
        for (const reg of regs) assert.ok(!JSON.stringify(reg).includes(PNG), 'base64 nunca na auditoria');
        assert.ok(regs.some((x) => x.corpo?.documento?.tipo === 'rg' && x.corpo.documento.tamanho_bytes === 11));
    });

    test('listar: socio ve a lista; baixar so por POST com cliente.editar e intencao antes', async () => {
        const l = await chamar('get', '/api/cadastro/clientes/10/documentos', socio);
        assert.strictEqual(l.status, 200);
        assert.strictEqual(l.body.itens.length, 1);
        assert.strictEqual(l.body.itens[0].caminho, undefined);
        assert.strictEqual((await chamar('post', `/api/cadastro/clientes/10/documentos/${docId}/baixar`, socio)).status, 403);
        const b = await chamar('post', `/api/cadastro/clientes/10/documentos/${docId}/baixar`, interno);
        assert.strictEqual(b.status, 200, JSON.stringify(b.body));
        assert.match(b.body.url, /^https:\/\/storage\.test\//);
        await esperar();
        const regs = auditoria('/api/cadastro/clientes/:id/documentos/:doc/baixar').filter((x) => x.usuario_id === 'interno-a5');
        assert.deepStrictEqual(regs.map((x) => x.fase).sort(), ['intencao', 'resultado']);
        assert.strictEqual(regs[0].alvo.documento, docId);
        assert.strictEqual(regs[0].alvo.cad_cliente, '10');
    });

    test('outro POP = 404; sem bucket = 503', async () => {
        assert.strictEqual((await chamar('get', '/api/cadastro/clientes/10/documentos', atendOuro)).status, 404);
        assert.strictEqual((await chamar('post', `/api/cadastro/clientes/10/documentos/${docId}/baixar`, atendOuro)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/30/documentos', atendOuro, { chave: 'doc-r-0002', tipo: 'foto', conteudo_base64: PNG })).status, 201);
        armazenamento._definir({ disponivel: false });
        const r = await chamar('post', '/api/cadastro/clientes/10/documentos', atendente, { chave: 'doc-r-0003', tipo: 'rg', conteudo_base64: PNG });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.codigo, 'armazenamento_indisponivel');
    });

    test('remover: atendente remove com motivo; baixar depois = 410', async () => {
        const r = await chamar('post', `/api/cadastro/clientes/10/documentos/${docId}/remover`, atendente, { chave: 'rem-r-0001', motivo: 'foto errada' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual((await chamar('post', `/api/cadastro/clientes/10/documentos/${docId}/baixar`, atendente)).status, 410);
    });
});

describe('lista negra', () => {
    test('so acesso total; atendente = 403 sem pedido possivel; /verificar mostra bloqueado sem o motivo', async () => {
        const a = await chamar('post', '/api/cadastro/lista-negra', atendente, { chave: 'ln-r-0001', cpfcnpj: CPF_NEGRO, motivo: 'calote' });
        assert.strictEqual(a.status, 403);
        assert.strictEqual(a.body.pedido_possivel, false);
        assert.strictEqual((await chamar('get', '/api/cadastro/lista-negra', atendente)).status, 403);
        const r = await chamar('post', '/api/cadastro/lista-negra', admin, { chave: 'ln-r-0001', cpfcnpj: CPF_NEGRO, motivo: 'calote' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        const v = await chamar('get', `/api/cadastro/clientes/verificar?doc=${CPF_NEGRO}`, campo);
        assert.strictEqual(v.status, 200);
        assert.strictEqual(v.body.bloqueado, true);
        assert.ok(!JSON.stringify(v.body).includes('calote'));
        const l = await chamar('get', '/api/cadastro/lista-negra', admin);
        assert.deepStrictEqual(l.body.itens.map((x) => x.id), [CPF_NEGRO]);
        await esperar();
        assert.ok(auditoria('/api/cadastro/lista-negra').some((x) => x.fase === 'intencao' && x.corpo.cpfcnpj === CPF_NEGRO));
        const t = await chamar('post', `/api/cadastro/lista-negra/${CPF_NEGRO}/retirar`, admin, { chave: 'ln-r-0002', motivo: 'pagou' });
        assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    });
});

describe('troca de titular', () => {
    test('so contrato.financeiro (atendente pede permissao); dono troca; titular de outro POP = 404', async () => {
        const corpo = { chave: 'tit-r-0001', versao: 1, motivo: 'venda do imovel', novo_titular: { cliente_id: '20' } };
        const a = await chamar('post', '/api/cadastro/contratos/100/titular', atendente, corpo);
        assert.strictEqual(a.status, 403);
        assert.strictEqual(a.body.permissao, 'contrato.financeiro');
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/100/titular', admin, { ...corpo, versao: undefined })).status, 400);
        const s = await chamar('post', '/api/cadastro/contratos/100/titular/simular', admin, corpo);
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        assert.strictEqual(s.body.pode_trocar, true);
        // Alguem do OURO com contrato.financeiro (extra) nao troca contrato do JME, nem aponta titular do JME.
        const ouro = await H.gravarUsuario(db, { login: 'fin-ouro-a5', papeis: ['atendente'], pops: ['OURO'], extras: ['contrato.financeiro'] });
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/100/titular', ouro, corpo)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/300/titular', ouro, { ...corpo, chave: 'tit-r-0002' })).status, 404, 'titular do JME');
        const r = await chamar('post', '/api/cadastro/contratos/100/titular', admin, corpo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(db._doc('cad_contratos', '100').cliente_id, '20');
        await esperar();
        const regs = auditoria('/api/cadastro/contratos/:id/titular').filter((x) => x.usuario_id === 'admin-a5' && x.status_http !== 400);
        assert.ok(regs.some((x) => x.fase === 'intencao' && x.corpo.titular.destino.cliente_id === '20'));
    });
});

describe('comodato', () => {
    test('atendente registra, recolhe e devolve; socio so le; valor some sem financeiro.ver', async () => {
        assert.strictEqual((await chamar('post', '/api/cadastro/contratos/200/comodato', socio, { chave: 'cmd-r-0001', tipo: 'onu', serial: 'HWTC0001' })).status, 403);
        const r = await chamar('post', '/api/cadastro/contratos/200/comodato', interno, { chave: 'cmd-r-0001', tipo: 'onu', serial: 'HWTC0001', valor_reposicao_centavos: 20000 });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.item.valor_reposicao_centavos, undefined, 'tecnico interno nao ve valor');
        const l = await chamar('get', '/api/cadastro/contratos/200/comodato', socio);
        assert.strictEqual(l.body.itens[0].valor_reposicao_centavos, 20000, 'socio tem financeiro.ver');
        const id = r.body.item.id;
        const rec = await chamar('post', `/api/cadastro/contratos/200/comodato/${id}/recolher`, atendente, { chave: 'cmd-r-0002', versao: 1 });
        assert.strictEqual(rec.status, 200, JSON.stringify(rec.body));
        const dev = await chamar('post', `/api/cadastro/contratos/200/comodato/${id}/devolver`, atendente, { chave: 'cmd-r-0003', versao: 2 });
        assert.strictEqual(dev.status, 200, JSON.stringify(dev.body));
        assert.strictEqual((await chamar('get', '/api/cadastro/contratos/200/comodato', atendOuro)).status, 404);
    });
});

describe('revisao do PR #83 (rotas)', () => {
    test('item 2: previa do cancelamento sem financeiro.ver nao mostra o valor de reposicao do comodato', async () => {
        const r = await chamar('post', '/api/cadastro/contratos/300/comodato', admin, { chave: 'cmd-rv-0001', tipo: 'onu', serial: 'HWTC0300', valor_reposicao_centavos: 31000 });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        const sem = await H.gravarUsuario(db, { login: 'cancel-sem-fin', papeis: ['tecnico_interno'], extras: ['contrato.cancelar'] });
        const s = await chamar('post', '/api/cadastro/contratos/300/cancelar/simular', sem);
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        assert.strictEqual(s.body.comodato[0].serial, 'HWTC0300');
        assert.strictEqual(s.body.comodato[0].valor_reposicao_centavos, undefined);
        const com = await chamar('post', '/api/cadastro/contratos/300/cancelar/simular', admin);
        assert.strictEqual(com.body.comodato[0].valor_reposicao_centavos, 31000);
    });

    test('item 3: alvo da auditoria da lista negra com o documento normalizado', async () => {
        const doc = cpf('444555666');
        const formatado = `${doc.slice(0, 3)}.${doc.slice(3, 6)}.${doc.slice(6, 9)}-${doc.slice(9)}`;
        const r = await chamar('post', '/api/cadastro/lista-negra', admin, { chave: 'ln-rv-0001', cpfcnpj: formatado, motivo: 'calote' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        await esperar();
        const regs = auditoria('/api/cadastro/lista-negra').filter((x) => x.corpo?.chave === 'ln-rv-0001' || x.alvo?.documento === doc);
        assert.ok(regs.length >= 1);
        for (const x of regs) assert.strictEqual(x.alvo.documento, doc);
    });

    test('item 4: cliente.remover por extra sem acesso total = 403 lista_negra_requer_acesso_total', async () => {
        const u = await H.gravarUsuario(db, { login: 'extra-remover', papeis: ['atendente'], extras: ['cliente.remover'] });
        for (const [m, c, corpo] of [
            ['get', '/api/cadastro/lista-negra', {}],
            ['post', '/api/cadastro/lista-negra', { chave: 'ln-rv-0002', cpfcnpj: CPF_ANA, motivo: 'x x x' }],
            ['post', `/api/cadastro/lista-negra/${CPF_NEGRO}/retirar`, { chave: 'ln-rv-0003', motivo: 'x x x' }],
        ]) {
            const r = await chamar(m, c, u, corpo);
            assert.strictEqual(r.status, 403, c);
            assert.strictEqual(r.body.codigo, 'lista_negra_requer_acesso_total', c);
        }
        assert.strictEqual(db._doc('cad_lista_negra', CPF_ANA), undefined);
    });
});

describe('revisao 2 do PR #83 (rotas)', () => {
    test('item 1: upload com corpo acima de 7 MB = 413 antes de chegar no handler', async () => {
        const grande = 'A'.repeat(7.5 * 1024 * 1024);
        const r = await chamar('post', '/api/cadastro/clientes/10/documentos', admin, { chave: 'doc-rv2-r01', tipo: 'rg', conteudo_base64: grande });
        assert.strictEqual(r.status, 413);
        assert.ok(!JSON.stringify(r.body).includes('AAAA'));
    });

    test('item 7: titular pessoa nova pede tambem cliente.cadastrar; pessoa existente nao', async () => {
        const u = await H.gravarUsuario(db, { login: 'fin-sem-cad', papeis: ['atendente'], extras: ['contrato.financeiro'] });
        const novo = { chave: 'tit-rv2-r01', versao: 1, motivo: 'venda', novo_titular: { quem: { nome: 'Pessoa Nova', cpfcnpj: cpf('121212121'), celulares: ['81912345678'] } } };
        for (const c of ['/api/cadastro/contratos/200/titular/simular', '/api/cadastro/contratos/200/titular']) {
            const r = await chamar('post', c, u, novo);
            assert.strictEqual(r.status, 403, c);
            assert.strictEqual(r.body.permissao, 'cliente.cadastrar');
        }
        const ex = await chamar('post', '/api/cadastro/contratos/200/titular/simular', u, { ...novo, novo_titular: { cliente_id: '40' } });
        assert.strictEqual(ex.status, 200, JSON.stringify(ex.body));
        const ok = await chamar('post', '/api/cadastro/contratos/200/titular/simular', admin, novo);
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.pode_trocar, true, JSON.stringify(ok.body));
    });
});

describe('remover cliente', () => {
    test('atendente = 403 sem pedido; administrador remove cliente vazio com confirmacao', async () => {
        const corpo = { chave: 'rmv-r-0001', confirmacao: '40', motivo: 'cadastro duplicado' };
        const a = await chamar('post', '/api/cadastro/clientes/40/remover', atendente, corpo);
        assert.strictEqual(a.status, 403);
        assert.strictEqual(a.body.pedido_possivel, false);
        const s = await chamar('post', '/api/cadastro/clientes/40/remover/simular', admin);
        assert.strictEqual(s.body.pode_remover, true);
        const r = await chamar('post', '/api/cadastro/clientes/40/remover', admin, corpo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(db._doc('cad_clientes', '40').removido);
        await esperar();
        const regs = auditoria('/api/cadastro/clientes/:id/remover');
        assert.ok(regs.some((x) => x.fase === 'intencao' && x.corpo.motivo === 'cadastro duplicado'));
    });
});

describe('vencimentos e fidelidades oferecidos', () => {
    test('tecnico de campo le; so plano.editar muda; multa some sem financeiro.ver', async () => {
        assert.strictEqual((await chamar('get', '/api/cadastro/vencimentos', campo)).status, 200);
        assert.strictEqual((await chamar('put', '/api/cadastro/vencimentos', atendente, { chave: 'venc-r-001', dias: [10] })).status, 403);
        const v = await chamar('put', '/api/cadastro/vencimentos', admin, { chave: 'venc-r-001', dias: [10, 20] });
        assert.strictEqual(v.status, 200, JSON.stringify(v.body));
        const f = await chamar('post', '/api/cadastro/fidelidades', admin, { chave: 'fid-r-0001', nome: '12 meses', meses: 12, multa_centavos: 30000 });
        assert.strictEqual(f.status, 201, JSON.stringify(f.body));
        const lc = await chamar('get', '/api/cadastro/fidelidades', campo);
        assert.strictEqual(lc.body.itens[0].meses, 12);
        assert.strictEqual(lc.body.itens[0].multa_centavos, undefined);
        const la = await chamar('get', '/api/cadastro/fidelidades', admin);
        assert.strictEqual(la.body.itens[0].multa_centavos, 30000);
        const e = await chamar('put', `/api/cadastro/fidelidades/${f.body.fidelidade.id}`, admin, { chave: 'fid-r-0002', ativo: false });
        assert.strictEqual(e.status, 400, 'versao obrigatoria na porta');
    });
});
