// test/atendimentoRotas.test.js — rotas da fatia E1 pela porta de verdade
//
// Prova: flag desligada = 503; permissao por papel (atendente abre e gerencia,
// tecnico de campo abre e comenta, socio so le, recebedor nada; cadastros so
// acesso total e nao pedivel); POP derivado no servidor (outro POP = 404, lista
// recortada, ?pop= fora do acesso = 403); auditoria com corpo NORMALIZADO e o
// alvo com protocolo e contrato; o /api/chamados antigo continua de pe.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' }, 3: { id: 3, pop: 'São Caitano' } },
    cad_clientes: { c1: { nome: 'Ana' }, c2: { nome: 'Bia' } },
    cad_contratos: {
        k1: { cliente_id: 'c1', pop_id: '1' },
        k2: { cliente_id: 'c2', pop_id: '2' },
        k3: { cliente_id: 'c2', pop_id: '3' },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const { PAPEIS, catalogo } = require('../config/papeis');
const { casarRota } = require('../config/permissoesRotas');
const CFG = require('../services/atendimento/config');

let silencio, app, atendente, socio, admin, ouro, campo, recebedor, interno, caitano;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e1', papeis: ['atendente'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e1', papeis: ['socio_pop'] });
    admin = await H.gravarUsuario(db, { login: 'admin-e1', papeis: ['administrador'] });
    ouro = await H.gravarUsuario(db, { login: 'atend-ouro-e1', papeis: ['atendente'], pops: ['OURO'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e1', papeis: ['tecnico_campo'] });
    recebedor = await H.gravarUsuario(db, { login: 'rec-e1', papeis: ['recebedor'] });
    interno = await H.gravarUsuario(db, { login: 'interno-e1', papeis: ['tecnico_interno'] });
    // POP guardado sem acento e em minuscula: tem que casar com 'São Caitano'.
    caitano = await H.gravarUsuario(db, { login: 'atend-caitano-e1', papeis: ['atendente'], pops: ['sao caitano'] });
});
after(() => silencio.restaurar());
beforeEach(() => { process.env.ATENDIMENTO_V2_ENABLED = 'true'; CFG._limparCache(); });

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = () => new Promise((ok) => setTimeout(ok, 30));
const auditoria = (rota) => db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === rota);
let seq = 0;
const abrir = (u, extra = {}) => chamar('post', '/api/atendimento/ocorrencias', u, { chave: `rota-e1-${++seq}-abc`, tipo: 'sem_conexao', descricao: 'Sem internet', contrato_id: 'k1', ...extra });

describe('papeis da fatia E1', () => {
    test('permissoes no catalogo e nos papeis do plano (secao 9)', () => {
        const cat = Object.fromEntries(catalogo().permissoes.map((p) => [p.id, p]));
        for (const p of ['ocorrencia.ver', 'ocorrencia.abrir', 'ocorrencia.gerenciar', 'atendimento.configurar']) assert.ok(cat[p], p);
        assert.strictEqual(cat['atendimento.configurar'].pedivel, false);
        const tem = (papel, p) => PAPEIS[papel].permissoes.includes(p);
        for (const papel of ['atendente', 'tecnico_interno', 'tecnico_campo', 'socio_pop']) assert.ok(tem(papel, 'ocorrencia.ver'), papel);
        for (const papel of ['atendente', 'tecnico_interno', 'tecnico_campo']) assert.ok(tem(papel, 'ocorrencia.abrir'), papel);
        for (const papel of ['atendente', 'tecnico_interno']) assert.ok(tem(papel, 'ocorrencia.gerenciar'), papel);
        assert.ok(!tem('tecnico_campo', 'ocorrencia.gerenciar'));
        assert.ok(!tem('socio_pop', 'ocorrencia.abrir'));
        assert.ok(!tem('recebedor', 'ocorrencia.ver'));
        for (const [nome, papel] of Object.entries(PAPEIS)) {
            if (papel.permissoes !== '*') assert.ok(!papel.permissoes.includes('atendimento.configurar'), nome);
        }
    });

    test('o /api/chamados antigo continua registrado e com a mesma permissao', () => {
        assert.deepStrictEqual(casarRota('GET', '/api/chamados').regra.perm, 'atendimento.ver');
        assert.strictEqual(casarRota('POST', '/api/chamados/1/assumir').regra.perm, 'atendimento.operar');
        assert.strictEqual(casarRota('POST', '/api/chamados/1/fechar').regra.perm, 'atendimento.operar');
        const rotas = H.rotasReais(db).map((r) => `${r.metodo} ${r.caminho}`);
        for (const r of ['get /api/chamados', 'post /api/chamados/:id/assumir', 'post /api/chamados/:id/fechar', 'post /api/conversas/:numero/chamado']) assert.ok(rotas.includes(r), r);
    });
});

describe('flag', () => {
    test('ATENDIMENTO_V2_ENABLED diferente de true = 503 em tudo, sem gravar', async () => {
        process.env.ATENDIMENTO_V2_ENABLED = 'false';
        const antes = db._docs('atd_ocorrencias').length;
        for (const [m, c] of [['get', '/api/atendimento/config'], ['get', '/api/atendimento/ocorrencias'], ['get', '/api/atendimento/ocorrencias/x']]) {
            const r = await chamar(m, c, admin);
            assert.strictEqual(r.status, 503, c);
            assert.strictEqual(r.body.codigo, 'atendimento_desligado');
        }
        assert.strictEqual((await abrir(admin)).status, 503);
        delete process.env.ATENDIMENTO_V2_ENABLED;
        assert.strictEqual((await abrir(admin)).status, 503);
        assert.strictEqual(db._docs('atd_ocorrencias').length, antes);
    });
});

describe('cadastros', () => {
    test('ler: quem ve ou abre ocorrencia; recebedor nao', async () => {
        const r = await chamar('get', '/api/atendimento/config', campo);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.sla, { critica: 4, alta: 24, normal: 48, baixa: 120 });
        assert.strictEqual((await chamar('get', '/api/atendimento/config', recebedor)).status, 403);
    });

    test('editar: so acesso total (nao pedivel); corpo sem versao = 400; auditoria normalizada', async () => {
        const corpo = { versao: 0, valores: { critica: 4, alta: 24, normal: 48, baixa: 96 }, lixo: 'x'.repeat(50) };
        const n = await chamar('put', '/api/atendimento/config/sla', atendente, corpo);
        assert.strictEqual(n.status, 403);
        assert.strictEqual(n.body.codigo, 'sem_permissao');
        assert.strictEqual((await chamar('put', '/api/atendimento/config/sla', admin, { valores: {} })).status, 400);
        const r = await chamar('put', '/api/atendimento/config/sla', admin, corpo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.valores.baixa, 96);
        await esperar();
        const reg = auditoria('/api/atendimento/config/:tipo').find((x) => x.usuario_id === 'admin-e1' && x.resultado === 'ok');
        assert.ok(reg);
        assert.strictEqual(reg.corpo.lixo, undefined);
        assert.deepStrictEqual(reg.corpo.valores, corpo.valores);
        // volta ao padrao para os outros testes
        await chamar('put', '/api/atendimento/config/sla', admin, { versao: 1, valores: { critica: 4, alta: 24, normal: 48, baixa: 120 } });
    });
});

describe('ocorrencias', () => {
    let jme, deOuro;
    test('abrir: atendente e tecnico de campo abrem; socio e recebedor nao; sem chave = 400', async () => {
        const r = await abrir(atendente, { pop_id: '2', segredo_extra: 'nao vai' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        jme = r.body.ocorrencia;
        assert.match(jme.protocolo, /^\d{4}-\d{6}$/);
        assert.strictEqual(jme.pop, 'JME', 'POP do contrato, nunca do corpo');
        const c = await abrir(campo, { origem: 'tecnico_campo' });
        assert.strictEqual(c.status, 201);
        assert.strictEqual((await abrir(socio)).status, 403);
        assert.strictEqual((await abrir(recebedor)).status, 403);
        const sem = await chamar('post', '/api/atendimento/ocorrencias', atendente, { tipo: 'outro', descricao: 'x', contrato_id: 'k1' });
        assert.strictEqual(sem.status, 400);
        await esperar();
        const reg = auditoria('/api/atendimento/ocorrencias').find((x) => x.resposta?.ok === true && x.usuario_id === 'atend-e1');
        assert.ok(reg, 'abrir fica na auditoria');
        assert.strictEqual(reg.corpo.segredo_extra, undefined, 'corpo normalizado');
        assert.strictEqual(reg.corpo.pop_id, undefined);
        assert.strictEqual(reg.corpo.descricao, 'Sem internet');
        assert.strictEqual(reg.alvo.protocolo, jme.protocolo);
        assert.strictEqual(reg.alvo.contrato_id, 'k1');
        assert.strictEqual(reg.alvo.cad_cliente, 'c1');
    });

    test('mesma chave = mesma ocorrencia (200, repetido)', async () => {
        const corpo = { chave: 'rota-e1-repetida', tipo: 'outro', descricao: 'Repetida', contrato_id: 'k1' };
        const a = await chamar('post', '/api/atendimento/ocorrencias', atendente, corpo);
        const b = await chamar('post', '/api/atendimento/ocorrencias', atendente, corpo);
        assert.strictEqual(a.status, 201);
        assert.strictEqual(b.status, 200);
        assert.strictEqual(b.body.repetido, true);
        assert.strictEqual(b.body.ocorrencia.protocolo, a.body.ocorrencia.protocolo);
    });

    test('POP restrito: abrir em outro POP = 404; sem contrato = 403; le so o POP dele', async () => {
        assert.strictEqual((await abrir(ouro)).status, 404);
        const semPop = await abrir(ouro, { contrato_id: undefined, contato: { nome: 'Fulano' } });
        assert.strictEqual(semPop.status, 403);
        assert.strictEqual(semPop.body.codigo, 'pop_negado');
        const r = await abrir(ouro, { contrato_id: 'k2' });
        assert.strictEqual(r.status, 201);
        deOuro = r.body.ocorrencia;
        const l = await chamar('get', '/api/atendimento/ocorrencias', ouro);
        assert.strictEqual(l.status, 200);
        assert.ok(l.body.itens.length >= 1);
        assert.ok(l.body.itens.every((x) => x.pop_id === '2'), 'so OURO');
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?pop=JME', ouro)).status, 403);
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?pop=2', ouro)).status, 200);
        assert.strictEqual((await chamar('get', `/api/atendimento/ocorrencias/${jme.id}`, ouro)).status, 404);
        assert.strictEqual((await chamar('get', `/api/atendimento/ocorrencias/${deOuro.id}`, ouro)).status, 200);
        assert.strictEqual((await chamar('post', `/api/atendimento/ocorrencias/${jme.id}/status`, ouro, { status: 'em_atendimento', versao: 1 })).status, 404);
        assert.strictEqual((await chamar('post', `/api/atendimento/ocorrencias/${jme.id}/comentarios`, ouro, { chave: 'ouro-coment-1', texto: 'oi' })).status, 404);
        const todos = await chamar('get', '/api/atendimento/ocorrencias', atendente);
        assert.ok(todos.body.itens.some((x) => x.pop_id === '1') && todos.body.itens.some((x) => x.pop_id === '2'));
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?pop=NENHUM', atendente)).status, 400);
    });

    test('socio so le; tecnico de campo comenta mas nao gerencia', async () => {
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias', socio)).status, 200);
        assert.strictEqual((await chamar('get', `/api/atendimento/ocorrencias/${jme.id}`, socio)).status, 200);
        assert.strictEqual((await chamar('post', `/api/atendimento/ocorrencias/${jme.id}/status`, socio, { status: 'em_atendimento', versao: 1 })).status, 403);
        assert.strictEqual((await chamar('post', `/api/atendimento/ocorrencias/${jme.id}/comentarios`, socio, { chave: 'socio-coment', texto: 'oi' })).status, 403);
        const c = await chamar('post', `/api/atendimento/ocorrencias/${jme.id}/comentarios`, campo, { chave: 'campo-coment-1', texto: 'Cheguei, drop rompido' });
        assert.strictEqual(c.status, 201, JSON.stringify(c.body));
        for (const [m, c2, corpo] of [
            ['post', `/api/atendimento/ocorrencias/${jme.id}/status`, { status: 'em_atendimento', versao: 1 }],
            ['post', `/api/atendimento/ocorrencias/${jme.id}/responsavel`, { responsavel_id: 'campo-e1', versao: 1 }],
            ['patch', `/api/atendimento/ocorrencias/${jme.id}`, { prioridade: 'baixa', versao: 1 }],
        ]) {
            const r = await chamar(m, c2, campo, corpo);
            assert.strictEqual(r.status, 403, c2);
            assert.strictEqual(r.body.codigo, 'precisa_permissao');
        }
    });

    test('atendente: status, responsavel, classificar; versao velha = 409; corpo invalido = 400', async () => {
        const base = `/api/atendimento/ocorrencias/${jme.id}`;
        assert.strictEqual((await chamar('post', `${base}/status`, atendente, { status: 'em_atendimento' })).status, 400);
        const s = await chamar('post', `${base}/status`, atendente, { status: 'em_atendimento', versao: 1 });
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        assert.strictEqual(s.body.ocorrencia.responsavel_id, 'atend-e1');
        assert.strictEqual((await chamar('post', `${base}/status`, atendente, { status: 'aberta', versao: 1 })).status, 409);
        const r = await chamar('post', `${base}/responsavel`, atendente, { responsavel_id: 'interno-e1', versao: 2 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.ocorrencia.responsavel_nome, 'interno-e1');
        const semAcesso = await chamar('post', `${base}/responsavel`, atendente, { responsavel_id: 'rec-e1', versao: 3 });
        assert.strictEqual(semAcesso.status, 409);
        // so ve (socio) ou so abre (tecnico de campo): nao vira responsavel
        assert.strictEqual((await chamar('post', `${base}/responsavel`, atendente, { responsavel_id: 'socio-e1', versao: 3 })).status, 409);
        assert.strictEqual((await chamar('post', `${base}/responsavel`, atendente, { responsavel_id: 'campo-e1', versao: 3 })).status, 409);
        const p = await chamar('patch', base, atendente, { prioridade: 'critica', classificacoes: ['drop_rompido'], versao: 3 });
        assert.strictEqual(p.status, 200, JSON.stringify(p.body));
        const e = await chamar('post', `${base}/status`, atendente, { status: 'encerrada', solucao: 'Drop trocado', versao: 4 });
        assert.strictEqual(e.status, 200);
        const v = await chamar('get', base, socio);
        assert.deepStrictEqual(v.body.eventos.map((x) => x.tipo), ['aberta', 'comentario', 'status', 'responsavel', 'classificacao', 'status']);
        await esperar();
        const regs = auditoria('/api/atendimento/ocorrencias/:id/status').filter((x) => x.usuario_id === 'atend-e1' && x.resultado === 'ok');
        assert.ok(regs.length >= 2);
        for (const reg of regs) {
            assert.strictEqual(reg.alvo.ocorrencia, jme.id);
            assert.strictEqual(reg.alvo.contrato_id, 'k1');
            assert.strictEqual(reg.alvo.protocolo, jme.protocolo);
        }
        assert.ok(regs.some((x) => x.corpo.solucao === 'Drop trocado'));
    });

    test('lista: filtros e cursor pela URL; filtro em array = 400', async () => {
        const l = await chamar('get', '/api/atendimento/ocorrencias?status=encerrada', atendente);
        assert.strictEqual(l.status, 200);
        assert.deepStrictEqual(l.body.itens.map((x) => x.id), [jme.id]);
        const p1 = await chamar('get', '/api/atendimento/ocorrencias?limite=1', atendente);
        assert.strictEqual(p1.body.itens.length, 1);
        assert.ok(p1.body.proximo);
        const p2 = await chamar('get', `/api/atendimento/ocorrencias?limite=1&cursor=${p1.body.proximo}`, atendente);
        assert.notStrictEqual(p2.body.itens[0].id, p1.body.itens[0].id);
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?status=a&status=b', atendente)).status, 400);
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?limite=999', atendente)).status, 400);
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?atrasadas=1', interno)).status, 200);
    });

    test('POP restrito na abertura: contrato inexistente, de outro cliente ou de outro POP = o mesmo 404', async () => {
        const corpos = [{ contrato_id: 'nao-existe' }, { contrato_id: 'k1' }, { contrato_id: 'k2', cliente_id: 'c1' }, { contrato_id: undefined, cliente_id: 'c1' }];
        const respostas = [];
        for (const c of corpos) respostas.push(await abrir(ouro, c));
        for (const r of respostas) {
            assert.strictEqual(r.status, 404);
            assert.deepStrictEqual(r.body, { ok: false, erro: 'Nao encontrado', codigo: 'nao_encontrado' });
        }
    });

    test('nome de POP com acento e maiuscula casa igual ao popPermitido (lista e ?pop=)', async () => {
        const r = await abrir(caitano, { contrato_id: 'k3' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.ocorrencia.pop, 'São Caitano');
        const l = await chamar('get', '/api/atendimento/ocorrencias', caitano);
        assert.strictEqual(l.status, 200);
        assert.deepStrictEqual([...new Set(l.body.itens.map((x) => x.pop_id))], ['3']);
        for (const q of ['SAO%20CAITANO', 's%C3%A3o%20caitano', '3']) {
            const p = await chamar('get', `/api/atendimento/ocorrencias?pop=${q}`, caitano);
            assert.strictEqual(p.status, 200, q);
            assert.ok(p.body.itens.length >= 1, q);
        }
        assert.strictEqual((await chamar('get', '/api/atendimento/ocorrencias?pop=jme', caitano)).status, 403);
        const a = await chamar('get', '/api/atendimento/ocorrencias?pop=sao%20caitano', atendente);
        assert.ok(a.body.itens.every((x) => x.pop_id === '3'));
        assert.strictEqual((await chamar('get', `/api/atendimento/ocorrencias/${r.body.ocorrencia.id}`, caitano)).status, 200);
    });
});
