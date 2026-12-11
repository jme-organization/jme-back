// test/atendimentoOsRotas.test.js — rotas da fatia E2 (OS) pela porta de verdade
//
// Prova: OS_ENABLED desligada = 404 em toda rota de OS e NADA gravado (nem OS,
// nem auditoria), sem credencial continua 401; ligada sem ATENDIMENTO_V2 = 503;
// permissao por papel (atendente despacha, tecnico de campo so executa as
// dele, socio so le, recebedor nada); tecnico so ve as proprias OS; POP
// restrito nunca ve nem mexe em OS de outro POP (404); transicao invalida pela
// rota = 409 sem mudar estado; auditoria com corpo normalizado (sem coordenada).
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const oc = (extra) => ({
    protocolo: '2026-000001', contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', pop: 'JME', status: 'aberta', em_aberto: true,
    prioridade: 'normal', descricao: 'Sem internet', contato: { nome: 'Ana Teste', telefone: '81900000001' }, os_ids: [], versao: 1, ...extra,
});
const db = criarFirestoreFalso({
    // Fatia E3: checklist vazio em todo motivo (as rotas do checklist tem teste proprio).
    atd_config: { checklists: { valores: Object.fromEntries(require('../services/atendimento/config').MOTIVOS_CHECKLIST.map((m) => [m, []])), versao: 1 } },
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    cad_clientes: { c1: { nome: 'Ana Teste' }, c2: { nome: 'Bia Teste' } },
    cad_contratos: { k1: { cliente_id: 'c1', pop_id: '1' }, k2: { cliente_id: 'c2', pop_id: '2' } },
    atd_ocorrencias: {
        o1: oc(),
        o2: oc({ protocolo: '2026-000002', contrato_id: 'k2', cliente_id: 'c2', pop_id: '2', pop: 'OURO' }),
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const { PAPEIS, catalogo } = require('../config/papeis');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');

let silencio, app, atendente, ouro, campo, campo2, campoOuro, interno, socio, recebedor, admin;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento', 'atendimentoAviso'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e2', papeis: ['atendente'] });
    ouro = await H.gravarUsuario(db, { login: 'atend-ouro-e2', papeis: ['atendente'], pops: ['OURO'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e2', papeis: ['tecnico_campo'] });
    campo2 = await H.gravarUsuario(db, { login: 'campo2-e2', papeis: ['tecnico_campo'] });
    campoOuro = await H.gravarUsuario(db, { login: 'campo-ouro-e2', papeis: ['tecnico_campo'], pops: ['OURO'] });
    interno = await H.gravarUsuario(db, { login: 'interno-e2', papeis: ['tecnico_interno'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e2', papeis: ['socio_pop'] });
    recebedor = await H.gravarUsuario(db, { login: 'rec-e2', papeis: ['recebedor'] });
    admin = await H.gravarUsuario(db, { login: 'admin-e2', papeis: ['administrador'] });
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.ATENDIMENTO_V2_ENABLED = 'true'; process.env.OS_ENABLED = 'true'; CFG._limparCache(); });

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = () => new Promise((ok) => setTimeout(ok, 30));
const hoje = () => OS.hojeBrt(Date.now());
let seq = 0;
const gerar = (u, extra = {}, oid = 'o1') => chamar('post', `/api/atendimento/ocorrencias/${oid}/os`, u, { chave: `rota-e2-${++seq}-abc`, motivo: 'reparo', ...extra });

// Toda rota de OS, concreta, com corpo que passaria pela porta.
const ROTAS_OS = [
    ['post', '/api/atendimento/ocorrencias/o1/os', { chave: 'flag-desligada-1', motivo: 'reparo' }],
    ['get', '/api/atendimento/os'],
    ['get', '/api/atendimento/os/minhas'],
    ['get', '/api/atendimento/os/tecnicos'],
    ['get', '/api/atendimento/os/x1'],
    ['post', '/api/atendimento/os/x1/atribuir', { versao: 1, tecnico_id: 'campo-e2' }],
    ['post', '/api/atendimento/os/x1/agendar', { versao: 1, data: '2099-01-01', janela: 'manha' }],
    ['post', '/api/atendimento/os/x1/cancelar', { versao: 1, motivo: 'teste' }],
    ['post', '/api/atendimento/os/x1/a-caminho', { versao: 1 }],
    ['post', '/api/atendimento/os/x1/checkin', { versao: 1 }],
    ['post', '/api/atendimento/os/x1/pendente', { versao: 1, motivo: 'cliente_ausente' }],
    ['post', '/api/atendimento/os/x1/concluir', { versao: 1 }],
    ['post', '/api/atendimento/os/x1/comentarios', { chave: 'flag-desligada-2', texto: 'oi' }],
    ['get', '/api/atendimento/os/x1/aviso?modelo=agendada'],
    ['post', '/api/atendimento/os/x1/avisar', { chave: 'flag-desligada-3', modelo: 'agendada', texto: 'oi' }],
];

describe('flag OS_ENABLED', () => {
    test('desligada (ou ausente) = 404 em toda rota de OS, sem gravar nada (nem auditoria)', async () => {
        for (const valor of ['false', undefined]) {
            if (valor === undefined) delete process.env.OS_ENABLED; else process.env.OS_ENABLED = valor;
            const antes = { os: db._docs('atd_os').length, aud: db._docs('auditoria').length, oc: JSON.stringify(db._doc('atd_ocorrencias', 'o1')) };
            for (const [m, c, corpo] of ROTAS_OS) {
                for (const u of [admin, campo]) {
                    const r = await chamar(m, c, u, corpo);
                    assert.strictEqual(r.status, 404, `${m} ${c}`);
                    assert.strictEqual(r.body.codigo, 'os_desligada');
                }
            }
            await esperar();
            assert.strictEqual(db._docs('atd_os').length, antes.os);
            assert.strictEqual(db._docs('auditoria').length, antes.aud, 'nem a auditoria grava');
            assert.strictEqual(JSON.stringify(db._doc('atd_ocorrencias', 'o1')), antes.oc);
        }
    });

    test('sem credencial continua 401 com a flag desligada; o resto do atendimento nao muda', async () => {
        process.env.OS_ENABLED = 'false';
        for (const [m, c] of ROTAS_OS) assert.strictEqual((await H.req(app, m, c).send({})).status, 401, `${m} ${c}`);
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias', atendente)).status, 200);
    });

    test('ligada, mas ATENDIMENTO_V2_ENABLED desligada = 503 (sem ocorrencia nao ha OS)', async () => {
        process.env.ATENDIMENTO_V2_ENABLED = 'false';
        const r = await chamar('get', '/api/atendimento/os', admin);
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.codigo, 'atendimento_desligado');
        assert.strictEqual((await gerar(admin)).status, 503);
    });
});

describe('papeis da fatia E2', () => {
    test('permissoes no catalogo e nos papeis do plano (secao 9)', () => {
        const cat = Object.fromEntries(catalogo().permissoes.map((p) => [p.id, p]));
        for (const p of ['os.ver', 'os.despachar', 'os.executar']) assert.ok(cat[p], p);
        const tem = (papel, p) => PAPEIS[papel].permissoes.includes(p);
        for (const papel of ['atendente', 'tecnico_interno', 'socio_pop']) assert.ok(tem(papel, 'os.ver'), papel);
        for (const papel of ['atendente', 'tecnico_interno']) assert.ok(tem(papel, 'os.despachar'), papel);
        for (const papel of ['tecnico_interno', 'tecnico_campo']) assert.ok(tem(papel, 'os.executar'), papel);
        assert.ok(!tem('tecnico_campo', 'os.ver'), 'tecnico de campo ve so as dele');
        assert.ok(!tem('tecnico_campo', 'os.despachar'), 'tecnico de campo nao gera OS');
        assert.ok(!tem('socio_pop', 'os.despachar') && !tem('socio_pop', 'os.executar'));
        assert.ok(!tem('recebedor', 'os.ver'));
    });
});

describe('ciclo pela rota', () => {
    let minha, deOutro, deOuro;

    test('gerar: atendente gera (201, evento criada); campo, socio e recebedor nao; sem chave = 400', async () => {
        const r = await gerar(atendente, { tecnico_id: 'campo-e2', data: hoje(), janela: 'manha', pop_id: '2' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        minha = r.body.os;
        assert.match(minha.numero, /^OS-\d{4}-\d{6}$/);
        assert.strictEqual(minha.status, 'agendada');
        assert.strictEqual(minha.pop, 'JME', 'POP do contrato, nunca do corpo');
        assert.strictEqual(minha.ocorrencia_id, 'o1');
        const v = await chamar('get', `/api/atendimento/os/${minha.id}`, atendente);
        assert.deepStrictEqual(v.body.eventos.map((e) => e.tipo), ['criada', 'agendada']);
        deOutro = (await gerar(atendente, { tecnico_id: 'campo2-e2', data: hoje(), janela: 'manha' })).body.os;
        deOuro = (await gerar(atendente, { tecnico_id: 'campo-ouro-e2', data: hoje(), janela: 'tarde' }, 'o2')).body.os;
        assert.ok(deOutro && deOuro);
        for (const u of [campo, socio, recebedor]) assert.strictEqual((await gerar(u)).status, 403, u.login);
        assert.strictEqual((await chamar('post', '/api/atendimento/ocorrencias/o1/os', atendente, { motivo: 'reparo' })).status, 400);
    });

    test('tecnico so ve as proprias OS: Minhas do dia, ver, executar; lista inteira = 403', async () => {
        const m = await chamar('get', '/api/atendimento/os/minhas', campo);
        assert.strictEqual(m.status, 200);
        assert.deepStrictEqual(m.body.itens.map((x) => x.id), [minha.id]);
        assert.strictEqual(m.body.hoje, hoje());
        assert.strictEqual((await chamar('get', '/api/atendimento/os', campo)).status, 403);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${minha.id}`, campo)).status, 200);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}`, campo)).status, 404);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/a-caminho`, campo, { versao: 1 })).status, 404);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/comentarios`, campo, { chave: 'campo-fora-1', texto: 'oi' })).status, 404);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=a_caminho`, campo)).status, 404);
        assert.strictEqual(db._doc('atd_os', deOutro.id).status, 'agendada', 'nada mudou na OS do outro');
        // despacho (atendente) nao executa: so quem tem os.executar
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${minha.id}/a-caminho`, atendente, { versao: 1 })).status, 403);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${minha.id}/cancelar`, campo, { versao: 1, motivo: 'nao quero' })).status, 403);
    });

    test('ciclo do tecnico: a caminho -> check-in -> concluir; cada passo vira evento com autor; ocorrencia mostra', async () => {
        const base = `/api/atendimento/os/${minha.id}`;
        const a = await chamar('post', `${base}/a-caminho`, campo, { versao: 1 });
        assert.strictEqual(a.status, 200, JSON.stringify(a.body));
        const c = await chamar('post', `${base}/checkin`, campo, { versao: 2, geo: { lat: -8.05, lng: -34.9, precisao_m: 20 } });
        assert.strictEqual(c.status, 200);
        const f = await chamar('post', `${base}/concluir`, campo, { versao: 3, servico_prestado: 'Conector refeito' });
        assert.strictEqual(f.status, 200);
        assert.strictEqual(f.body.os.status, 'concluida');
        assert.strictEqual(f.body.ocorrencia.sugerir_encerrar, false, 'a outra OS da ocorrencia segue aberta');
        const v = await chamar('get', base, campo);
        const ev = v.body.eventos;
        assert.deepStrictEqual(ev.map((e) => e.tipo), ['criada', 'agendada', 'a_caminho', 'checkin', 'concluida']);
        for (const e of ev.slice(2)) { assert.strictEqual(e.por.id, 'campo-e2'); assert.ok(e.em); }
        const o = await chamar('get', '/api/atendimento/ocorrencias/o1', atendente);
        assert.ok(o.body.eventos.some((e) => e.tipo === 'os' && e.os_id === minha.id && e.os_evento === 'concluida'));
        await esperar();
        const reg = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/atendimento/os/:id/checkin' && d.resultado === 'ok');
        assert.ok(reg, 'check-in na auditoria');
        assert.deepStrictEqual(reg.corpo, { versao: 2, com_gps: true }, 'sem coordenada na auditoria');
        assert.strictEqual(reg.alvo.os_id, minha.id);
        assert.strictEqual(reg.alvo.contrato_id, 'k1');
    });

    test('transicao invalida: OS concluida + "a caminho" = 409 e o estado nao muda', async () => {
        const r = await chamar('post', `/api/atendimento/os/${minha.id}/a-caminho`, campo, { versao: 4 });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'transicao_invalida');
        const d = db._doc('atd_os', minha.id);
        assert.strictEqual(d.status, 'concluida');
        assert.strictEqual(d.versao, 4);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${minha.id}/cancelar`, atendente, { versao: 4, motivo: 'tarde demais' })).status, 409);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/a-caminho`, campo2, { versao: 9 })).body.codigo, 'versao');
    });

    test('POP restrito: OS de outro POP = 404 (ver, mexer, gerar); lista so do POP dele', async () => {
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}`, ouro)).status, 404);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/atribuir`, ouro, { versao: 1, tecnico_id: 'campo-e2' })).status, 404);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/cancelar`, ouro, { versao: 1, motivo: 'nao e meu' })).status, 404);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=agendada`, ouro)).status, 404);
        assert.strictEqual((await gerar(ouro)).status, 404, 'ocorrencia de outro POP');
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOuro.id}`, ouro)).status, 200);
        const l = await chamar('get', '/api/atendimento/os', ouro);
        assert.strictEqual(l.status, 200);
        assert.deepStrictEqual(l.body.itens.map((x) => x.id), [deOuro.id]);
        assert.strictEqual((await chamar('get', '/api/atendimento/os?pop=JME', ouro)).status, 403);
        // tecnico do OURO nao entra numa OS do JME
        const t = await chamar('post', `/api/atendimento/os/${deOutro.id}/atribuir`, atendente, { versao: 1, tecnico_id: 'campo-ouro-e2' });
        assert.strictEqual(t.status, 409);
        assert.strictEqual(t.body.codigo, 'equipe_sem_acesso');
        // e o tecnico do OURO so ve as do POP dele
        assert.deepStrictEqual((await chamar('get', '/api/atendimento/os/minhas', campoOuro)).body.itens.map((x) => x.id), [deOuro.id]);
    });

    test('socio so le; tecnico interno despacha e executa qualquer OS do POP', async () => {
        assert.strictEqual((await chamar('get', '/api/atendimento/os', socio)).status, 200);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}`, socio)).status, 200);
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${deOutro.id}/cancelar`, socio, { versao: 1, motivo: 'x x x' })).status, 403);
        assert.strictEqual((await chamar('get', '/api/atendimento/os', recebedor)).status, 403);
        const r = await chamar('post', `/api/atendimento/os/${deOutro.id}/checkin`, interno, { versao: 1 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.os.checkin.sem_gps, true);
    });

    test('previa do aviso pela rota: despacho ve; quem so executa, so a OS dele; modelo casa com o status', async () => {
        // deOutro esta em execucao (check-in do tecnico interno): nenhum modelo pronto vale
        const p = await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=livre`, atendente);
        assert.strictEqual(p.status, 200, JSON.stringify(p.body));
        assert.strictEqual(p.body.telefone, '81900000001');
        assert.deepStrictEqual(p.body.modelos, ['livre']);
        const m = await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=agendada`, campo2);
        assert.strictEqual(m.status, 409, 'membro passa da porta; o modelo e que nao casa');
        assert.strictEqual(m.body.codigo, 'modelo_fora_do_status');
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=livre`, campo2)).status, 409, 'livre so para despacho');
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${deOutro.id}/aviso?modelo=xx`, atendente)).status, 400);
        const sem = await chamar('post', `/api/atendimento/os/${deOutro.id}/avisar`, campo, { chave: 'aviso-fora-1', modelo: 'agendada', texto: 'oi' });
        assert.strictEqual(sem.status, 404, 'executor fora da OS nao avisa');
        assert.ok(!db._docs(`atd_os/${deOutro.id}/eventos`).some(([, e]) => e.tipo === 'aviso'));
    });
});
