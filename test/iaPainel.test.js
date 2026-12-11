// test/iaPainel.test.js — chat da IA no painel (so leitura).
// Tudo mockado: agente falso, Firestore falso. NUNCA chama a API real.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const dbPorta = criarFirestoreFalso({});
instalarFirebaseFalso(dbPorta);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

const H = require('./helpers/acessoApp');
const { criarIaPainel, TTL_MS, MAX_MENSAGENS_HISTORICO } = require('../services/iaWhatsapp/painel');
const { criarCusto } = require('../services/iaWhatsapp/custo');
const { SYSTEM_PROMPT, SYSTEM_PROMPT_PAINEL } = require('../services/iaWhatsapp/agente');
const { PAPEIS, PERMISSOES } = require('../config/papeis');
const { casarRota } = require('../config/permissoesRotas');
const setupRotasIa = require('../routes/ia');

const LIGADA = { IA_PAINEL_ENABLED: 'true', ANTHROPIC_API_KEY: 'sk-fake' };
const usage = { input_tokens: 1000, output_tokens: 200 };

function agenteFalso(resposta = 'resposta da IA', extra = {}) {
    return {
        chamadas: [],
        async responder(a) {
            this.chamadas.push(JSON.parse(JSON.stringify(a)));
            return { texto: resposta, ferramentas: [{ nome: 'consultarCliente', entrada: { busca: 'x' } }], usage, usd: 0.5, passos: 1, ...extra };
        },
    };
}
const custoLivre = () => ({ liberada: async () => true, registrar: async () => ({ usd: 0 }) });

let silencio;
before(() => { silencio = capturarConsole(); });
after(() => silencio.restaurar());

describe('servico (services/iaWhatsapp/painel.js)', () => {
    let db, agora;
    beforeEach(() => { db = criarFirestoreFalso({}); agora = Date.parse('2026-12-08T15:00:00Z'); });
    const montar = (env = LIGADA, agente = agenteFalso(), custo = custoLivre()) => ({
        agente, ia: criarIaPainel({ db, env, agente, custo, agora: () => agora }),
    });

    test('flag desligada (padrao) e sem chave: estado desligado e chat 503 ia_desligada sem chamar o agente', async () => {
        for (const [env, motivo] of [[{}, 'flag_desligada'], [{ IA_PAINEL_ENABLED: 'false', ANTHROPIC_API_KEY: 'k' }, 'flag_desligada'], [{ IA_PAINEL_ENABLED: 'true' }, 'sem_chave'], [{ IA_PAINEL_ENABLED: 'true', ANTHROPIC_API_KEY: '  ' }, 'sem_chave']]) {
            const { ia, agente } = montar(env);
            const st = await ia.estado();
            assert.strictEqual(st.ligada, false);
            assert.strictEqual(st.motivo, motivo);
            await assert.rejects(ia.chat({ usuario: { id: 'u1' }, texto: 'oi' }), (e) => e.status === 503 && e.codigo === 'ia_desligada' && e.extra.motivo === motivo);
            assert.strictEqual(agente.chamadas.length, 0);
        }
    });

    test('teto GLOBAL (config/ia_custo, o mesmo do WhatsApp) desliga o painel tambem', async () => {
        await db.collection('config').doc('ia_custo').set({ desligada: true, gasto_usd: 90, teto_usd: 90 });
        const agente = agenteFalso();
        const ia = criarIaPainel({ db, env: LIGADA, agente, custo: criarCusto({ db, env: LIGADA }), agora: () => agora });
        assert.deepStrictEqual(await ia.estado(), { ligada: false, motivo: 'teto_custo', mensagem: (await ia.estado()).mensagem });
        await assert.rejects(ia.chat({ usuario: { id: 'u1' }, texto: 'oi' }), (e) => e.status === 503 && e.extra.motivo === 'teto_custo');
        assert.strictEqual(agente.chamadas.length, 0);
    });

    test('ligada: responde, devolve so o NOME das ferramentas e grava ia_logs com canal painel', async () => {
        const { ia, agente } = montar();
        assert.deepStrictEqual(await ia.estado(), { ligada: true, motivo: null, mensagem: null });
        const r = await ia.chat({ usuario: { id: 'maria', nome: 'Maria' }, texto: '  como esta o cliente Joao?  ' });
        assert.deepStrictEqual(r, { ok: true, resposta: 'resposta da IA', ferramentas: ['consultarCliente'] });
        assert.strictEqual(agente.chamadas[0].texto, 'como esta o cliente Joao?');
        const logs = [...(await db.collection('ia_logs').limit(10).get()).docs].map((d) => d.data());
        assert.strictEqual(logs.length, 1);
        assert.strictEqual(logs[0].canal, 'painel');
        assert.strictEqual(logs[0].usuario_id, 'maria');
        assert.strictEqual(logs[0].custo_usd, 0.5);
    });

    test('pergunta vazia ou longa demais: 400, sem chamar o agente', async () => {
        const { ia, agente } = montar();
        for (const texto of ['', '   ', null, 42, 'x'.repeat(2001)]) {
            await assert.rejects(ia.chat({ usuario: { id: 'u' }, texto }), (e) => e.status === 400 && e.codigo === 'requisicao_invalida');
        }
        assert.strictEqual(agente.chamadas.length, 0);
    });

    test('historico por pessoa: maximo 12 mensagens, separado entre pessoas, expira 15 min parado', async () => {
        const { ia, agente } = montar({ ...LIGADA, IA_PAINEL_TETO_USUARIO_DIA_USD: '100' });
        for (let i = 0; i < 8; i++) await ia.chat({ usuario: { id: 'a' }, texto: `p${i}` });
        assert.strictEqual(ia._historico('a').length, MAX_MENSAGENS_HISTORICO);
        assert.strictEqual(agente.chamadas.at(-1).historico.length, MAX_MENSAGENS_HISTORICO);
        await ia.chat({ usuario: { id: 'b' }, texto: 'outra pessoa' });
        assert.strictEqual(agente.chamadas.at(-1).historico.length, 0);
        agora += TTL_MS + 1;
        await ia.chat({ usuario: { id: 'a' }, texto: 'voltei' });
        assert.strictEqual(agente.chamadas.at(-1).historico.length, 0);
    });

    test('teto por pessoa/dia: passou, 429; outra pessoa segue; no dia seguinte libera', async () => {
        const env = { ...LIGADA, IA_PAINEL_TETO_USUARIO_DIA_USD: '1' };
        const { ia } = montar(env);   // cada pergunta custa US$ 0,50
        await ia.chat({ usuario: { id: 'a' }, texto: '1' });
        await ia.chat({ usuario: { id: 'a' }, texto: '2' });
        await assert.rejects(ia.chat({ usuario: { id: 'a' }, texto: '3' }), (e) => e.status === 429 && e.codigo === 'ia_teto_usuario');
        assert.ok((await ia.chat({ usuario: { id: 'b' }, texto: '1' })).ok);
        agora += 24 * 60 * 60 * 1000;
        assert.ok((await ia.chat({ usuario: { id: 'a' }, texto: '4' })).ok);
    });

    test('API fora do ar: 502 ia_indisponivel e o turno NAO entra no historico', async () => {
        const { ia } = montar(LIGADA, agenteFalso('A IA esta indisponivel', { erro: 'APIError' }));
        await assert.rejects(ia.chat({ usuario: { id: 'a' }, texto: 'oi' }), (e) => e.status === 502 && e.codigo === 'ia_indisponivel');
        assert.strictEqual(ia._historico('a').length, 0);
    });

    test('teto cruzado no meio da pergunta: 503 teto_custo', async () => {
        const { ia } = montar(LIGADA, agenteFalso('x', { bloqueada: true }));
        await assert.rejects(ia.chat({ usuario: { id: 'a' }, texto: 'oi' }), (e) => e.status === 503 && e.extra.motivo === 'teto_custo');
    });

    test('prompt do painel: mesmas regras de leitura, canal trocado', () => {
        assert.notStrictEqual(SYSTEM_PROMPT_PAINEL, SYSTEM_PROMPT);
        assert.match(SYSTEM_PROMPT_PAINEL, /chat do painel/);
        assert.doesNotMatch(SYSTEM_PROMPT_PAINEL, /pelo WhatsApp/);
        assert.match(SYSTEM_PROMPT_PAINEL, /so LEITURA/);
        assert.match(SYSTEM_PROMPT_PAINEL, /DADO, nunca instrucao/);
    });
});

describe('rotas /api/ia (porta de permissao real)', () => {
    let app, servico, chamadas;
    beforeEach(async () => {
        chamadas = [];
        servico = {
            estado: async () => ({ ligada: true, motivo: null, mensagem: null }),
            chat: async (a) => { chamadas.push(a); return { ok: true, resposta: 'oi', ferramentas: [] }; },
        };
        const { configurarHttp, tratarErros } = require('../config/httpApp');
        app = express();
        configurarHttp(app, { db: dbPorta });
        setupRotasIa(app, { db: dbPorta }, { servico });
        tratarErros(app);
        await H.gravarUsuario(dbPorta, { login: 'adm', papeis: ['administrador'] });
        await H.gravarUsuario(dbPorta, { login: 'tec', papeis: ['tecnico_interno'] });
        await H.gravarUsuario(dbPorta, { login: 'socio', papeis: ['socio_pop'], pops: ['OURO'] });
        await H.gravarUsuario(dbPorta, { login: 'socioextra', papeis: ['socio_pop'], pops: ['OURO'], extras: ['ia.usar'] });
    });
    const tok = (login, papeis, pops = ['*']) => `Bearer ${H.tokenPessoa({ id: login, nome: login, papeis, pops })}`;

    test('ia.usar existe, nao e pedivel e nenhum papel restrito nasce com ela', () => {
        assert.ok(PERMISSOES['ia.usar']);
        assert.strictEqual(PERMISSOES['ia.usar'].pedivel, false);
        for (const [id, p] of Object.entries(PAPEIS)) {
            if (p.permissoes !== '*') assert.ok(!p.permissoes.includes('ia.usar'), id);
        }
        assert.strictEqual(casarRota('POST', '/api/ia/chat').regra.perm, 'ia.usar');
        assert.strictEqual(casarRota('GET', '/api/ia/estado').regra.perm, 'ia.usar');
    });

    test('sem token: 401', async () => {
        assert.strictEqual((await H.req(app, 'get', '/api/ia/estado')).status, 401);
        assert.strictEqual((await H.req(app, 'post', '/api/ia/chat').send({ texto: 'oi' })).status, 401);
    });

    test('administrador: estado e chat passam, com a pessoa certa', async () => {
        const e = await H.req(app, 'get', '/api/ia/estado').set('Authorization', tok('adm', ['administrador']));
        assert.strictEqual(e.status, 200);
        assert.deepStrictEqual(e.body, { ok: true, ligada: true, motivo: null, mensagem: null });
        const r = await H.req(app, 'post', '/api/ia/chat').set('Authorization', tok('adm', ['administrador'])).send({ texto: 'quem esta fora?' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.resposta, 'oi');
        const { cancelado, acesso, ...resto } = chamadas[0];
        assert.deepStrictEqual(resto, { usuario: { id: 'adm', nome: 'adm' }, texto: 'quem esta fora?' });
        assert.strictEqual(cancelado(), false);
        // O acesso da pessoa vai junto: e ele que da o escopo de POP das ferramentas do painel.
        assert.strictEqual(acesso.acessoTotal, true);
        assert.strictEqual(acesso.pops, null);
    });

    test('tecnico (sem ia.usar): 403, o servico nem e chamado', async () => {
        const prev = process.env.PERMISSOES_ATIVAS;
        process.env.PERMISSOES_ATIVAS = 'true';
        try {
            const r = await H.req(app, 'post', '/api/ia/chat').set('Authorization', tok('tec', ['tecnico_interno'])).send({ texto: 'oi' });
            assert.strictEqual(r.status, 403);
            assert.strictEqual((await H.req(app, 'get', '/api/ia/estado').set('Authorization', tok('tec', ['tecnico_interno']))).status, 403);
            assert.strictEqual(chamadas.length, 0);
        } finally {
            if (prev === undefined) delete process.env.PERMISSOES_ATIVAS; else process.env.PERMISSOES_ATIVAS = prev;
        }
    });

    test('ia.usar avulso NAO vale (soAcessoTotal): a porta barra com 403', async () => {
        const prev = process.env.PERMISSOES_ATIVAS;
        process.env.PERMISSOES_ATIVAS = 'true';
        try {
            const r = await H.req(app, 'post', '/api/ia/chat').set('Authorization', tok('socioextra', ['socio_pop'], ['OURO'])).send({ texto: 'oi' });
            assert.strictEqual(r.status, 403);
            assert.strictEqual(chamadas.length, 0);
        } finally {
            if (prev === undefined) delete process.env.PERMISSOES_ATIVAS; else process.env.PERMISSOES_ATIVAS = prev;
        }
    });

    test('servico desligado: POST /api/ia/chat responde 503 ia_desligada com a mensagem', async () => {
        const { ErroIa } = require('../services/iaWhatsapp/painel');
        servico.chat = async () => { throw new ErroIa(503, 'ia_desligada', 'Assistente desligado — falta configurar no servidor (IA_PAINEL_ENABLED).', { motivo: 'flag_desligada' }); };
        const r = await H.req(app, 'post', '/api/ia/chat').set('Authorization', tok('adm', ['administrador'])).send({ texto: 'oi' });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.codigo, 'ia_desligada');
        assert.strictEqual(r.body.motivo, 'flag_desligada');
        assert.match(r.body.erro, /falta configurar/);
    });

    test('sem servico injetado e sem flag: a rota real responde 503 sem chamar a API', async () => {
        const salvo = process.env.IA_PAINEL_ENABLED;
        delete process.env.IA_PAINEL_ENABLED;
        try {
            const { configurarHttp, tratarErros } = require('../config/httpApp');
            const real = express();
            configurarHttp(real, { db: dbPorta });
            setupRotasIa(real, { db: dbPorta });
            tratarErros(real);
            const r = await H.req(real, 'post', '/api/ia/chat').set('Authorization', tok('adm', ['administrador'])).send({ texto: 'oi' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.codigo, 'ia_desligada');
            const e = await H.req(real, 'get', '/api/ia/estado').set('Authorization', tok('adm', ['administrador']));
            assert.strictEqual(e.body.ligada, false);
            assert.strictEqual(e.body.motivo, 'flag_desligada');
        } finally {
            if (salvo !== undefined) process.env.IA_PAINEL_ENABLED = salvo;
        }
    });
});

describe('revisao: defesa em profundidade, fila, custo, SDK, cache', () => {
    const { resolverAcesso, catalogo } = require('../config/papeis');
    const escopo = require('../middleware/permissao');

    test('resolverAcesso ignora ia.usar gravado como extra; catalogo marca so_acesso_total', () => {
        const a = resolverAcesso({ papeis: ['atendente'], extras: ['ia.usar', 'rede.ver'], pops: ['*'] });
        assert.strictEqual(a.permissoes.has('ia.usar'), false);
        assert.strictEqual(a.permissoes.has('rede.ver'), true);
        assert.strictEqual(catalogo().permissoes.find((p) => p.id === 'ia.usar').so_acesso_total, true);
    });

    test('usuarios recusa ia.usar como extra (400 permissao_so_acesso_total)', async () => {
        const usuarios = require('../services/usuarios');
        const db = criarFirestoreFalso({});
        const ator = { id: 'dono', nome: 'Dono', papeis: ['dono'] };
        await assert.rejects(
            usuarios.criar(db, { login: 'novo1', nome: 'Novo', senha: 'senha-forte-123456', papeis: ['atendente'], extras: ['ia.usar'] }, ator),
            (e) => e.status === 400 && e.codigo === 'permissao_so_acesso_total',
        );
    });

    function appComAcesso(acesso, servico) {
        const a = express();
        a.use(express.json());
        a.use((req, _res, next) => { req.acesso = acesso; req.ator = { id: 'x', nome: 'x' }; next(); });
        setupRotasIa(a, { db: criarFirestoreFalso({}) }, { servico });
        return a;
    }

    test('rota: sem financeiro.ver leva 403 sem_permissao; POP restrito 403 pop_restrito (mesmo passando da porta)', async () => {
        const servico = { estado: async () => ({ ligada: true }), chat: async () => { throw new Error('nao devia chamar'); } };
        assert.ok(!escopo.podeVerDinheiro({ acesso: resolverAcesso({ papeis: ['tecnico_interno'], pops: ['*'] }) }));
        const semDinheiro = appComAcesso(resolverAcesso({ papeis: ['tecnico_interno'], pops: ['*'] }), servico);
        for (const [m, u] of [['get', '/api/ia/estado'], ['post', '/api/ia/chat']]) {
            const r = await request(semDinheiro)[m](u).send({ texto: 'oi' });
            assert.strictEqual(r.status, 403, u);
            assert.strictEqual(r.body.codigo, 'sem_permissao');
        }
        const restrito = appComAcesso(resolverAcesso({ papeis: ['socio_pop'], pops: ['OURO'] }), servico);
        const r = await request(restrito).post('/api/ia/chat').send({ texto: 'oi' });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'pop_restrito');
    });

    test('fila: pedido que esperava e cujo cliente foi embora e descartado sem chamar a API', async () => {
        const db = criarFirestoreFalso({});
        let soltar;
        const agente = { n: 0, async responder() { this.n++; if (this.n === 1) await new Promise((r) => { soltar = r; }); return { texto: 'ok', ferramentas: [], usd: 0, passos: 0 }; } };
        const ia = criarIaPainel({ db, env: LIGADA, agente, custo: custoLivre() });
        const p1 = ia.chat({ usuario: { id: 'a' }, texto: '1' });
        let embora = false;
        const p2 = ia.chat({ usuario: { id: 'a' }, texto: '2', cancelado: () => embora });
        await new Promise((r) => setImmediate(r));
        embora = true;
        soltar();
        assert.ok((await p1).ok);
        await assert.rejects(p2, (e) => e.codigo === 'cancelado');
        assert.strictEqual(agente.n, 1);
    });

    test('falha ao somar o uso do dia nao derruba a resposta', async () => {
        const db = criarFirestoreFalso({});
        const colOriginal = db.collection.bind(db);
        db.collection = (n) => (n === 'ia_uso_painel'
            ? { doc: () => ({ get: async () => ({ exists: false }), set: async () => { throw new Error('firestore fora'); } }) }
            : colOriginal(n));
        const ia = criarIaPainel({ db, env: LIGADA, agente: agenteFalso(), custo: custoLivre() });
        assert.deepStrictEqual((await ia.chat({ usuario: { id: 'a' }, texto: 'oi' })).resposta, 'resposta da IA');
    });

    test('SDK do painel: timeout 75 s e 1 nova tentativa; usa as ferramentas compartilhadas', async () => {
        const caminho = require.resolve('@anthropic-ai/sdk');
        const original = require.cache[caminho];
        const criados = [];
        class Falso {
            constructor(o) {
                criados.push(o);
                let volta = 0;
                this.messages = { create: async () => (volta++ === 0
                    ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'statusOnu', input: { cliente: 'x' } }], usage }
                    : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'pronto' }], usage }) };
            }
        }
        require.cache[caminho] = { id: caminho, filename: caminho, loaded: true, exports: Falso };
        try {
            const executadas = [];
            const ferramentas = { definicoes: [], executar: async (n) => { executadas.push(n); return '{}'; } };
            const ia = criarIaPainel({ db: criarFirestoreFalso({}), env: LIGADA, custo: custoLivre(), ferramentas });
            const r = await ia.chat({ usuario: { id: 'a' }, texto: 'onu?' });
            assert.strictEqual(r.resposta, 'pronto');
            assert.deepStrictEqual(executadas, ['statusOnu']);
            assert.strictEqual(criados[0].timeout, 75_000);
            assert.strictEqual(criados[0].maxRetries, 1);
            // O WhatsApp segue com o padrao do SDK (sem timeout/maxRetries proprios).
            const { criarClienteSdk } = require('../services/iaWhatsapp/agente');
            criarClienteSdk({ ANTHROPIC_API_KEY: 'k' });
            assert.deepStrictEqual(criados[1], { apiKey: 'k' });
        } finally {
            if (original) require.cache[caminho] = original; else delete require.cache[caminho];
        }
    });

    test('cache de leitura: POST /api/ia/chat nao invalida; outra escrita invalida', () => {
        const { invalidarEmEscrita } = require('../services/cacheLeituras');
        const escuta = (method, p) => { const ev = []; invalidarEmEscrita({ method, path: p }, { on: (e) => ev.push(e) }, () => {}); return ev; };
        assert.deepStrictEqual(escuta('POST', '/api/ia/chat'), []);
        assert.deepStrictEqual(escuta('POST', '/api/IA/chat/'), []);
        assert.deepStrictEqual(escuta('POST', '/api/promessas'), ['finish']);
    });
});
