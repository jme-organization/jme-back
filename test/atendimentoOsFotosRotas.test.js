// test/atendimentoOsFotosRotas.test.js — rotas da fatia E3 (checklist e fotos) pela porta de verdade
//
// Prova (issue #26): flag OS_ENABLED desligada = 404 nas rotas novas; corpo
// acima do teto de upload = 413 antes do handler; foto grande = 413 e tipo
// errado = 415 sem gravar nada; POP de fora e tecnico fora da OS = 404;
// concluir com checklist incompleto = 409 com os itens; recebido_por na OS e
// no evento; auditoria da foto sem o base64; cadastro de checklists so com
// atendimento.configurar.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const oc = (extra) => ({
    protocolo: '2026-000001', contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', pop: 'JME', status: 'aberta', em_aberto: true,
    prioridade: 'normal', descricao: 'Instalar', contato: { nome: 'Ana Teste', telefone: '81900000001' }, os_ids: [], versao: 1, ...extra,
});
const db = criarFirestoreFalso({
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
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const armazenamento = require('../services/armazenamento');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 3), Buffer.from([0xff, 0xd9])]);
const PDF = Buffer.from('%PDF-1.7 teste');
const arm = {
    disponivel: true, objetos: new Map(),
    async salvar(c, buf) { arm.objetos.set(c, buf); },
    async urlAssinada(c) { return `https://storage.test/${c}`; },
    async apagar(c) { arm.objetos.delete(c); },
};

let silencio, app, atendente, campo, campo2, campoOuro, ouro, socio, admin;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e3', papeis: ['atendente'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e3', papeis: ['tecnico_campo'] });
    campo2 = await H.gravarUsuario(db, { login: 'campo2-e3', papeis: ['tecnico_campo'] });
    campoOuro = await H.gravarUsuario(db, { login: 'campo-ouro-e3', papeis: ['tecnico_campo'], pops: ['OURO'] });
    ouro = await H.gravarUsuario(db, { login: 'atend-ouro-e3', papeis: ['atendente'], pops: ['OURO'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e3', papeis: ['socio_pop'] });
    admin = await H.gravarUsuario(db, { login: 'admin-e3', papeis: ['administrador'] });
});
after(() => { armazenamento._definir(null); silencio.restaurar(); });
beforeEach(() => {
    process.env.ATENDIMENTO_V2_ENABLED = 'true';
    process.env.OS_ENABLED = 'true';
    CFG._limparCache();
    armazenamento._definir(arm);
});

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = () => new Promise((ok) => setTimeout(ok, 30));
const hoje = () => OS.hojeBrt(Date.now());
let seq = 0;
const chave = () => `rota-e3-${++seq}-abc`;

/** OS de instalacao do `tecnico`, ja em execucao (versao 3). */
async function emExecucao(tecnico, oid = 'o1', motivo = 'instalacao') {
    const g = await chamar('post', `/api/atendimento/ocorrencias/${oid}/os`, atendente, { chave: chave(), motivo, tecnico_id: tecnico.login, data: hoje(), janela: 'manha' });
    assert.strictEqual(g.status, 201, JSON.stringify(g.body));
    const id = g.body.os.id;
    assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/a-caminho`, tecnico, { versao: 1 })).status, 200);
    assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/checkin`, tecnico, { versao: 2 })).status, 200);
    return id;
}

describe('flag e porta', () => {
    test('OS_ENABLED desligada = 404 nas rotas novas, sem gravar nada', async () => {
        process.env.OS_ENABLED = 'false';
        const antes = db._docs('auditoria').length;
        for (const [m, c, corpo] of [
            ['post', '/api/atendimento/os/x1/checklist', { versao: 1, respostas: { a: true } }],
            ['post', '/api/atendimento/os/x1/fotos', { chave: 'flag-e3-0001', conteudo_base64: JPG.toString('base64') }],
            ['get', '/api/atendimento/os/x1/fotos'],
        ]) {
            const r = await chamar(m, c, admin, corpo);
            assert.strictEqual(r.status, 404, `${m} ${c}`);
            assert.strictEqual(r.body.codigo, 'os_desligada');
        }
        await esperar();
        assert.strictEqual(db._docs('auditoria').length, antes);
    });

    test('corpo acima de 7 MB = 413 antes do handler (mesmo teto do upload da A5)', async () => {
        const r = await chamar('post', '/api/atendimento/os/x1/fotos', admin, { chave: 'grande-e3-01', conteudo_base64: 'A'.repeat(7.5 * 1024 * 1024) });
        assert.strictEqual(r.status, 413);
        assert.ok(!JSON.stringify(r.body).includes('AAAA'));
    });

    test('sem chave ou sem arquivo = 400 na porta; atendente (sem os.executar) = 403', async () => {
        assert.strictEqual((await chamar('post', '/api/atendimento/os/x1/fotos', campo, { conteudo_base64: 'abc' })).status, 400);
        assert.strictEqual((await chamar('post', '/api/atendimento/os/x1/fotos', campo, { chave: 'semarquivo-1' })).status, 400);
        assert.strictEqual((await chamar('post', '/api/atendimento/os/x1/checklist', campo, { respostas: {} })).status, 400, 'sem versao');
        assert.strictEqual((await chamar('post', '/api/atendimento/os/x1/fotos', atendente, { chave: 'atend-e3-01', conteudo_base64: 'abc' })).status, 403);
    });

    test('cadastro de checklists: GET /config traz; PUT so com atendimento.configurar', async () => {
        const g = await chamar('get', '/api/atendimento/config', atendente);
        assert.strictEqual(g.status, 200);
        assert.ok(Array.isArray(g.body.checklists.instalacao));
        assert.strictEqual(g.body.versoes.checklists, 0);
        const corpo = { versao: 0, valores: { outro: [...g.body.checklists.outro, { id: 'foto_local', nome: 'Foto do local', tipo: 'foto', obrigatorio: false }] } };
        assert.strictEqual((await chamar('put', '/api/atendimento/config/checklists', atendente, corpo)).status, 403);
        const r = await chamar('put', '/api/atendimento/config/checklists', admin, corpo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.valores.outro.length, 2);
    });
});

describe('cenarios da issue #26 pela rota', () => {
    test('Checklist trava a conclusao: 409 checklist_incompleto com os itens; marcar e fotos destravam', async () => {
        const id = await emExecucao(campo);
        const v = await chamar('get', `/api/atendimento/os/${id}`, campo);
        assert.deepStrictEqual(v.body.checklist.faltando.map((x) => x.id), ['serial_onu', 'foto_potencia', 'rx_dbm', 'velocidade', 'foto_instalacao']);
        const r = await chamar('post', `/api/atendimento/os/${id}/concluir`, campo, { versao: 3 });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'checklist_incompleto');
        assert.strictEqual(r.body.faltando.length, 5);
        assert.strictEqual(db._doc('atd_os', id).status, 'em_execucao');

        const m = await chamar('post', `/api/atendimento/os/${id}/checklist`, campo, { versao: 3, respostas: { serial_onu: 'ZTEG00000009', rx_dbm: -18.2, velocidade: 500 } });
        assert.strictEqual(m.status, 200, JSON.stringify(m.body));
        assert.deepStrictEqual(m.body.checklist_faltando.map((x) => x.id), ['foto_potencia', 'foto_instalacao']);
        for (const item of ['foto_potencia', 'foto_instalacao']) {
            const f = await chamar('post', `/api/atendimento/os/${id}/fotos`, campo, { chave: chave(), item_id: item, conteudo_base64: JPG.toString('base64') });
            assert.strictEqual(f.status, 201, JSON.stringify(f.body));
        }
        const ok = await chamar('post', `/api/atendimento/os/${id}/concluir`, campo, { versao: 4, servico_prestado: 'Instalado', recebido_por: { nome: 'Ana Teste', parentesco: 'titular' } });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.os.status, 'concluida');
        // Cenario: Recebido por — na OS e no evento de conclusao
        assert.deepStrictEqual(ok.body.os.recebido_por, { nome: 'Ana Teste', parentesco: 'titular' });
        const ev = (await chamar('get', `/api/atendimento/os/${id}`, campo)).body.eventos;
        assert.deepStrictEqual(ev.find((e) => e.tipo === 'concluida').recebido_por, { nome: 'Ana Teste', parentesco: 'titular' });
        assert.strictEqual(ev.filter((e) => e.tipo === 'foto').length, 2, 'fotos na linha do tempo');
        assert.strictEqual(ev.filter((e) => e.tipo === 'checklist').length, 1);
    });

    test('Foto: guardada ligada a OS, na linha do tempo, lista com URL assinada; auditoria sem base64', async () => {
        const id = await emExecucao(campo);
        const b64 = JPG.toString('base64');
        const f = await chamar('post', `/api/atendimento/os/${id}/fotos`, campo, { chave: chave(), legenda: 'Caixa', conteudo_base64: b64 });
        assert.strictEqual(f.status, 201);
        assert.strictEqual(f.body.foto.os_id, id);
        const l = await chamar('get', `/api/atendimento/os/${id}/fotos`, campo);
        assert.strictEqual(l.status, 200);
        assert.strictEqual(l.body.fotos.length, 1);
        assert.match(l.body.fotos[0].url, /^https:\/\/storage\.test\/atendimento\/os\//);
        assert.strictEqual(l.body.fotos[0].caminho, undefined);
        // quem tem os.ver (socio) tambem ve as fotos
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${id}/fotos`, socio)).status, 200);
        await esperar();
        const reg = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/atendimento/os/:id/fotos' && d.resultado === 'ok' && d.alvo?.os_id === id);
        assert.ok(reg, 'foto na auditoria');
        assert.ok(!JSON.stringify(reg).includes(b64.slice(0, 16)), 'base64 nunca na auditoria');
        assert.strictEqual(reg.corpo.tamanho_bytes, JPG.length);
        assert.strictEqual(reg.alvo.os_id, id);
        assert.strictEqual(reg.alvo.foto, f.body.foto.id);
    });

    test('Foto grande ou de tipo errado: 413 ou 415 e nada e guardado', async () => {
        const id = await emExecucao(campo);
        const objetos = arm.objetos.size;
        const grande = Buffer.concat([JPG, Buffer.alloc(5 * 1024 * 1024)]).toString('base64');
        const g = await chamar('post', `/api/atendimento/os/${id}/fotos`, campo, { chave: chave(), conteudo_base64: grande });
        assert.strictEqual(g.status, 413);
        assert.strictEqual(g.body.codigo, 'arquivo_grande');
        const t = await chamar('post', `/api/atendimento/os/${id}/fotos`, campo, { chave: chave(), conteudo_base64: PDF.toString('base64') });
        assert.strictEqual(t.status, 415);
        assert.strictEqual(t.body.codigo, 'tipo_arquivo');
        assert.strictEqual(arm.objetos.size, objetos);
        assert.strictEqual(db._docs(`atd_os/${id}/anexos`).length, 0);
        assert.strictEqual(db._doc('atd_os', id).fotos_total, 0);
    });

    test('POP e tecnico: fora da OS ou do POP = 404 na foto, no checklist e na lista', async () => {
        const id = await emExecucao(campo);
        for (const u of [campo2, campoOuro, ouro]) {
            const f = await chamar('post', `/api/atendimento/os/${id}/fotos`, u, { chave: chave(), conteudo_base64: JPG.toString('base64') });
            assert.ok([404, 403].includes(f.status), `${u.login} foto ${f.status}`);
            if (u !== ouro) assert.strictEqual(f.status, 404, `${u.login}`);
            const c = await chamar('post', `/api/atendimento/os/${id}/checklist`, u, { versao: 3, respostas: { serial_onu: 'x' } });
            if (u !== ouro) assert.strictEqual(c.status, 404, `${u.login} checklist`);
            const l = await chamar('get', `/api/atendimento/os/${id}/fotos`, u);
            assert.strictEqual(l.status, 404, `${u.login} lista`);
        }
        assert.strictEqual(db._docs(`atd_os/${id}/anexos`).length, 0);
        assert.deepStrictEqual(db._doc('atd_os', id).checklist, {});
        // o tecnico do POP OURO, na OS do POP dele, envia
        const idOuro = await emExecucao(campoOuro, 'o2', 'reparo');
        const ok = await chamar('post', `/api/atendimento/os/${idOuro}/fotos`, campoOuro, { chave: chave(), item_id: 'foto_potencia', conteudo_base64: JPG.toString('base64') });
        assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
    });
});

describe('revisao do PR da E3 (rotas)', () => {
    test('item 8: GET fotos tambem para quem despacha; item 5: remover so com os.despachar, auditado', async () => {
        const id = await emExecucao(campo);
        const f = await chamar('post', `/api/atendimento/os/${id}/fotos`, campo, { chave: chave(), conteudo_base64: JPG.toString('base64') });
        assert.strictEqual(f.status, 201);
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${id}/fotos`, atendente)).status, 200);
        const base = `/api/atendimento/os/${id}/fotos/${f.body.foto.id}/remover`;
        assert.strictEqual((await chamar('post', base, campo, { motivo: 'errada' })).status, 403);
        assert.strictEqual((await chamar('post', base, ouro, { motivo: 'errada' })).status, 404, 'POP de fora');
        const r = await chamar('post', base, atendente, { motivo: 'foto errada' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.os.fotos_total, 0);
        await esperar();
        const reg = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/atendimento/os/:id/fotos/:foto/remover' && d.resultado === 'ok');
        assert.ok(reg);
        assert.deepStrictEqual(reg.corpo, { motivo: 'foto errada' });
        assert.strictEqual(reg.alvo.foto, f.body.foto.id);
    });
});
