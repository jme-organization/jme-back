// test/redeRotas.test.js — rotas da fase D pela porta de verdade
//
// Prova (plano acoes-do-tecnico, "Como se prova que ficou pronto"):
//   - login fora do contrato = 404 ate para o dono; POP de outro usuario = 404;
//   - token legado e emergencia = 403 pessoa_obrigatoria (inclusive ONU);
//   - sessao offline = 409 sem chamada ao SGP;
//   - flags (REDE_ACOES_ENABLED, REDE_ACOES_SO_DONO, REDE_ESCRITA_POPS), recargas
//     e disjuntor global com aviso ao dono;
//   - papeis da resposta do dono: campo ve senha e derruba, pede MAC; interno troca MAC;
//   - auditoria com intencao + resultado na mesma correlacao e NENHUMA senha.
'use strict';

process.env.REDE_CONFIRMAR_ATE_MS = '200';
process.env.REDE_CONFIRMAR_CADA_MS = '10';
process.env.FTTX_CONFIRMAR_ATE_MS = '200';
process.env.FTTX_CONFIRMAR_CADA_MS = '10';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    sgp_contratos: {
        // Login da Central do Assinante diferente do PPPoE: nunca vale como login de rede.
        100: { id_contrato: 100, id_cliente: 10, pop_id: 1, contratoCentralLogin: 'central.jme' },
        200: { id_contrato: 200, id_cliente: 20, pop_id: 2, contratoCentralLogin: 'cli.ouro' },
    },
    sgp_clientes: {
        10: { id: 10, nome: 'Cliente JME', contratos: [{ id: 100, pop_id: 1, servicos: [{ id: 555, login: 'cli.jme' }, { id: 556, login: 'cli.jme2' }] }] },
        20: { id: 20, nome: 'Cliente OURO', contratos: [{ id: 200, pop_id: 2, servicos: [{ id: 655, login: 'cli.ouro' }] }] },
    },
    sgp_onus: { 7001: { id: 7001, login: 'cli.jme', phy_addr: '48575443AAAA0001', slot: 1, pon: 1, info_rx: '-20.1' } },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const H = require('./helpers/acessoApp');
const sgpRede = require('../services/sgpRede');
const guarda = require('../services/redeGuarda');
const disjuntor = require('../services/disjuntorRede');
const fttx = require('../services/fttxService');
const fttxOriginal = { ...fttx };

const SENHA = 'SenhaPppoe#123';
const SESSAO = { id: 'acct-1', desde: '2026-12-06 10:00:00', ip: '10.0.0.5', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };
const NOVA = { id: 'acct-2', desde: '2026-12-06 14:32:00', ip: '10.0.0.9', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };
const SERVICO = (login, mac = 'AA:BB:CC:00:00:01') => ({ id: login === 'cli.jme2' ? '556' : '555', login, mac, ip: null, grupo: 'fibra', plano: '7', tipo: 'internet' });

let silencio, app, sgp, avisos;
const u = {};
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['rede', 'fttx'] });
    u.dono = await H.gravarUsuario(db, { login: 'dono-d', nome: 'Dono', papeis: ['dono'] });
    u.campo = await H.gravarUsuario(db, { login: 'campo-d', nome: 'Caio Campo', papeis: ['tecnico_campo'] });
    u.interno = await H.gravarUsuario(db, { login: 'interno-d', nome: 'Ivo Interno', papeis: ['tecnico_interno'] });
    u.atendente = await H.gravarUsuario(db, { login: 'atend-d', nome: 'Ana Atende', papeis: ['atendente'] });
    u.ouro = await H.gravarUsuario(db, { login: 'ouro-d', nome: 'Oscar Ouro', papeis: ['tecnico_interno'], pops: ['OURO'] });
});
after(() => silencio.restaurar());

beforeEach(async () => {
    // Jobs do teste anterior terminam antes (maquina lenta de CI: ja_em_andamento).
    const redeJobs = require('../services/redeJobs');
    const fim = Date.now() + 3000;
    while (Date.now() < fim && redeJobs.listar({ limite: 100 }).some((j) => ['aceito', 'enviado'].includes(j.estado))) {
        await new Promise((ok) => setTimeout(ok, 10));
    }
    process.env.REDE_ACOES_ENABLED = 'true';
    process.env.REDE_ACOES_SO_DONO = 'false';
    delete process.env.REDE_ESCRITA_POPS;
    delete process.env.REDE_DISJUNTOR_MAX;
    delete process.env.PERMISSOES_ATIVAS;
    guarda._reiniciar();
    avisos = [];
    disjuntor._reiniciar({ avisar: async (evento, texto) => { avisos.push({ evento, texto }); } });
    sgp = { derrubadas: 0, macs: [], online: true, mac: 'AA:BB:CC:00:00:01' };
    // Depois de derrubar, o cliente reconecta (sessao NOVA): o job confirma na 1a leitura.
    sgpRede.sessaoDoLogin = async () => {
        if (!sgp.online) return { online: false, sessao: null, sessoes: [] };
        const s = sgp.derrubadas ? NOVA : SESSAO;
        return { online: true, sessao: s, sessoes: [s] };
    };
    sgpRede.derrubarSessao = async () => { sgp.derrubadas++; return { http: 200, texto: 'Servico Desconectado' }; };
    sgpRede.servicoAoVivo = async (contratoId, login, { comSenha = false } = {}) => {
        const s = { servico: SERVICO(login, sgp.mac) };
        if (comSenha) s.senha = SENHA;
        return s;
    };
    sgpRede.alterarMac = async (id, mac) => { sgp.macs.push({ id, mac }); sgp.mac = mac || ''; return { http: 200, texto: 'ok' }; };
    delete process.env.FTTX_MOTIVO_OBRIGATORIO;
    delete process.env.ACEITAR_TOKEN_LEGADO;
    Object.assign(fttx, fttxOriginal);
});

// OLT de mentira para as rotas de ONU de sempre (FTTX_ESCRITA_HABILITADA ligada).
function oltFalsa() {
    const estado = { comandos: [] };
    fttx.escritaHabilitada = () => true;
    fttx.acharOnu = async (id, phy) => ({ onu: { id, phy_addr: String(phy).toUpperCase(), slot: 1, pon: 1, login: 'cli.jme', info_rx: '-20.1' } });
    fttx.chamarFttx = async (caminho) => { estado.comandos.push(caminho); return { _vazio: true }; };
    fttx.listarOnus = async () => ({ onus: [{ id: 7001, phy_addr: '48575443AAAA0001', info_rx: '-20.1' }] });
    fttx.autorizarOnu = async () => { estado.comandos.push('autorizar'); return { msg: 'ok' }; };
    return estado;
}

const tok = (quem) => (typeof quem === 'string' ? quem : H.tokenPessoa(quem));
const post = (caminho, quem, corpo) => H.req(app, 'post', caminho).set('Authorization', `Bearer ${tok(quem)}`).send(corpo);
const get = (caminho, quem) => H.req(app, 'get', caminho).set('Authorization', `Bearer ${tok(quem)}`);
const derrubar = (quem, corpo = {}) => post('/api/rede/sessao/derrubar', quem, { contratoId: '100', login: 'cli.jme', ...corpo });
const esperar = (ms = 40) => new Promise((ok) => setTimeout(ok, ms));
// Espera o job sair de aceito/enviado (CI pode ser lento).
async function aguardarJob(id) {
    const redeJobs = require('../services/redeJobs');
    const fim = Date.now() + 3000;
    while (Date.now() < fim) {
        const j = await redeJobs.consultar(id);
        if (j && !['aceito', 'enviado'].includes(j.estado)) return j;
        await esperar(10);
    }
    return null;
}
const auditoriaDocs = () => db._docs('auditoria').map(([id, d]) => ({ id, ...d }));

describe('previa da gaveta', () => {
    test('tecnico de campo: derruba e ve senha (pode), MAC e desautorizar pedem permissao, ONU desligada', async () => {
        const r = await get('/api/rede/servico/100', u.campo);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.match(r.headers['cache-control'] || '', /no-store/);
        assert.strictEqual(r.body.login, 'cli.jme');
        assert.deepStrictEqual(r.body.logins, ['cli.jme', 'cli.jme2']);
        assert.strictEqual(r.body.contrato.pop, 'JME');
        assert.strictEqual(r.body.sessao.online, true);
        assert.strictEqual(r.body.servico.mac, 'AA:BB:CC:00:00:01');
        assert.strictEqual(r.body.onu.onuId, '7001');
        assert.strictEqual(r.body.onu.serial, '48575443AAAA0001');
        const a = r.body.acoes;
        assert.strictEqual(a.derrubar.estado, 'pode');
        assert.strictEqual(a.senha.estado, 'pode');
        assert.strictEqual(a.mac.estado, 'pedir');
        assert.strictEqual(a.desautorizar.estado, 'nao');      // FTTX_ESCRITA_HABILITADA desligada
        assert.strictEqual(a.desautorizar.motivo, 'onu_desligada');
        assert.strictEqual(a.autorizar.estado, 'nao');
        assert.doesNotMatch(JSON.stringify(r.body), new RegExp(SENHA));
    });

    test('so dono ligado: o tecnico nao ve botao de escrita; offline: derrubar some', async () => {
        delete process.env.REDE_ACOES_SO_DONO;
        const r = await get('/api/rede/servico/100', u.interno);
        assert.deepStrictEqual(r.body.acoes.derrubar, { estado: 'nao', motivo: 'so_dono' });
        assert.notStrictEqual(r.body.acoes.reset.motivo, 'so_dono', 'previa da ONU segue as travas de /api/fttx');
        assert.strictEqual(r.body.acoes.senha.estado, 'pode', 'ver senha nao e escrita');
        sgp.online = false;
        const d = await get('/api/rede/servico/100', u.dono);
        assert.deepStrictEqual(d.body.acoes.derrubar, { estado: 'nao', motivo: 'offline' });
    });

    test('login de outro contrato = 404 ate para o dono; POP de outro usuario = 404; POP dele = 200', async () => {
        assert.strictEqual((await get('/api/rede/servico/100?login=cli.ouro', u.dono)).status, 404);
        assert.strictEqual((await get('/api/rede/servico/999', u.dono)).status, 404);
        assert.strictEqual((await get('/api/rede/servico/100', u.ouro)).status, 404);
        const dele = await get('/api/rede/servico/200', u.ouro);
        assert.strictEqual(dele.status, 200, 'o /api/rede (aviso de queda, lista do painel) nao tranca os filhos');
    });
});

describe('derrubar sessao', () => {
    test('dono: 202, job confirma pela leitura de volta, um envio so', async () => {
        const r = await derrubar(u.dono, { motivo: 'cliente sem internet', chave: 'k1' });
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
        assert.strictEqual(r.body.job.estado, 'aceito');
        await aguardarJob(r.body.job.id);
        const j = await get(`/api/rede/job/${r.body.job.id}`, u.dono);
        assert.strictEqual(j.body.job.estado, 'confirmado');
        assert.match(j.body.job.mensagem, /Reconectou as 14:32, IP 10\.0\.0\.9/);
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('login fora do contrato = 404 ate para o dono, e nada e enviado', async () => {
        const r = await derrubar(u.dono, { login: 'cli.ouro' });
        assert.strictEqual(r.status, 404);
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('POP de outro usuario = 404 (porta); no POP dele passa', async () => {
        assert.strictEqual((await derrubar(u.ouro)).status, 404);
        const r = await post('/api/rede/sessao/derrubar', u.ouro, { contratoId: '200', login: 'cli.ouro' });
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    });

    test('token legado e entrada de emergencia nao usam as acoes NOVAS; emergencia tambem nao mexe em ONU', async () => {
        oltFalsa();
        for (const t of [H.tokenLegado(), H.tokenEmergencia()]) {
            const r = await derrubar(t);
            assert.strictEqual(r.status, 403);
            assert.strictEqual(r.body.codigo, 'pessoa_obrigatoria');
            const m = await post('/api/rede/servico/mac', t, { contratoId: '100', login: 'cli.jme', mac: '02:11:22:33:44:55', confirmacao: '4455', motivo: 'roteador novo' });
            assert.strictEqual(m.body.codigo, 'pessoa_obrigatoria');
            const s = await post('/api/rede/servico/senha', t, { contratoId: '100', login: 'cli.jme' });
            assert.strictEqual(s.body.codigo, 'pessoa_obrigatoria');
        }
        const onu = await post('/api/fttx/operacao', H.tokenEmergencia(), { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(onu.status, 403);
        assert.strictEqual(onu.body.codigo, 'pessoa_obrigatoria');
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('login do contrato que nao esta mais nos servicos AO VIVO = 404; em dois servicos = 409; nada enviado', async () => {
        sgpRede.servicoAoVivo = async () => ({ erro: 'servico_nao_encontrado' });
        const r = await derrubar(u.dono);
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.codigo, 'servico_nao_encontrado');
        sgpRede.servicoAoVivo = async () => ({ erro: 'servico_ambiguo' });
        assert.strictEqual((await derrubar(u.dono)).body.codigo, 'servico_ambiguo');
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('contratoCentralLogin (Central do Assinante) nao e login de rede', async () => {
        const p = await get('/api/rede/servico/100', u.dono);
        assert.ok(!p.body.logins.includes('central.jme'));
        assert.strictEqual((await derrubar(u.dono, { login: 'central.jme' })).status, 404);
    });

    test('mesma chave com pedido diferente = 409 chave_reutilizada', async () => {
        assert.strictEqual((await derrubar(u.dono, { chave: 'k-reuso' })).status, 202);
        const r = await post('/api/rede/servico/mac', u.dono, { contratoId: '100', login: 'cli.jme', mac: '02:11:22:33:44:55', confirmacao: '4455', motivo: 'roteador novo', chave: 'k-reuso' });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'chave_reutilizada');
    });

    test('sessao offline = 409 e nenhuma chamada de escrita ao SGP', async () => {
        sgp.online = false;
        const r = await derrubar(u.dono);
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'ja_offline');
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('REDE_ACOES_ENABLED desligada = 503; so dono = 403 para o tecnico, dono passa', async () => {
        delete process.env.REDE_ACOES_ENABLED;
        assert.strictEqual((await derrubar(u.dono)).body.codigo, 'rede_desligada');
        process.env.REDE_ACOES_ENABLED = 'true';
        delete process.env.REDE_ACOES_SO_DONO;
        const t = await derrubar(u.campo);
        assert.strictEqual(t.status, 403);
        assert.strictEqual(t.body.codigo, 'so_dono');
        assert.strictEqual((await derrubar(u.dono)).status, 202);
    });

    test('REDE_ESCRITA_POPS restrita: tecnico fora da lista = 403; padrao (vazio) = todos', async () => {
        process.env.REDE_ESCRITA_POPS = 'OURO';
        const t = await derrubar(u.campo);
        assert.strictEqual(t.status, 403);
        assert.strictEqual(t.body.codigo, 'pop_sem_escrita');
        assert.strictEqual((await derrubar(u.dono)).status, 202, 'acesso total nao entra na lista');
        await esperar();
        guarda._reiniciar();
        delete process.env.REDE_ESCRITA_POPS;
        assert.strictEqual((await derrubar(u.campo)).status, 202);
    });

    test('recargas: mesmo login em 2 min = 409 cedo_demais; mesma chave = mesmo job (sem recarga)', async () => {
        const a = await derrubar(u.dono, { chave: 'dup' });
        const b = await derrubar(u.dono, { chave: 'dup' });
        assert.strictEqual(b.status, 202);
        assert.strictEqual(b.body.job.id, a.body.job.id);
        assert.strictEqual(b.body.reaproveitado, true);
        const c = await derrubar(u.dono, { chave: 'outra' });
        assert.strictEqual(c.status, 409);
        assert.strictEqual(c.body.codigo, 'cedo_demais');
        assert.ok(c.body.esperaS > 0);
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('recarga por pessoa (sem acesso total): 10 em 10 min', () => {
        let agora = 1_000_000;
        guarda._reiniciar({ relogio: () => agora });
        const { max, janelaMs } = guarda.RECARGAS.derrubarPessoa;
        for (let i = 0; i < max; i++) { assert.ok(guarda.cabe('p', max, janelaMs).ok); guarda.marcar('p'); }
        const cheio = guarda.cabe('p', max, janelaMs);
        assert.strictEqual(cheio.ok, false);
        assert.ok(cheio.esperaS >= janelaMs / 1000 && cheio.esperaS <= janelaMs / 1000 + 1, String(cheio.esperaS));
        agora += janelaMs + 1;
        assert.ok(guarda.cabe('p', max, janelaMs).ok);
    });

    test('disjuntor: estado gravado no Firestore e retomado depois de um restart', async () => {
        process.env.REDE_DISJUNTOR_MAX = '1';
        disjuntor._reiniciar({ avisar: async () => {}, db });
        disjuntor.registrar({ acao: 'a' });
        disjuntor.registrar({ acao: 'b' });
        assert.ok(disjuntor.pausado());
        await disjuntor._ultimaGravacao();                      // gravacao em segundo plano
        const gravado = db._doc('config', 'disjuntor_rede');
        assert.strictEqual(gravado.marcas.length, 2);
        assert.ok(gravado.pausadoAte > Date.now());
        disjuntor._reiniciar({ avisar: async () => {} });       // "restart": memoria zerada
        assert.strictEqual(disjuntor.pausado(), null);
        await disjuntor.carregar(db);
        assert.ok(disjuntor.pausado(), 'a pausa voltou do Firestore');
        assert.strictEqual(disjuntor.estado().contagem, 2);
        const t = await derrubar(u.campo);
        assert.strictEqual(t.body.codigo, 'rede_pausada');
        await db.collection('config').doc('disjuntor_rede').set({ marcas: [], pausadoAte: 0 });
    });

    test('disjuntor: passou do teto = pausa para quem nao tem acesso total + aviso ao dono; dono segue', async () => {
        process.env.REDE_DISJUNTOR_MAX = '2';
        for (const [contratoId, login] of [['100', 'cli.jme'], ['100', 'cli.jme2'], ['200', 'cli.ouro']]) {
            const r = await post('/api/rede/sessao/derrubar', u.dono, { contratoId, login });
            assert.strictEqual(r.status, 202, JSON.stringify(r.body));
        }
        await esperar();
        assert.strictEqual(avisos.length, 1);
        assert.strictEqual(avisos[0].evento, 'rede_disjuntor');
        assert.match(avisos[0].texto, /PAUSADA/);
        guarda._reiniciar();
        const t = await derrubar(u.campo);
        assert.strictEqual(t.status, 503);
        assert.strictEqual(t.body.codigo, 'rede_pausada');
        oltFalsa();
        // Revisao 2, item 2: nas rotas de ONU de hoje o disjuntor so CONTA (padrao).
        const antes = disjuntor.estado().contagem;
        const onu = await post('/api/fttx/operacao', u.campo, { comando: 'resetar', onuId: 7501, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(onu.status, 202, JSON.stringify(onu.body));
        assert.strictEqual(disjuntor.estado().contagem, antes + 1, 'contou');
        process.env.REDE_DISJUNTOR_ONU = 'true';
        try {
            const onu2 = await post('/api/fttx/operacao', u.campo, { comando: 'resetar', onuId: 7502, phyAddr: '48575443AAAA0001' });
            assert.strictEqual(onu2.body.codigo, 'rede_pausada', 'com REDE_DISJUNTOR_ONU=true, pausa tambem a ONU');
        } finally { delete process.env.REDE_DISJUNTOR_ONU; }
        assert.strictEqual((await derrubar(u.dono)).status, 202, 'acesso total nao e barrado');
    });

    test('reserva antes do await: SGP mudo devolve a recarga e o disjuntor; dois cliques simultaneos = um so', async () => {
        sgpRede.sessaoDoLogin = async () => ({ erro: 'sgp_indisponivel' });
        const antes = disjuntor.estado().contagem;
        assert.strictEqual((await derrubar(u.campo)).status, 502);
        assert.strictEqual(disjuntor.estado().contagem, antes, 'disjuntor desfeito');
        assert.ok(guarda.cabe('derrubar:login:cli.jme', 1, 120000).ok, 'recarga do login desfeita');
        assert.ok(guarda.cabe(`derrubar:pessoa:${u.campo.id}`, 1, 600000).ok, 'recarga da pessoa desfeita');

        sgpRede.sessaoDoLogin = async () => {
            await esperar(15);                                  // leitura lenta: as duas requisicoes se cruzam
            return { online: true, sessao: SESSAO, sessoes: [SESSAO] };
        };
        const [a, b] = await Promise.all([derrubar(u.campo, { chave: 'c1' }), derrubar(u.campo, { chave: 'c2' })]);
        const status = [a.status, b.status].sort();
        assert.deepStrictEqual(status, [202, 409], JSON.stringify([a.body, b.body]));
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('Firestore fora na conferencia da chave = 503 e nada enviado', async () => {
        const redeJobs = require('../services/redeJobs');
        const quebrado = {
            collection: (n) => (n === 'log_rede'
                ? { where: () => ({ limit: () => ({ get: async () => { throw new Error('firestore fora'); } }) }), doc: () => db.collection(n).doc('x') }
                : db.collection(n)),
        };
        redeJobs.usarDb(quebrado);
        try {
            const r = await derrubar(u.dono, { chave: 'k-fs' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.codigo, 'conferencia_indisponivel');
            assert.strictEqual(sgp.derrubadas, 0);
        } finally { redeJobs.usarDb(db); }
    });
});

describe('trocar MAC', () => {
    const corpo = (extra = {}) => ({ contratoId: '100', login: 'cli.jme', mac: '02-11-22-33-44-55', confirmacao: '4455', motivo: 'roteador novo', ...extra });

    test('tecnico de campo pede permissao (resposta 2 do dono); interno troca com motivo', async () => {
        const c = await post('/api/rede/servico/mac', u.campo, corpo());
        assert.strictEqual(c.status, 403);
        assert.strictEqual(c.body.codigo, 'precisa_permissao');
        assert.strictEqual(c.body.permissao, 'rede.trocar_mac');
        assert.strictEqual(c.body.alvo, 'contrato:100');
        const semMotivo = await post('/api/rede/servico/mac', u.interno, corpo({ motivo: '' }));
        assert.strictEqual(semMotivo.status, 400);
        const r = await post('/api/rede/servico/mac', u.interno, corpo());
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
        assert.strictEqual(r.body.antes.mac, 'AA:BB:CC:00:00:01', 'para o "voltar ao MAC anterior"');
        await aguardarJob(r.body.job.id);
        assert.deepStrictEqual(sgp.macs, [{ id: '555', mac: '02:11:22:33:44:55' }]);
        const j = await get(`/api/rede/job/${r.body.job.id}`, u.interno);
        assert.strictEqual(j.body.job.estado, 'confirmado', JSON.stringify(j.body));
    });

    test('confirmacao digitada conferida no servidor; MAC invalido e MAC igual nao enviam nada', async () => {
        assert.strictEqual((await post('/api/rede/servico/mac', u.dono, corpo({ confirmacao: '0000' }))).body.codigo, 'confirmacao_invalida');
        assert.strictEqual((await post('/api/rede/servico/mac', u.dono, corpo({ mac: 'lixo' }))).body.codigo, 'mac_invalido');
        const igual = await post('/api/rede/servico/mac', u.dono, corpo({ mac: 'aa:bb:cc:00:00:01', confirmacao: '0001' }));
        assert.strictEqual(igual.status, 409);
        assert.strictEqual(igual.body.codigo, 'mac_igual');
        assert.strictEqual((await post('/api/rede/servico/mac', u.dono, corpo({ mac: undefined, limpar: true, confirmacao: 'apagar' }))).status, 400);
        const limpar = await post('/api/rede/servico/mac', u.dono, corpo({ mac: undefined, limpar: true, confirmacao: 'limpar' }));
        assert.strictEqual(limpar.status, 202, JSON.stringify(limpar.body));
        await aguardarJob(limpar.body.job.id);
        assert.deepStrictEqual(sgp.macs, [{ id: '555', mac: null }]);
    });
});

describe('ver senha PPPoE: recarga por pessoa', () => {
    test('10 em 10 min; a 11a = 429 e o dono e avisado uma vez so por janela', async () => {
        const avisosSenha = [];
        guarda._reiniciar({ avisar: async (evento, texto) => { avisosSenha.push({ evento, texto }); } });
        for (let i = 0; i < 10; i++) {
            assert.strictEqual((await post('/api/rede/servico/senha', u.campo, { contratoId: '100', login: 'cli.jme' })).status, 200, `visualizacao ${i + 1}`);
        }
        const r = await post('/api/rede/servico/senha', u.campo, { contratoId: '100', login: 'cli.jme' });
        assert.strictEqual(r.status, 429);
        assert.strictEqual(r.body.codigo, 'limite_pessoa');
        await post('/api/rede/servico/senha', u.campo, { contratoId: '100', login: 'cli.jme' });
        await esperar(10);
        assert.strictEqual(avisosSenha.length, 1);
        assert.strictEqual(avisosSenha[0].evento, 'rede_senha_excesso');
        assert.match(avisosSenha[0].texto, /Caio Campo/);
        assert.doesNotMatch(avisosSenha[0].texto, new RegExp(SENHA.replace(/[#]/g, '\\$&')));
    });
});

describe('ver senha PPPoE', () => {
    test('tecnico de campo ve (resposta 4 do dono), sem cache; auditoria tem intencao + resultado e nenhuma senha', async () => {
        const antes = auditoriaDocs().length;
        const r = await post('/api/rede/servico/senha', u.campo, { contratoId: '100', login: 'CLI.JME' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.senha, SENHA);
        assert.strictEqual(r.body.login, 'cli.jme');
        assert.match(r.headers['cache-control'], /no-store/);
        await esperar();
        const novos = auditoriaDocs().slice(antes).filter((d) => d.caminho === '/api/rede/servico/senha');
        const intencao = novos.find((d) => d.fase === 'intencao');
        const resultado = novos.find((d) => d.fase === 'resultado');
        assert.ok(intencao && resultado, JSON.stringify(novos));
        assert.strictEqual(intencao.correlacao, resultado.correlacao);
        assert.strictEqual(resultado.acao, 'senha_pppoe.ver');
        assert.strictEqual(resultado.nome, 'Caio Campo');
        assert.strictEqual(resultado.alvo.contrato, '100');
        assert.strictEqual(resultado.pop, 'JME');
        assert.doesNotMatch(JSON.stringify(auditoriaDocs()), new RegExp(SENHA.replace(/[#]/g, '\\$&')));
    });

    test('atendente pede permissao por cliente; desligado = 503', async () => {
        const r = await post('/api/rede/servico/senha', u.atendente, { contratoId: '100', login: 'cli.jme' });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'precisa_permissao');
        assert.strictEqual(r.body.alvo, 'contrato:100');
        delete process.env.REDE_ACOES_ENABLED;
        assert.strictEqual((await post('/api/rede/servico/senha', u.dono, { contratoId: '100', login: 'cli.jme' })).status, 503);
    });
});

describe('ONU pelas rotas de sempre (fttx): comportamento de hoje nao muda (revisao do PR #69)', () => {
    test('token legado (ACEITAR_TOKEN_LEGADO padrao) ainda reinicia, desautoriza e autoriza; com =false, nao', async () => {
        const olt = oltFalsa();
        const t = H.tokenLegado();
        const reset = await post('/api/fttx/operacao', t, { comando: 'resetar', onuId: 7101, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(reset.status, 202, JSON.stringify(reset.body));
        const des = await post('/api/fttx/operacao', t, { comando: 'desautorizar', onuId: 7101, phyAddr: '48575443AAAA0001', confirmacao: '0001' });
        assert.strictEqual(des.status, 202, JSON.stringify(des.body));
        fttx.listarOnus = async () => ({ onus: [] });
        const aut = await post('/api/fttx/autorizar', t, { serial: '48575443BBBB0009', slot: 1, pon: 1 });
        assert.strictEqual(aut.status, 202, JSON.stringify(aut.body));
        // Os jobs rodam assincronos: espera os comandos chegarem na OLT falsa (CI lento).
        for (const fim = Date.now() + 3000; olt.comandos.length < 2 && Date.now() < fim;) await esperar(10);
        assert.ok(olt.comandos.length >= 2, `comandos na OLT: ${olt.comandos.length}`);
        process.env.ACEITAR_TOKEN_LEGADO = 'false';
        const depois = await post('/api/fttx/operacao', t, { comando: 'resetar', onuId: 7101, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(depois.status, 401, 'legado desligado (fase C3) nem passa do login');
        assert.strictEqual(guarda.legadoAceito(), false);
    });

    test('motivo: padrao aceita sem motivo e registra "(sem motivo — painel antigo)"; FTTX_MOTIVO_OBRIGATORIO=true exige', async () => {
        oltFalsa();
        const antes = auditoriaDocs().length;
        const d = await post('/api/fttx/operacao', u.dono, { comando: 'desautorizar', onuId: 7201, phyAddr: '48575443AAAA0001', confirmacao: '0001' });
        assert.strictEqual(d.status, 202, JSON.stringify(d.body));
        assert.strictEqual(d.body.job.motivo, '(sem motivo — painel antigo)');
        await esperar();
        const res = auditoriaDocs().slice(antes).find((x) => x.caminho === '/api/fttx/operacao' && x.fase === 'resultado');
        assert.strictEqual(res.motivo_acao, '(sem motivo — painel antigo)');

        process.env.FTTX_MOTIVO_OBRIGATORIO = 'true';
        const d2 = await post('/api/fttx/operacao', u.dono, { comando: 'desautorizar', onuId: 7201, phyAddr: '48575443AAAA0001', confirmacao: '0001' });
        assert.strictEqual(d2.status, 400);
        assert.strictEqual(d2.body.codigo, 'motivo_invalido');
        const a = await post('/api/fttx/autorizar', u.dono, { serial: '48575443BBBB0009', slot: 1, pon: 1 });
        assert.strictEqual(a.body.codigo, 'motivo_invalido');
    });

    test('ONU: chave e recarga de reset persistidas no log_fttx (sobrevivem a restart); Firestore fora = 503', async () => {
        const fttxJobs = require('../services/fttxJobs');
        oltFalsa();
        const hash = fttxJobs.hashDoPedido('resetar', { onuId: 7601, phyAddr: '48575443AAAA0001' });
        await db.collection('log_fttx').doc('job-antigo').set({ id: 'job-antigo', comando: 'resetar', estado: 'confirmado', onuId: 7601, phyAddr: '48575443AAAA0001', criadoEm: new Date().toISOString(), chave: 'legado|k-onu', hash });
        const mesma = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7601, phyAddr: '48575443AAAA0001', chave: 'k-onu' });
        assert.strictEqual(mesma.status, 202);
        assert.strictEqual(mesma.body.job.id, 'job-antigo');
        assert.strictEqual(mesma.body.reaproveitado, true);
        const outra = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7602, phyAddr: '48575443AAAA0001', chave: 'k-onu' });
        assert.strictEqual(outra.body.codigo, 'chave_reutilizada');
        // Recarga do reset vinda do log_fttx (memoria vazia, como depois de restart).
        const cedo = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7601, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(cedo.status, 409);
        assert.strictEqual(cedo.body.codigo, 'cedo_demais');
        // O painel usa chave fixa por alvo: chave de 3 h atras NAO devolve o job velho.
        const tresHoras = new Date(Date.now() - 3 * 3600000).toISOString();
        await db.collection('log_fttx').doc('job-velho').set({ id: 'job-velho', comando: 'resetar', estado: 'confirmado', onuId: 7606, phyAddr: '48575443AAAA0001', criadoEm: tresHoras, terminadoEm: tresHoras, chave: 'legado|resetar:7606', hash: fttxJobs.hashDoPedido('resetar', { onuId: 7606, phyAddr: '48575443AAAA0001' }) });
        const semana = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7606, phyAddr: '48575443AAAA0001', chave: 'resetar:7606' });
        assert.strictEqual(semana.status, 202);
        assert.notStrictEqual(semana.body.job.id, 'job-velho');
        assert.ok(!semana.body.reaproveitado);
        const novo = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7603, phyAddr: '48575443AAAA0001', chave: 'k-novo' });
        assert.strictEqual(novo.status, 202);
        await esperar();
        assert.ok(db._docs('log_fttx').some(([, d]) => d.chave === 'legado|k-novo' && d.hash), 'chave e hash gravados');

        const quebrado = {
            collection: (n) => (n === 'log_fttx'
                ? { where: () => ({ limit: () => ({ get: async () => { throw new Error('firestore fora'); } }) }), doc: (id) => db.collection(n).doc(id) }
                : db.collection(n)),
        };
        fttxJobs.usarDb(quebrado);
        try {
            const r = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7604, phyAddr: '48575443AAAA0001', chave: 'k-fs' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.codigo, 'conferencia_indisponivel');
            const r2 = await post('/api/fttx/operacao', H.tokenLegado(), { comando: 'resetar', onuId: 7605, phyAddr: '48575443AAAA0001' });
            assert.strictEqual(r2.status, 503, 'sem conseguir conferir a recarga, nao reinicia');
            assert.ok(guarda.cabe('reset:onu:7605', 1, 300000).ok, 'reserva da recarga desfeita');
        } finally { fttxJobs.usarDb(db); }
    });

    test('so dono NAO vale para ONU: o tecnico de campo reinicia como hoje', async () => {
        delete process.env.REDE_ACOES_SO_DONO;
        oltFalsa();
        const r = await post('/api/fttx/operacao', u.campo, { comando: 'resetar', onuId: 7301, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    });
});
