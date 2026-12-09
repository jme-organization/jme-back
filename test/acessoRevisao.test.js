// test/acessoRevisao.test.js — correcoes da revisao de seguranca da fase C
// (PR #66; decisoes em .specs/planos/acesso-e-auditoria.md, "Revisao de seguranca").
// Cada describe leva o numero do achado. O item 1 (POP de rede derivado no
// servidor) esta no test/permissoes.test.js, "escopo de POP no servidor".
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const DIA = 86400000;
const isoBrt = (ms) => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);

const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    sgp_contratos: {
        100: { id_cliente: '10', pop_id: 1, contratoCentralLogin: 'cli.jme' },
        200: { id_cliente: '20', pop_id: 2, contratoCentralLogin: 'cli.ouro' },
    },
    sgp_onus: {
        7001: { id: 7001, login: 'cli.jme', phy_addr: '48575443AAAA0001', olt_name: 'OLT1', slot: 1, pon: 1 },
        7002: { id: 7002, login: 'cli.ouro', phy_addr: '48575443AAAA0002', olt_name: 'OLT1', slot: 2, pon: 3 },
    },
    clientes: {
        77: { nome: 'Cliente', dia_vencimento: 10, sgp_contrato: 200 },
        500: { nome: 'Com CPF', cpf: '123.456.789-09', dia_vencimento: 10 },
    },
    promessas: {
        'p-velha': { data_promessa: isoBrt(Date.now() - 10 * DIA), status: 'pendente' },
        'p-hoje': { data_promessa: isoBrt(Date.now()), status: 'pendente' },
        'p-lixo': { data_promessa: 'semana que vem', status: 'pendente' },
        'p-sem-data': { status: 'pendente' },
    },
    log_fttx: {
        'job-outro': { id: 'job-outro', comando: 'resetar', estado: 'confirmado', usuario_id: 'outra-pessoa' },
        'job-meu': { id: 'job-meu', comando: 'resetar', estado: 'confirmado', usuario_id: 'tec-ouro' },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

const H = require('./helpers/acessoApp');
const senhas = require('../services/senha');
const pedidos = require('../services/pedidosPermissao');
const avisoDono = require('../services/avisoDono');
const auth = require('../routes/auth');
const fttx = require('../services/fttxService');
const fttxJobs = require('../services/fttxJobs');
const sgp = require('../services/sgpService');
const olt = require('../services/oltHuawei');
const { resolverAcesso, PAPEIS } = require('../config/papeis');
const { diasDoCiclo, alvoObrigatorio } = require('../config/permissoesRotas');
const { chaveDoAlvo } = require('../middleware/permissao');

let silencio, app;
const enviados = [];
const DONO = { id: 'dono-rev', nome: 'Dono', acesso: resolverAcesso({ papeis: ['dono'] }) };

before(() => {
    silencio = capturarConsole();
    avisoDono.configurar({
        getClient: () => ({ sendMessage: async (para, texto) => { enviados.push({ para, texto }); } }),
        administradores: ['5599999990000@c.us'],
    });
    app = H.montarApp(db, { reais: ['auth', 'usuarios', 'permissoes', 'fttx', 'olt', 'sgp'] });
});
after(() => { silencio.restaurar(); avisoDono.configurar({}); });
beforeEach(() => {
    for (const k of ['PERMISSOES_ATIVAS', 'ACEITAR_TOKEN_LEGADO', 'LOGIN_EMERGENCIA', 'AUDITORIA_ATIVA']) delete process.env[k];
    auth._limparErrosLogin();
    auth._definirRelogio(null);
});

const chamar = (metodo, caminho, token, corpo = {}) => {
    const r = H.req(app, metodo, caminho);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return r.send(corpo);
};
const auditoriaDe = (filtro) => db._docs('auditoria').map(([, d]) => d).filter(filtro);
const tique = () => new Promise((ok) => setTimeout(ok, 20));
async function aprovado(usuario, permissao, { alvo = null, parametros = {}, validade } = {}) {
    const p = await pedidos.criar(db, { usuario: { id: usuario, nome: usuario }, permissao, alvo, parametros, motivo: 'teste da revisao' });
    await pedidos.decidir(db, p.id, { aprovar: true, validade, ator: DONO });
    return p.id;
}
const statusDoPedido = (id) => db._doc('pedidos_permissao', id).status;

describe('2. limite retroativo calculado do ciclo :ref / data da promessa', () => {
    test('diasDoCiclo: ciclo atual e futuro = 0; anterior = dias desde o vencimento (>= 1); ilegivel = teto', () => {
        const agora = Date.parse('2026-12-20T15:00:00Z');   // dia 20: ciclo do dia 10 ja e 12/2026
        assert.strictEqual(diasDoCiclo('12-2026', 10, agora), 0);
        assert.strictEqual(diasDoCiclo('12/2026', 10, agora), 0, 'MM/AAAA tambem');
        assert.strictEqual(diasDoCiclo('01-2027', 10, agora), 0, 'o proximo ciclo (adiantado) passa');
        assert.strictEqual(diasDoCiclo('02-2027', 10, agora), 3650, 'depois do proximo: pede permissao (decisao do dono)');
        assert.strictEqual(diasDoCiclo('11-2026', 10, agora), 40, '10/11 -> 20/12');
        assert.strictEqual(diasDoCiclo('11-2026', 30, agora), 20, 'vencimento dia 30');
        assert.strictEqual(diasDoCiclo('02-2026', 30, agora) > 290, true, 'fevereiro: dia 30 vira 28');
        for (const lixo of ['lixo', '13-2026', '', undefined, '9-26']) assert.strictEqual(diasDoCiclo(lixo, 10, agora), 3650, String(lixo));
        // dia 5: o ciclo do dia 10 ainda e o do mes anterior (getCicloAtual), entao ele e o atual
        const cedo = Date.parse('2026-12-05T15:00:00Z');
        assert.strictEqual(diasDoCiclo('11-2026', 10, cedo), 0);
        assert.ok(diasDoCiclo('10-2026', 10, cedo) >= 1);
    });

    test('data_pagamento no corpo (que o handler ignora) nao conta; o :ref conta', async () => {
        const campo = await H.gravarUsuario(db, { login: 'campo-ref', papeis: ['tecnico_campo'] });
        const t = H.tokenPessoa(campo);
        const longe = isoBrt(Date.now() - 400 * DIA);
        const atual = await chamar('post', `/api/clientes/77/historico/${H.refCiclo()}/pagar`, t, { data_pagamento: longe });
        assert.strictEqual(atual.status, 200, 'ciclo atual passa, qualquer data_pagamento');
        const velho = await chamar('post', `/api/clientes/77/historico/${H.refCiclo(10, 1)}/pagar`, t, {});
        assert.strictEqual(velho.status, 403, 'ciclo anterior sem data nenhuma no corpo');
        assert.strictEqual(velho.body.limite.chave, 'baixar.retroativo_dias');
        assert.ok(velho.body.limite.pedido >= 1);
    });

    test('promessa: vencida ha 10 dias = 10 dias retroativos; promessa de hoje passa', async () => {
        const campo = await H.gravarUsuario(db, { login: 'campo-prom', papeis: ['tecnico_campo'] });
        const t = H.tokenPessoa(campo);
        assert.strictEqual((await chamar('post', '/api/promessas/p-hoje/pago', t)).status, 200);
        const velha = await chamar('post', '/api/promessas/p-velha/pago', t);
        assert.strictEqual(velha.status, 403);
        assert.deepStrictEqual(velha.body.limite, { chave: 'baixar.retroativo_dias', maximo: 0, pedido: 10 });
        assert.strictEqual(velha.body.alvo, 'promessa:p-velha');
    });
});

describe('3. pedido aprovado nao pula o limite; so sobe o teto ate o aprovado', () => {
    test('sem a permissao: 403 ja traz os parametros; aprovado sem dias nao cobre ciclo anterior', async () => {
        const tec = await H.gravarUsuario(db, { login: 'interno-lim', papeis: ['tecnico_interno'] });
        const t = H.tokenPessoa(tec);
        const velho = H.refCiclo(10, 1);
        const sem = await chamar('post', `/api/clientes/77/historico/${velho}/pagar`, t);
        assert.strictEqual(sem.status, 403);
        assert.strictEqual(sem.body.permissao, 'baixar');
        const dias = sem.body.parametros.retroativo_dias;
        assert.ok(dias >= 1, 'o 403 de "falta a permissao" ja carrega os parametros do limite');

        await aprovado('interno-lim', 'baixar', { alvo: 'cliente_id:77', validade: new Date(Date.now() + DIA).toISOString() });
        assert.strictEqual((await chamar('post', `/api/clientes/77/historico/${H.refCiclo()}/pagar`, t)).status, 200, 'ciclo atual: cabe no limite 0');
        const barrada = await chamar('post', `/api/clientes/77/historico/${velho}/pagar`, t);
        assert.strictEqual(barrada.status, 403, 'o pedido sem dias nao vira passe livre para ciclo velho');
        assert.deepStrictEqual(barrada.body.limite, { chave: 'baixar.retroativo_dias', maximo: 0, pedido: dias });

        const p = await aprovado('interno-lim', 'baixar', { alvo: 'cliente_id:77', parametros: { retroativo_dias: dias } });
        assert.strictEqual((await chamar('post', `/api/clientes/77/historico/${velho}/pagar`, t)).status, 200);
        await tique();
        assert.strictEqual(statusDoPedido(p), 'usado');
    });

    test('com a permissao e limite 3: aprovado com 3 dias nao cobre ciclo de 30+ dias', async () => {
        const rec = await H.gravarUsuario(db, { login: 'receb-3', papeis: ['recebedor'], limites: { 'baixar.retroativo_dias': 3 } });
        const t = H.tokenPessoa(rec);
        await aprovado('receb-3', 'baixar', { alvo: 'cliente_id:77', parametros: { retroativo_dias: 3 } });
        const r = await chamar('post', `/api/clientes/77/historico/${H.refCiclo(10, 2)}/pagar`, t);
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.limite.maximo, 3);
    });
});

describe('4. alvo obrigatorio, "sem alvo = qualquer" e validade com teto', () => {
    test('permissao que so existe com alvo: pedido sem alvo = 400', async () => {
        assert.strictEqual(alvoObrigatorio('estorno'), true);
        assert.strictEqual(alvoObrigatorio('rede.autorizar_onu'), true);
        assert.strictEqual(alvoObrigatorio('cliente.status'), false, 'tem rota sem alvo (/api/sgp/confirmar)');
        await assert.rejects(pedidos.criar(db, { usuario: { id: 'x' }, permissao: 'estorno', motivo: 'sem alvo nenhum' }), { codigo: 'alvo_obrigatorio' });
        const t = H.tokenPessoa(await H.gravarUsuario(db, { login: 'pede-sem-alvo', papeis: ['tecnico_campo'] }));
        const r = await chamar('post', '/api/permissoes/pedidos', t, { permissao: 'rede.autorizar_onu', motivo: 'subir a ONU nova' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.codigo, 'alvo_obrigatorio');
    });

    test('pedido sem alvo nao vale em rota com alvo; a API mostra "sem alvo = qualquer"', async () => {
        const tec = await H.gravarUsuario(db, { login: 'interno-qq', papeis: ['tecnico_interno'] });
        const id = await aprovado('interno-qq', 'baixar');
        const r = await chamar('post', `/api/clientes/77/historico/${H.refCiclo()}/pagar`, H.tokenPessoa(tec));
        assert.strictEqual(r.status, 403);
        assert.strictEqual(statusDoPedido(id), 'aprovado', 'nao foi gasto');
        const lista = await pedidos.listar(db, { usuario_id: 'interno-qq' });
        assert.strictEqual(lista.find((p) => p.id === id).alcance, 'sem alvo = qualquer');
        const comAlvo = await pedidos.criar(db, { usuario: { id: 'y' }, permissao: 'estorno', alvo: 'cliente_id:1', motivo: 'acerto do mes' });
        assert.strictEqual(comAlvo.alcance, 'cliente_id:1');
    });

    test('validade: ate 7 dias com alvo; ate 24 h sem alvo', async () => {
        const daqui = (h) => new Date(Date.now() + h * 3600000).toISOString();
        const comAlvo = await pedidos.criar(db, { usuario: { id: 'v1' }, permissao: 'estorno', alvo: 'cliente_id:1', motivo: 'semana inteira' });
        await assert.rejects(pedidos.decidir(db, comAlvo.id, { aprovar: true, validade: daqui(8 * 24), ator: DONO }), { codigo: 'validade_invalida' });
        await pedidos.decidir(db, comAlvo.id, { aprovar: true, validade: daqui(6 * 24), ator: DONO });
        const semAlvo = await pedidos.criar(db, { usuario: { id: 'v2' }, permissao: 'baixar', motivo: 'qualquer cliente' });
        await assert.rejects(pedidos.decidir(db, semAlvo.id, { aprovar: true, validade: daqui(48), ator: DONO }), { codigo: 'validade_invalida' });
        await pedidos.decidir(db, semAlvo.id, { aprovar: true, validade: daqui(12), ator: DONO });
    });
});

describe('5. chave do alvo do autorizar = serial + contrato', () => {
    test('unitario: serial e contrato juntos; sem serial = sem chave', () => {
        assert.strictEqual(chaveDoAlvo({ serial: 'ABC', contrato: '200', login: 'x' }, ['serial', 'contrato']), 'serial:ABC|contrato:200');
        assert.strictEqual(chaveDoAlvo({ serial: 'ABC', contrato: null }, ['serial', 'contrato']), 'serial:ABC|contrato:-');
        assert.strictEqual(chaveDoAlvo({ serial: null, contrato: '200' }, ['serial', 'contrato']), null);
        assert.strictEqual(chaveDoAlvo({ cliente_id: '7' }), 'cliente_id:7', 'as outras rotas seguem como antes');
    });

    test('aprovado para um serial no contrato 200 nao autoriza outro serial no mesmo contrato', async () => {
        const campo = await H.gravarUsuario(db, { login: 'campo-aut', papeis: ['tecnico_campo'] });
        const t = H.tokenPessoa(campo);
        const corpo = (serial) => ({ serial, slot: 2, pon: 3, contratoId: '200' });
        const sem = await chamar('post', '/api/fttx/autorizar', t, corpo('48575443cccc0001'));
        assert.strictEqual(sem.status, 403);
        assert.strictEqual(sem.body.alvo, 'serial:48575443CCCC0001|contrato:200');
        const id = await aprovado('campo-aut', 'rede.autorizar_onu', { alvo: sem.body.alvo });
        const outro = await chamar('post', '/api/fttx/autorizar', t, corpo('48575443DDDD0002'));
        assert.strictEqual(outro.status, 403, 'outro serial, mesmo contrato');
        assert.strictEqual(statusDoPedido(id), 'aprovado');
    });
});

describe('6. pedido uma_vez so e gasto com resposta 2xx', () => {
    let app6;
    let falhar = false;
    before(() => {
        app6 = H.montarApp(db, {
            handlers: {
                'post /api/clientes/:clienteId/historico/:ref/pagar': (req, res) => (falhar
                    ? res.status(500).json({ erro: 'falhou no meio' })
                    : res.json({ ok: true })),
            },
        });
    });

    test('handler 500 devolve o pedido; auditoria fora (503) devolve; 200 gasta', async () => {
        const campo = await H.gravarUsuario(db, { login: 'campo-uso', papeis: ['tecnico_campo'] });
        const velho = H.refCiclo(10, 1);
        const dias = diasDoCiclo(velho, 10);
        const id = await aprovado('campo-uso', 'baixar', { alvo: 'cliente_id:77', parametros: { retroativo_dias: dias } });
        const pagar = () => H.req(app6, 'post', `/api/clientes/77/historico/${velho}/pagar`).set('Authorization', `Bearer ${H.tokenPessoa(campo)}`).send({});

        falhar = true;
        assert.strictEqual((await pagar()).status, 500);
        await tique();
        assert.strictEqual(statusDoPedido(id), 'aprovado', 'erro no handler: o pedido volta');
        falhar = false;

        const original = db.collection;
        db.collection = (nome) => {
            const c = original(nome);
            return nome === 'auditoria' ? { ...c, add: async () => { throw new Error('firestore fora'); } } : c;
        };
        try {
            const r = await pagar();
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.codigo, 'auditoria_indisponivel');
        } finally { db.collection = original; }
        await tique();
        assert.strictEqual(statusDoPedido(id), 'aprovado', 'sem registro de intencao: o pedido volta');

        assert.strictEqual((await pagar()).status, 200);
        await tique();
        assert.strictEqual(statusDoPedido(id), 'usado');
        assert.strictEqual((await pagar()).status, 403, 'uma vez so');
    });

    test('reservado (em_uso) nao serve para uma segunda tentativa em paralelo', async () => {
        const id = await aprovado('paralelo', 'estorno', { alvo: 'cliente_id:5' });
        const criterio = { usuario_id: 'paralelo', permissao: 'estorno', alvo: 'cliente_id:5', exigeAlvo: true };
        const r = await pedidos.reservar(db, criterio);
        assert.strictEqual(r.id, id);
        assert.strictEqual(statusDoPedido(id), 'em_uso');
        assert.strictEqual(await pedidos.reservar(db, criterio), null);
        await pedidos.liberar(db, r);
        assert.strictEqual(statusDoPedido(id), 'aprovado');
    });
});

describe('7. comando que nao e texto = 400 (porta e handler)', () => {
    test('porta: ["desautorizar"] e 400 ate para o token legado; o handler nem roda', async () => {
        const r = await chamar('post', '/api/fttx/operacao', H.tokenLegado(), { comando: ['desautorizar'], onuId: 7001, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.codigo, 'requisicao_invalida');
        const obj = await chamar('post', '/api/fttx/operacao', H.tokenLegado(), { comando: { 0: 'd' }, onuId: 1, phyAddr: 'X' });
        assert.strictEqual(obj.status, 400);
    });

    test('handler sozinho (sem a porta) tambem recusa; a fila nao aceita "constructor" nem array', async () => {
        const nu = express();
        nu.use(express.json());
        require('../routes/fttx')(nu, { db, sseService: null });
        const r = await request(nu).post('/api/fttx/operacao').send({ comando: ['desautorizar'], onuId: 1, phyAddr: 'ABCD' });
        assert.strictEqual(r.status, 400);
        assert.match(r.body.erro, /texto/);
        assert.deepStrictEqual(await fttxJobs.enfileirar({ comando: ['desautorizar'], onuId: 1, phyAddr: 'X' }), { erro: 'comando_invalido' });
        assert.deepStrictEqual(await fttxJobs.enfileirar({ comando: 'constructor', onuId: 1, phyAddr: 'X' }), { erro: 'comando_invalido' });
    });
});

describe('8 e 9. login: trava por login+IP, espera crescente, formato antes de contar', () => {
    test('IP do atacante travado nao tranca o dono; o login tem "proxima tentativa" crescente (429, sem segurar conexao)', async () => {
        let agora = Date.parse('2026-12-10T12:00:00Z');
        auth._definirRelogio(() => agora);
        await H.gravarUsuario(db, { login: 'dono-ip', papeis: ['dono'], senha_hash: await senhas.gerarHash('senha-do-dono-9') });
        const de = (ip, senha) => H.req(app, 'post', '/api/auth/login').set('X-Forwarded-For', ip).send({ login: 'dono-ip', senha });
        for (let i = 0; i < 5; i++) assert.strictEqual((await de('203.0.113.9', 'errada-errada-1')).status, 401);
        assert.strictEqual((await de('203.0.113.9', 'senha-do-dono-9')).status, 429, 'o IP do ataque esta travado');

        const cedo = await de('198.51.100.1', 'senha-do-dono-9');
        assert.strictEqual(cedo.status, 429, 'antes da proxima tentativa: 429 na hora, sem conferir senha');
        assert.strictEqual(cedo.body.codigo, 'login_aguarde');
        assert.strictEqual(cedo.body.espere_ms, 250);
        assert.strictEqual(cedo.headers['retry-after'], '1');

        agora += 300;
        assert.strictEqual((await de('198.51.100.2', 'errada-errada-1')).status, 401, '6o erro');
        assert.strictEqual((await de('198.51.100.3', 'x-errada-x-1')).body.espere_ms, 500, 'dobrou');
        agora += 600;
        const dono = await de('198.51.100.1', 'senha-do-dono-9');
        assert.strictEqual(dono.status, 200, 'o dono entra depois de meio segundo, de outro IP');
    });

    test('login fora do padrao: 401 sem entrar no mapa nem virar usuario_id na auditoria', async () => {
        const antes = auth._tamanhoErros();
        for (const login of ['X'.repeat(300), '!!bad', 'a', { $ne: 1 }, ['adm']]) {
            const r = await chamar('post', '/api/auth/login', null, { login, senha: 'qualquer-coisa' });
            assert.strictEqual(r.status, 401, JSON.stringify(login).slice(0, 30));
        }
        assert.deepStrictEqual(auth._tamanhoErros(), antes);
        assert.strictEqual(auditoriaDe((d) => typeof d.usuario_id === 'string' && d.usuario_id.includes('XXXX')).length, 0);
        assert.ok(auditoriaDe((d) => d.motivo === 'formato_invalido').length >= 5);
    });

    test('mapa com teto de chaves e poda pela janela', () => {
        let agora = Date.parse('2026-12-10T12:00:00Z');
        auth._definirRelogio(() => agora);
        for (let i = 0; i < auth.MAX_CHAVES_ERROS + 50; i++) auth._anotarErroLogin(`login${i}`, '10.0.0.1');
        const cheio = auth._tamanhoErros();
        assert.ok(cheio.pares <= auth.MAX_CHAVES_ERROS && cheio.logins <= auth.MAX_CHAVES_ERROS, JSON.stringify(cheio));
        agora += 16 * 60 * 1000;
        auth._podarErros();
        const vazio = auth._tamanhoErros();
        assert.deepStrictEqual([vazio.pares, vazio.logins], [0, 0]);
    });
});

describe('10 e 14. entrada de emergencia: trava por IP e por /24, aviso global; flag antes da senha', () => {
    test('5 erros travam o IP; 20 na mesma /24 travam a rede; outra rede entra; aviso no 5o e no 20o', async () => {
        let agora = Date.now();
        auth._definirRelogio(() => agora);
        enviados.length = 0;
        const de = (ip, senha) => H.req(app, 'post', '/api/auth/login').set('X-Forwarded-For', ip).send({ senha });
        for (let i = 0; i < 5; i++) assert.strictEqual((await de('198.51.100.66', `errada-${i}-xx`)).status, 401);
        const ipTravado = await de('198.51.100.66', process.env.ADMIN_SENHA);
        assert.strictEqual(ipTravado.status, 429);
        assert.strictEqual(ipTravado.body.codigo, 'emergencia_travada');
        assert.strictEqual((await de('192.0.2.10', process.env.ADMIN_SENHA)).status, 200, 'nao e trava global');

        for (let i = 0; i < 20; i++) assert.strictEqual((await de(`203.0.113.${i + 1}`, `errada-${i}-yy`)).status, 401);
        assert.strictEqual((await de('203.0.113.200', process.env.ADMIN_SENHA)).status, 429, 'a /24 inteira travou');
        assert.strictEqual((await de('192.0.2.11', process.env.ADMIN_SENHA)).status, 200);
        await tique();
        const avisos = enviados.filter((e) => /senhas erradas/.test(e.texto));
        assert.strictEqual(avisos.length, 2, `aviso no 5o e no 20o erro da hora: ${avisos.length}`);
        assert.match(avisos[1].texto, /^⚠️ 20 senhas erradas/);
        assert.strictEqual(auth._subRede('::ffff:10.1.2.3'), '10.1.2');

        agora += 61 * 60 * 1000;
        assert.strictEqual((await de('198.51.100.66', process.env.ADMIN_SENHA)).status, 200, 'volta depois da hora');
    });

    test('LOGIN_EMERGENCIA=false: mesma frase da senha errada, mesmo com a senha certa, e nao conta erro', async () => {
        process.env.LOGIN_EMERGENCIA = 'false';
        const antes = auth._tamanhoErros().emergencia;
        const certa = await chamar('post', '/api/auth/login', null, { senha: process.env.ADMIN_SENHA });
        const errada = await chamar('post', '/api/auth/login', null, { senha: 'nao-e-essa-123' });
        assert.deepStrictEqual([certa.status, certa.body], [401, { erro: 'Senha inválida' }]);
        assert.deepStrictEqual([errada.status, errada.body], [401, { erro: 'Senha inválida' }]);
        assert.strictEqual(auth._tamanhoErros().emergencia, antes);
    });
});

describe('11. sair de todos: as proprias sessoes, para qualquer papel', () => {
    test('administrador encerra as proprias sessoes', async () => {
        const adm = await H.gravarUsuario(db, { login: 'adm-sai', papeis: ['administrador'] });
        const t = H.tokenPessoa(adm);
        const r = await chamar('post', '/api/auth/sair-de-todos', t);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual((await chamar('get', '/api/auth/eu', t)).status, 401);
    });
});

describe('12. leitura de rede filtrada por POP', () => {
    let restaurar;
    before(() => {
        const orig = { listarOnus: fttx.listarOnus, listarNaoAutorizadas: fttx.listarNaoAutorizadas, acharOnu: fttx.acharOnu };
        fttx.listarOnus = async () => ({ idadeMs: 0, doCache: false, onus: [
            { id: 7001, phy_addr: '48575443AAAA0001', login: 'cli.jme', slot: 1, pon: 1 },
            { id: 7002, phy_addr: '48575443AAAA0002', login: 'cli.ouro', slot: 2, pon: 3 },
            { id: 7009, phy_addr: '48575443AAAA0009', login: null, slot: 9, pon: 9 },
        ] });
        fttx.listarNaoAutorizadas = async () => [{ serial: 'S1', slot: 1, pon: 1 }, { serial: 'S2', slot: 2, pon: 3 }];
        fttx.acharOnu = async (id) => ({ onu: { id, phy_addr: 'x', login: null, slot: 1, pon: 1 } });
        restaurar = () => Object.assign(fttx, orig);
    });
    after(() => restaurar());

    test('/api/fttx/onus e /nao-autorizadas: POP restrito so ve as do POP dele; todos os POPs ve tudo', async () => {
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-ouro', papeis: ['tecnico_interno'], pops: ['OURO'] }));
        const todos = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-todos', papeis: ['tecnico_interno'] }));
        const r = await chamar('get', '/api/fttx/onus', ouro);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.onus.map((o) => o.id), [7002]);
        assert.strictEqual(r.body.total, 1);
        assert.strictEqual((await chamar('get', '/api/fttx/onus', todos)).body.onus.length, 3);
        const na = await chamar('post', '/api/fttx/nao-autorizadas', ouro);
        assert.deepStrictEqual(na.body.onus.map((o) => o.serial), ['S2']);
    });

    test('/api/fttx/onus?pop= e ?fora=1: recortam antes do resumo e da pagina', async () => {
        const todos = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-todos-2', papeis: ['tecnico_interno'] }));
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-ouro-2', papeis: ['tecnico_interno'], pops: ['OURO'] }));
        const p = await chamar('get', '/api/fttx/onus?pop=ouro', todos);
        assert.strictEqual(p.status, 200);
        assert.deepStrictEqual(p.body.onus.map((o) => o.id), [7002]);
        assert.strictEqual(p.body.total, 1);
        const pp = await chamar('get', '/api/fttx/onus?pop=OURO&pagina=1&por_pagina=10', todos);
        assert.deepStrictEqual(pp.body.onus.map((o) => o.id), [7002]);
        assert.strictEqual(pp.body.total, 1);
        assert.strictEqual(pp.body.total_geral, 1, 'total_geral conta o recorte do POP');
        assert.strictEqual(pp.body.paginas, 1);
        assert.deepStrictEqual(pp.body.pons, ['2/3']);
        assert.strictEqual(Object.values(pp.body.resumo).reduce((a, n) => a + n, 0), 1);
        // ONU sem POP conhecido (7009) nunca casa com um POP.
        assert.deepStrictEqual((await chamar('get', '/api/fttx/onus?pop=JME', todos)).body.onus.map((o) => o.id), [7001]);
        // POP restrito pedindo outro POP: vazio.
        assert.deepStrictEqual((await chamar('get', '/api/fttx/onus?pop=JME', ouro)).body.onus, []);

        const redeOnline = require('../services/redeOnline');
        const orig = redeOnline.loginsCaidosAgora;
        try {
            redeOnline.loginsCaidosAgora = () => new Set(['cli.ouro']);
            const f = await chamar('get', '/api/fttx/onus?fora=1&pagina=1', todos);
            assert.deepStrictEqual(f.body.onus.map((o) => o.id), [7002]);
            assert.strictEqual(f.body.total_geral, 1);
            assert.strictEqual(f.body.fora_origem, 'memoria');
            assert.deepStrictEqual((await chamar('get', '/api/fttx/onus?fora=1&pop=JME', todos)).body.onus, [], 'os dois filtros juntos');
            redeOnline.loginsCaidosAgora = () => null;   // sem coletor e sem espelho
            const s = await chamar('get', '/api/fttx/onus?fora=1', todos);
            assert.deepStrictEqual(s.body.onus, []);
            assert.strictEqual(s.body.fora_origem, 'sem_coleta');
        } finally {
            redeOnline.loginsCaidosAgora = orig;
        }
    });

    test('ONU de outro POP = 404; topologia = 403; job de outra pessoa = 404', async () => {
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-ouro', papeis: ['tecnico_interno'], pops: ['OURO'] }));
        assert.strictEqual((await chamar('get', '/api/fttx/onu/7001?phy_addr=48575443AAAA0001', ouro)).status, 404);
        assert.strictEqual((await chamar('get', '/api/fttx/onu/7001/diagnostico?phy_addr=48575443AAAA0001', ouro)).status, 404);
        assert.strictEqual((await chamar('get', '/api/fttx/onu/7002?phy_addr=48575443AAAA0002', ouro)).status, 200);
        const topo = await chamar('get', '/api/fttx/topologia', ouro);
        assert.strictEqual(topo.status, 403);
        assert.strictEqual(topo.body.codigo, 'pop_restrito');
        assert.strictEqual((await chamar('get', '/api/fttx/job/job-outro', ouro)).status, 404);
        assert.strictEqual((await chamar('get', '/api/fttx/job/job-meu', ouro)).status, 200);
        assert.strictEqual((await chamar('get', '/api/fttx/job/job-outro', H.tokenLegado())).status, 200);
    });

    test('/api/olt/onu/:ident/sinal: serial de outro POP = 404; F-S-P-ID = 403; estado/alarmes = 403', async () => {
        const env = { OLT_ENABLED: 'true', OLT_HOST: 'h', OLT_PORT: '40124', OLT_USER: 'u', OLT_PASS: 'p' };
        const salvo = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
        const orig = { lembrar: olt.lembrar, obterLeituras: olt.obterLeituras };
        Object.assign(process.env, env);
        olt.lembrar = (_k, _t, f) => f();
        olt.obterLeituras = () => ({ sinalDaOnuPorSerial: async () => ({ onu: {}, sinal: { rxDbm: -20 } }) });
        try {
            const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'tec-ouro', papeis: ['tecnico_interno'], pops: ['OURO'] }));
            assert.strictEqual((await chamar('get', '/api/olt/onu/48575443AAAA0001/sinal', ouro)).status, 404);
            assert.strictEqual((await chamar('get', '/api/olt/onu/48575443AAAA0002/sinal', ouro)).status, 200);
            assert.strictEqual((await chamar('get', '/api/olt/onu/0-1-1-3/sinal', ouro)).status, 403);
            assert.strictEqual((await chamar('get', '/api/olt/estado', ouro)).status, 403);
            assert.strictEqual((await chamar('get', '/api/olt/alarmes', ouro)).status, 403);
        } finally {
            Object.assign(olt, orig);
            for (const [k, v] of Object.entries(salvo)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
        }
    });
});

describe('13. /api/sgp/cliente/:id: POP JME e sem valor sem financeiro.ver', () => {
    let restaurar;
    before(() => {
        const orig = { buscarCliente: sgp.buscarCliente, listarTitulos: sgp.listarTitulos };
        sgp.buscarCliente = async () => ({ nome: 'Com CPF', contratos: [{ id: 9, status: 'Ativo', vencimento: 10 }] });
        sgp.listarTitulos = async () => [{ id: 1, status: 'aberto', dataVencimento: '2020-01-10', valor: 99.9 }];
        restaurar = () => Object.assign(sgp, orig);
    });
    after(() => restaurar());

    test('POP so OURO = 403; sem financeiro.ver = situacao sem valor; com financeiro.ver = valor', async () => {
        const ouro = H.tokenPessoa(await H.gravarUsuario(db, { login: 'cli-ouro', papeis: ['tecnico_interno'], pops: ['OURO'] }));
        const neg = await chamar('get', '/api/sgp/cliente/500', ouro);
        assert.strictEqual(neg.status, 403);
        assert.strictEqual(neg.body.codigo, 'pop_negado');

        const tec = H.tokenPessoa(await H.gravarUsuario(db, { login: 'cli-tec', papeis: ['tecnico_interno'] }));
        const sem = await chamar('get', '/api/sgp/cliente/500', tec);
        assert.strictEqual(sem.status, 200, JSON.stringify(sem.body));
        assert.deepStrictEqual(sem.body.abertos, { oculto: true, situacao: 'em_atraso' });
        assert.doesNotMatch(JSON.stringify(sem.body), /99\.9/);

        const com = await chamar('get', '/api/sgp/cliente/500', H.tokenLegado());
        assert.strictEqual(com.body.abertos.total, 99.9);
    });
});

describe('a/b. decisoes do dono: socio sem auditoria; reset de senha', () => {
    test('a. preset socio_pop sem auditoria.ver (o dono concede em extras)', () => {
        assert.ok(!PAPEIS.socio_pop.permissoes.includes('auditoria.ver'));
        assert.ok(resolverAcesso({ papeis: ['socio_pop'], extras: ['auditoria.ver'] }).permissoes.has('auditoria.ver'));
    });

    test('b. gerente limitado nao reseta outro gerente; administrador reseta, com trocar_senha e auditoria "resetada por"', async () => {
        const gerente = await H.gravarUsuario(db, { login: 'ger-a', nome: 'Gerente A', papeis: ['tecnico_interno'], extras: ['usuarios.gerenciar'] });
        await H.gravarUsuario(db, { login: 'ger-b', nome: 'Gerente B', papeis: ['tecnico_interno'], extras: ['usuarios.gerenciar'], senha_hash: await senhas.gerarHash('senha-do-ger-b1') });
        await H.gravarUsuario(db, { login: 'tec-c', papeis: ['tecnico_interno'] });
        const tg = H.tokenPessoa(gerente);
        const tomar = await chamar('post', '/api/usuarios/ger-b/resetar-senha', tg);
        assert.strictEqual(tomar.status, 403);
        assert.strictEqual(tomar.body.codigo, 'reset_restrito');
        assert.strictEqual((await chamar('post', '/api/usuarios/tec-c/resetar-senha', tg)).status, 200, 'quem nao gerencia ele pode');

        const adm = await H.gravarUsuario(db, { login: 'adm-reset', nome: 'Adm Reset', papeis: ['administrador'] });
        const r = await chamar('post', '/api/usuarios/ger-b/resetar-senha', H.tokenPessoa(adm));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(r.body.senha_temporaria);
        const doc = db._doc('usuarios', 'ger-b');
        assert.strictEqual(doc.trocar_senha, true);
        assert.strictEqual(doc.senha_resetada_por, 'Adm Reset');
        await tique();
        const reg = auditoriaDe((d) => d.acao === 'usuarios.resetar_senha' && d.alvo?.usuario === 'ger-b');
        assert.strictEqual(reg.length, 1);
        assert.strictEqual(reg[0].motivo, 'senha resetada por Adm Reset');
        assert.ok(!JSON.stringify(db._docs('auditoria')).includes(r.body.senha_temporaria), 'a temporaria nao fica guardada');
        assert.strictEqual((await chamar('post', '/api/auth/login', null, { login: 'ger-b', senha: 'senha-do-ger-b1' })).status, 401, 'a senha antiga parou');
        const entrou = await chamar('post', '/api/auth/login', null, { login: 'ger-b', senha: r.body.senha_temporaria });
        assert.strictEqual(entrou.body.trocar_senha, true);
        assert.strictEqual((await chamar('get', '/api/usuarios', entrou.body.token)).body.codigo, 'trocar_senha');
    });
});
