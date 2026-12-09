// test/auditoria.test.js — auditoria so-acrescenta (plano acesso-e-auditoria, C0/C2)
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    clientes: { 55: { nome: 'Cliente', status: 'pendente' } },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const H = require('./helpers/acessoApp');
const auditoria = require('../services/auditoria');

let silencio, app, chamadasHandler;
before(() => {
    silencio = capturarConsole();
    chamadasHandler = [];
    app = H.montarApp(db, {
        reais: ['usuarios'],
        handlers: {
            // baixa "de verdade" no banco falso, para o antes/depois mudar
            'post /api/clientes/:clienteId/historico/:ref/pagar': async (req, res) => {
                chamadasHandler.push('pagar');
                await db.collection('clientes').doc(req.params.clienteId).update({ status: 'pago' });
                await db.collection('clientes').doc(req.params.clienteId).collection('historico_pagamentos')
                    .doc(req.params.ref).set({ status: 'pago', forma_pagamento: 'Dinheiro' });
                res.json({ ok: true });
            },
            'post /api/fttx/operacao': (req, res) => {
                chamadasHandler.push('operacao');
                res.status(202).json({ ok: true, job: { id: 'job-123' } });
            },
        },
    });
});
after(() => silencio.restaurar());
beforeEach(() => { delete process.env.AUDITORIA_ATIVA; });

const todos = () => db._docs('auditoria').map(([id, d]) => ({ id, ...d }));
const esperar = () => new Promise((ok) => setTimeout(ok, 30));

describe('registro', () => {
    test('saneia senha/token/segredos e corta em ~2 KB', async () => {
        const id = await auditoria.registrar(db, {
            acao: 'teste', corpo: { senha: 'abc', pppoeSenha: 'x', token: 't', aninhado: { client_secret: 's', ok: 1 }, texto: 'a'.repeat(3000) },
        });
        const d = db._doc('auditoria', id);
        const json = JSON.stringify(d);
        for (const segredo of ['"abc"', '"t"', '"s"']) assert.ok(!json.includes(segredo), segredo);
        assert.ok(json.length < 4000);
        const pequeno = auditoria.sanear({ senha: 'x', nome: 'y', lista: [{ token: 'z' }] });
        assert.deepStrictEqual(pequeno, { senha: '[omitido]', nome: 'y', lista: [{ token: '[omitido]' }] });
    });

    test('AUDITORIA_ATIVA=false nao grava', async () => {
        process.env.AUDITORIA_ATIVA = 'false';
        const antes = todos().length;
        assert.strictEqual(await auditoria.registrar(db, { acao: 'x' }), null);
        await H.req(app, 'post', '/api/clientes').set('Authorization', `Bearer ${H.tokenLegado()}`).send({});
        await esperar();
        assert.strictEqual(todos().length, antes);
    });

    test('nenhum codigo do repo faz update/set/delete na colecao auditoria', () => {
        const raiz = path.join(__dirname, '..');
        const achados = [];
        const varrer = (dir) => {
            for (const nome of fs.readdirSync(dir)) {
                if (['node_modules', '.git', 'test', 'docs', 'coverage'].includes(nome)) continue;
                const p = path.join(dir, nome);
                const st = fs.statSync(p);
                if (st.isDirectory()) varrer(p);
                else if (nome.endsWith('.js')) {
                    const t = fs.readFileSync(p, 'utf8');
                    if (/collection\(\s*['"`]auditoria['"`]\s*\)[\s\S]{0,200}?\.(update|set|delete)\(/.test(t)) achados.push(p);
                    if (/\bCOLECAO\b[\s\S]{0,80}?\.(update|set|delete)\(/.test(t) && p.endsWith(path.join('services', 'auditoria.js'))) achados.push(p);
                }
            }
        };
        varrer(raiz);
        assert.deepStrictEqual(achados, []);
        const fonte = fs.readFileSync(path.join(raiz, 'services', 'auditoria.js'), 'utf8');
        // (o unico .update( permitido e o do hash sha256, que nao toca o banco)
        const semHash = fonte.replace(/createHash\('sha256'\)\.update\(/g, '');
        assert.doesNotMatch(semHash, /\.(update|set|delete)\(/, 'services/auditoria.js so usa add()');
    });
});

describe('escrita pela porta', () => {
    test('rede: intencao ANTES e resultado DEPOIS, mesma correlacao, com o job', async () => {
        const antes = todos().length;
        const r = await H.req(app, 'post', '/api/fttx/operacao')
            .set('Authorization', `Bearer ${H.tokenLegado()}`).send({ comando: 'resetar', onuId: 7, phyAddr: 'HWTC1234' });
        assert.strictEqual(r.status, 202);
        await esperar();
        const novos = todos().slice(antes).filter((d) => d.caminho === '/api/fttx/operacao');
        const intencao = novos.find((d) => d.fase === 'intencao');
        const resultado = novos.find((d) => d.fase === 'resultado');
        assert.ok(intencao && resultado, JSON.stringify(novos));
        assert.strictEqual(intencao.correlacao, resultado.correlacao);
        assert.ok(intencao.quando <= resultado.quando);
        assert.strictEqual(resultado.acao, 'rede.reset_onu');
        assert.strictEqual(resultado.resposta.job, 'job-123');
        assert.strictEqual(resultado.status_http, 202);
        assert.deepStrictEqual(intencao.alvo, { onu: 7, serial: 'HWTC1234', comando: 'resetar', contrato_id: null });
        assert.strictEqual(intencao.legado, true);
    });

    test('dinheiro: antes/depois do cliente e do mes, com nome e IP', async () => {
        const u = await H.gravarUsuario(db, { login: 'receb-aud', nome: 'Rita', papeis: ['recebedor'] });
        const antes = todos().length;
        const ref = H.refCiclo();   // ciclo atual: baixa do dia, dentro do limite 0
        const r = await H.req(app, 'post', `/api/clientes/55/historico/${ref}/pagar`)
            .set('Authorization', `Bearer ${H.tokenPessoa(u)}`).set('X-Forwarded-For', '203.0.113.50').send({ forma_pagamento: 'Dinheiro' });
        assert.strictEqual(r.status, 200);
        await esperar();
        const res = todos().slice(antes).find((d) => d.fase === 'resultado');
        assert.strictEqual(res.nome, 'Rita');
        assert.strictEqual(res.usuario_id, 'receb-aud');
        assert.strictEqual(res.ip, '203.0.113.50');
        assert.strictEqual(res.antes['clientes/55'].status, 'pendente');
        assert.strictEqual(res.antes[`clientes/55/historico_pagamentos/${ref}`], null);
        assert.strictEqual(res.depois['clientes/55'].status, 'pago');
        assert.strictEqual(res.depois[`clientes/55/historico_pagamentos/${ref}`].status, 'pago');
        assert.deepStrictEqual(res.alvo, { cliente_id: '55', contrato_id: null }, 'sem sgp_contrato no cliente: contrato_id null');
    });

    test('sem o registro de intencao a acao de dinheiro/rede NAO roda (503)', async () => {
        const original = db.collection;
        db.collection = (nome) => {
            const c = original(nome);
            if (nome !== 'auditoria') return c;
            return { ...c, add: async () => { throw new Error('firestore fora'); } };
        };
        chamadasHandler.length = 0;
        try {
            const r = await H.req(app, 'post', '/api/fttx/operacao').set('Authorization', `Bearer ${H.tokenLegado()}`).send({ comando: 'resetar' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.codigo, 'auditoria_indisponivel');
            assert.deepStrictEqual(chamadasHandler, []);
            // escrita comum segue (o registro generico falha com alerta, sem travar)
            const c = await H.req(app, 'post', '/api/clientes').set('Authorization', `Bearer ${H.tokenLegado()}`).send({});
            assert.strictEqual(c.status, 200);
        } finally { db.collection = original; }
        await esperar();
    });

    test('registro generico de escrita nao contem a senha do corpo', async () => {
        const antes = todos().length;
        const r = await H.req(app, 'post', '/api/usuarios').set('Authorization', `Bearer ${H.tokenLegado()}`)
            .send({ login: 'aud-senha', nome: 'X', papel: 'recebedor', senha: 'SenhaSecreta#987' });
        assert.strictEqual(r.status, 201);
        await esperar();
        const novos = todos().slice(antes);
        assert.ok(novos.some((d) => d.caminho === '/api/usuarios' && d.fase === 'escrita'));
        assert.ok(!JSON.stringify(novos).includes('SenhaSecreta#987'));
        assert.ok(!JSON.stringify(novos).includes(r.body.usuario?.senha_hash || 'scrypt$'), 'nem o hash');
    });

    test('tentativa barrada numa escrita entra como negado', async () => {
        const u = await H.gravarUsuario(db, { login: 'socio-aud', papeis: ['socio_pop'] });
        const antes = todos().length;
        const r = await H.req(app, 'post', '/api/efi/carne').set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send({});
        assert.strictEqual(r.status, 403);
        await esperar();
        const neg = todos().slice(antes).find((d) => d.fase === 'negado');
        assert.ok(neg);
        assert.strictEqual(neg.usuario_id, 'socio-aud');
        assert.strictEqual(neg.motivo, 'precisa_permissao');
        assert.strictEqual(neg.acao, 'carne.emitir');
    });
});

describe('copia diaria (JSONL com hash encadeado)', () => {
    test('o arquivo do dia carrega o sha256 do anterior', async () => {
        const local = criarFirestoreFalso({
            auditoria: {
                a: { quando: '2026-12-01T10:00:00.000Z', acao: 'x' },
                b: { quando: '2026-12-02T11:00:00.000Z', acao: 'y' },
                c: { quando: '2026-12-02T12:00:00.000Z', acao: 'z' },
            },
        });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aud-'));
        try {
            const d1 = await auditoria.exportarDia(local, '2026-12-01', dir);
            assert.strictEqual(d1.registros, 1);
            assert.strictEqual(d1.anterior_sha256, null);
            const d2 = await auditoria.exportarDia(local, '2026-12-02', dir);
            assert.strictEqual(d2.registros, 2);
            const cab = JSON.parse(fs.readFileSync(d2.arquivo, 'utf8').split('\n')[0]);
            assert.strictEqual(cab.anterior, '2026-12-01.jsonl');
            assert.strictEqual(cab.anterior_sha256, auditoria.sha256(fs.readFileSync(d1.arquivo)));
            assert.strictEqual(cab.anterior_sha256, d1.sha256);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});

describe('leitura', () => {
    test('GET /api/auditoria: um filtro por vez; usuario com POP restrito so ve os POPs dele', async () => {
        const app2 = H.montarApp(db, { reais: ['auditoria'] });
        await auditoria.registrar(db, { acao: 'a', pop: 'OURO', usuario_id: 'u1' });
        await auditoria.registrar(db, { acao: 'b', pop: 'JME', usuario_id: 'u1' });
        const legado = await H.req(app2, 'get', '/api/auditoria?usuario_id=u1').set('Authorization', `Bearer ${H.tokenLegado()}`);
        assert.strictEqual(legado.status, 200);
        assert.strictEqual(legado.body.itens.length, 2);
        const dois = await H.req(app2, 'get', '/api/auditoria?usuario_id=u1&pop=JME').set('Authorization', `Bearer ${H.tokenLegado()}`);
        assert.strictEqual(dois.status, 400);
        // socio_pop nao traz auditoria.ver (decisao do dono): concedida avulsa.
        const u = await H.gravarUsuario(db, { login: 'aud-ouro', papeis: ['socio_pop'], extras: ['auditoria.ver'], pops: ['OURO'] });
        const r = await H.req(app2, 'get', '/api/auditoria?usuario_id=u1').set('Authorization', `Bearer ${H.tokenPessoa(u)}`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.itens.map((i) => i.pop), ['OURO']);
        const exp = await H.req(app2, 'get', '/api/auditoria/exportar?dia=2026-12-01').set('Authorization', `Bearer ${H.tokenPessoa(u)}`);
        assert.strictEqual(exp.status, 403, 'exportar exige ver_tudo');
    });
});
