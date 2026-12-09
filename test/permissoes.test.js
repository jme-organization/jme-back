// test/permissoes.test.js — porta de permissao (plano acesso-e-auditoria, C2)
//
// Prova, com a lista de rotas tirada do router de verdade:
//   - toda rota registrada tem linha em config/permissoesRotas.js (e vice-versa);
//   - com as flags no padrao, o token do painel de HOJE (legado) passa em TODA
//     rota: zero tranca no deploy;
//   - cada papel passa no que pode e leva 403 no que nao pode;
//   - limite zero + pedido de permissao aprovado uma vez;
//   - escopo de POP no servidor.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const db = criarFirestoreFalso({
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    sgp_contratos: {
        100: { id_cliente: '10', pop_id: 1, contratoCentralLogin: 'cli.jme' },
        200: { id_cliente: '20', pop_id: 2, contratoCentralLogin: 'cli.ouro' },
    },
    // Copia das ONUs: 7001 e do JME (PON 1/1); 7002 e 7003 (bridge, sem login) da PON 2/3, do OURO.
    sgp_onus: {
        7001: { id: 7001, login: 'cli.jme', phy_addr: '48575443AAAA0001', olt_name: 'OLT1', slot: 1, pon: 1 },
        7002: { id: 7002, login: 'cli.ouro', phy_addr: '48575443AAAA0002', olt_name: 'OLT1', slot: 2, pon: 3 },
        7003: { id: 7003, login: null, phy_addr: '48575443AAAA0003', olt_name: 'OLT1', slot: 2, pon: 3 },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const H = require('./helpers/acessoApp');
const { REGRAS, casarRota, diasRetroativos, diasDoCiclo } = require('../config/permissoesRotas');
const { PAPEIS, PERMISSOES, resolverAcesso, catalogo } = require('../config/papeis');
const escopo = require('../middleware/permissao');

let silencio, app, rotas;
before(() => {
    silencio = capturarConsole();
    rotas = H.rotasReais(db);
    app = H.montarApp(db, { reais: ['permissoes'] });
});
after(() => silencio.restaurar());
beforeEach(() => {
    delete process.env.PERMISSOES_ATIVAS;
    delete process.env.ACEITAR_TOKEN_LEGADO;
    delete process.env.AUDITORIA_ATIVA;
});

const bearer = (t) => `Bearer ${t}`;
async function chamar(metodo, caminho, token, corpo = {}) {
    return H.req(app, metodo, caminho).set('Authorization', bearer(token)).send(corpo);
}

describe('tabela rota -> permissao', () => {
    test('toda rota registrada (routes/index.js + index.js) tem linha na tabela, com o mesmo caminho', () => {
        assert.ok(rotas.length > 170, `so ${rotas.length} rotas`);
        const faltando = [];
        for (const { metodo, caminho } of rotas) {
            const achado = casarRota(metodo, H.concreto(caminho));
            const exata = REGRAS.find((r) => r.metodo === metodo.toUpperCase() && r.caminho === caminho);
            if (!exata || !achado || achado.regra.caminho !== caminho) faltando.push(`${metodo.toUpperCase()} ${caminho}`);
        }
        assert.deepStrictEqual(faltando, [], `rotas sem permissao declarada:\n${faltando.join('\n')}`);
    });

    test('nenhuma linha da tabela aponta para rota que nao existe', () => {
        const existentes = new Set(rotas.map((r) => `${r.metodo.toUpperCase()} ${r.caminho}`));
        const sobrando = REGRAS.filter((r) => !existentes.has(`${r.metodo} ${r.caminho}`)).map((r) => `${r.metodo} ${r.caminho}`);
        assert.deepStrictEqual(sobrando, []);
    });

    test('toda permissao citada na tabela existe no catalogo', () => {
        for (const r of REGRAS) {
            if (typeof r.perm === 'function' || r.perm === 'publica' || r.perm === 'autenticado') continue;
            for (const p of [].concat(r.perm)) assert.ok(PERMISSOES[p], `${r.metodo} ${r.caminho}: ${p}`);
        }
        for (const papel of Object.values(PAPEIS)) {
            if (papel.permissoes === '*') continue;
            for (const p of papel.permissoes) assert.ok(PERMISSOES[p], `papel ${papel.nome}: ${p}`);
        }
    });

    test('casamento igual ao do Express: barra final e maiusculas', () => {
        assert.strictEqual(casarRota('GET', '/api/gestao/clientes/').regra.caminho, '/api/gestao/clientes');
        assert.strictEqual(casarRota('get', '/API/Gestao/Clientes').regra.caminho, '/api/gestao/clientes');
        assert.strictEqual(casarRota('POST', '/api/clientes/9/historico/09%2F2026/pagar').params.ref, '09/2026');
        assert.strictEqual(casarRota('GET', '/api/clientes/9/historico/x'), null);
    });

    test('diasRetroativos: sem data = 0; data passada conta os dias', () => {
        const agora = Date.parse('2026-12-10T15:00:00Z');
        assert.strictEqual(diasRetroativos(undefined, agora), 0);
        assert.strictEqual(diasRetroativos('2026-12-10', agora), 0);
        assert.strictEqual(diasRetroativos('2026-12-05', agora), 5);
        assert.strictEqual(diasRetroativos('2026-12-20', agora), 0);
        assert.strictEqual(diasRetroativos('lixo', agora), 0);
    });
});

describe('zero tranca: painel de hoje com as flags no padrao', () => {
    test('token legado ({role:"admin"}) passa em TODA rota registrada', async () => {
        const falhas = [];
        for (const { metodo, caminho } of rotas) {
            if (caminho === '/api/status-stream') continue;   // conexao longa; coberta no acesso.test.js
            const r = await chamar(metodo, H.concreto(caminho), H.tokenLegado());
            // 401/403 = a porta barrou. (As rotas de pedido rodam o handler real e
            // respondem 400/404 de negocio para quem nao e pessoa: passou da porta.)
            if (r.status === 401 || r.status === 403) falhas.push(`${metodo.toUpperCase()} ${caminho} -> ${r.status} ${JSON.stringify(r.body)}`);
        }
        assert.deepStrictEqual(falhas, []);
    });

    test('token de emergencia passa em toda rota', async () => {
        const falhas = [];
        for (const { metodo, caminho } of rotas) {
            if (caminho === '/api/status-stream') continue;
            const r = await chamar(metodo, H.concreto(caminho), H.tokenEmergencia());
            if (r.status === 401 || r.status === 403) falhas.push(`${metodo.toUpperCase()} ${caminho} -> ${r.status}`);
        }
        assert.deepStrictEqual(falhas, []);
    });

    test('com PERMISSOES_ATIVAS=false o legado continua passando', async () => {
        process.env.PERMISSOES_ATIVAS = 'false';
        const r = await chamar('post', '/api/clientes/1/historico/09-2026/pagar', H.tokenLegado());
        assert.strictEqual(r.status, 200);
    });

    test('ACEITAR_TOKEN_LEGADO=false: token legado vira 401', async () => {
        process.env.ACEITAR_TOKEN_LEGADO = 'false';
        const r = await chamar('get', '/api/auth/verificar', H.tokenLegado());
        assert.strictEqual(r.status, 401);
        const e = await chamar('get', '/api/auth/verificar', H.tokenEmergencia());
        assert.strictEqual(e.status, 200, 'a emergencia nao e token legado');
    });

    test('token com formato estranho (sub sem tipo, role diferente) e 401', async () => {
        for (const p of [{ sub: 'x' }, { role: 'tecnico' }, { tipo: 'pessoa' }, { sub: 'emergencia' }]) {
            const r = await chamar('get', '/api/auth/verificar', H.assinar(p));
            assert.strictEqual(r.status, 401, JSON.stringify(p));
        }
    });
});

describe('papeis', () => {
    let campo, interno, socio, atendente, recebedor, admin;
    before(async () => {
        campo = await H.gravarUsuario(db, { login: 'campo1', papeis: ['tecnico_campo'] });
        interno = await H.gravarUsuario(db, { login: 'interno1', papeis: ['tecnico_interno'] });
        socio = await H.gravarUsuario(db, { login: 'socio1', papeis: ['socio_pop'] });
        atendente = await H.gravarUsuario(db, { login: 'atend1', papeis: ['atendente'] });
        recebedor = await H.gravarUsuario(db, { login: 'receb1', papeis: ['recebedor'] });
        admin = await H.gravarUsuario(db, { login: 'admin1', papeis: ['administrador'] });
    });

    test('tecnico de campo: baixa do dia, cadastra cliente, reinicia ONU; nao le conversas nem desautoriza', async () => {
        const t = H.tokenPessoa(campo);
        assert.strictEqual((await chamar('post', `/api/clientes/1/historico/${H.refCiclo()}/pagar`, t)).status, 200);
        assert.strictEqual((await chamar('get', '/api/clientes/1/historico', t)).status, 200);
        assert.strictEqual((await chamar('post', '/api/clientes', t)).status, 200);
        assert.strictEqual((await chamar('post', '/api/fttx/operacao', t, { comando: 'resetar' })).status, 200);
        const des = await chamar('post', '/api/fttx/operacao', t, { comando: 'desautorizar' });
        assert.strictEqual(des.status, 403);
        assert.strictEqual(des.body.permissao, 'rede.desautorizar_onu');
        assert.strictEqual((await chamar('get', '/api/conversas', t)).status, 403);
        assert.strictEqual((await chamar('put', '/api/bases/1/clientes/1', t)).status, 403);
        assert.strictEqual((await chamar('get', '/api/dashboard/caixa-hoje', t)).status, 403);
    });

    test('tecnico interno: rede e cliente; baixa = 403 precisa_permissao (pedivel)', async () => {
        const t = H.tokenPessoa(interno);
        assert.strictEqual((await chamar('post', '/api/fttx/operacao', t, { comando: 'desautorizar' })).status, 200);
        assert.strictEqual((await chamar('put', '/api/bases/1/clientes/1', t)).status, 200);
        const r = await chamar('post', `/api/clientes/1/historico/${H.refCiclo()}/pagar`, t);
        assert.strictEqual(r.status, 403);
        assert.deepStrictEqual(
            { codigo: r.body.codigo, permissao: r.body.permissao, pedido_possivel: r.body.pedido_possivel },
            { codigo: 'precisa_permissao', permissao: 'baixar', pedido_possivel: true });
        assert.strictEqual((await chamar('get', '/api/clientes/1/historico', t)).status, 403, 'sem financeiro nem baixar');
    });

    test('socio de POP: le tudo, nao escreve nada', async () => {
        const t = H.tokenPessoa(socio);
        for (const c of ['/api/gestao/clientes', '/api/fttx/onus', '/api/dashboard/caixa-hoje', '/api/conversas']) {
            assert.strictEqual((await chamar('get', c, t)).status, 200, c);
        }
        // Decisao do dono (revisao de seguranca, a): socio nao nasce com auditoria.ver.
        assert.strictEqual((await chamar('get', '/api/auditoria', t)).status, 403);
        const escritas = rotas.filter((r) => r.metodo !== 'get');
        const passaram = [];
        for (const { metodo, caminho } of escritas) {
            const regra = casarRota(metodo, H.concreto(caminho)).regra;
            if (regra.perm === 'publica' || regra.perm === 'autenticado') continue;
            // POST que so le (simular, previa, listar nao autorizadas, marcar lida) fica de fora.
            if (typeof regra.perm === 'string' && PERMISSOES[regra.perm].grupo === 'leitura') continue;
            const r = await chamar(metodo, H.concreto(caminho), t);
            if (r.status === 200) passaram.push(`${metodo} ${caminho}`);
        }
        assert.deepStrictEqual(passaram, [], 'socio escreveu');
    });

    test('atendente: 403 em emitir carne e em reverter baixa; recebedor baixa mas nao le conversas', async () => {
        const a = H.tokenPessoa(atendente);
        assert.strictEqual((await chamar('post', '/api/efi/carne', a)).status, 403);
        assert.strictEqual((await chamar('post', '/api/clientes/1/historico/09-2026/reverter', a)).status, 403);
        const r = H.tokenPessoa(recebedor);
        assert.strictEqual((await chamar('post', `/api/clientes/1/historico/${H.refCiclo()}/pagar`, r)).status, 200);
        assert.strictEqual((await chamar('get', '/api/conversas', r)).status, 403);
    });

    test('administrador (acesso total) passa em tudo, inclusive usuarios e rota sem linha', async () => {
        const t = H.tokenPessoa(admin);
        assert.strictEqual((await chamar('post', '/api/admin/baixa-retroativa', t)).status, 200);
        assert.strictEqual((await chamar('get', '/api/usuarios', t)).status, 200);
        const r = await chamar('get', '/api/rota-que-nao-existe', t);
        assert.notStrictEqual(r.status, 403);
    });

    test('rota sem linha na tabela: 403 sem_permissao para quem nao tem acesso total', async () => {
        const r = await chamar('get', '/api/rota-nova-esquecida', H.tokenPessoa(atendente));
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'sem_permissao');
    });

    test('PERMISSOES_ATIVAS=false: tecnico leva 403 ate no que pode; nunca vira dono', async () => {
        process.env.PERMISSOES_ATIVAS = 'false';
        const r = await chamar('post', '/api/fttx/operacao', H.tokenPessoa(campo), { comando: 'resetar' });
        assert.strictEqual(r.status, 403);
        assert.strictEqual((await chamar('get', '/api/auth/eu', H.tokenPessoa(campo))).status, 200, 'rotas de "qualquer autenticado" seguem');
    });

    test('extras concede e negadas tira, por usuario', async () => {
        const u = await H.gravarUsuario(db, { login: 'campo-extra', papeis: ['tecnico_campo'], extras: ['atendimento.ver'], negadas: ['baixar'] });
        const t = H.tokenPessoa(u);
        assert.strictEqual((await chamar('get', '/api/conversas', t)).status, 200);
        assert.strictEqual((await chamar('post', `/api/clientes/1/historico/${H.refCiclo()}/pagar`, t)).status, 403);
    });

    test('permissao nao pedivel (sistema.admin) responde sem_permissao', async () => {
        const r = await chamar('post', '/api/admin/backup', H.tokenPessoa(atendente));
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'sem_permissao');
        assert.strictEqual(r.body.pedido_possivel, false);
    });
});

describe('limite zero e pedido de permissao', () => {
    test('baixa de ciclo anterior pelo tecnico de campo: 403; aprovado uma vez passa; 2a vez 403; pedido vira usado', async () => {
        const campo = await H.gravarUsuario(db, { login: 'campo-lim', papeis: ['tecnico_campo'] });
        const admin = await H.gravarUsuario(db, { login: 'admin-lim', papeis: ['administrador'] });
        const t = H.tokenPessoa(campo);
        const velho = H.refCiclo(10, 2);
        const caminho = `/api/clientes/77/historico/${velho}/pagar`;
        const dias = diasDoCiclo(velho, 10);
        assert.ok(dias > 30, `${velho}: ${dias} dias`);

        const hoje = await chamar('post', `/api/clientes/77/historico/${H.refCiclo()}/pagar`, t, {});
        assert.strictEqual(hoje.status, 200, 'baixa do ciclo atual passa (limite 0 = so o ciclo atual)');

        const barrada = await chamar('post', caminho, t, {});
        assert.strictEqual(barrada.status, 403);
        assert.strictEqual(barrada.body.codigo, 'precisa_permissao');
        assert.deepStrictEqual(barrada.body.limite, { chave: 'baixar.retroativo_dias', maximo: 0, pedido: dias });
        assert.deepStrictEqual(barrada.body.parametros, { retroativo_dias: dias });
        assert.strictEqual(barrada.body.alvo, 'cliente_id:77');

        const pedido = await chamar('post', '/api/permissoes/pedidos', t, {
            permissao: 'baixar', alvo: barrada.body.alvo, parametros: barrada.body.parametros, motivo: 'cliente pagou sexta em dinheiro',
        });
        assert.strictEqual(pedido.status, 201, JSON.stringify(pedido.body));
        assert.strictEqual(pedido.body.pedido.status, 'pendente');

        const negadoAoProprio = await chamar('post', `/api/permissoes/pedidos/${pedido.body.pedido.id}/aprovar`, t, {});
        assert.strictEqual(negadoAoProprio.status, 403, 'tecnico nao tem permissao.aprovar');

        const ok = await chamar('post', `/api/permissoes/pedidos/${pedido.body.pedido.id}/aprovar`, H.tokenPessoa(admin), { validade: 'uma_vez' });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.pedido.status, 'aprovado');

        const outroCliente = await chamar('post', `/api/clientes/78/historico/${velho}/pagar`, t, {});
        assert.strictEqual(outroCliente.status, 403, 'o pedido vale so para o alvo pedido');

        const passou = await chamar('post', caminho, t, {});
        assert.strictEqual(passou.status, 200);
        await new Promise((ok) => setTimeout(ok, 20));   // o uso e contado no fim da resposta
        assert.strictEqual(db._doc('pedidos_permissao', pedido.body.pedido.id).status, 'usado');

        const segunda = await chamar('post', caminho, t, {});
        assert.strictEqual(segunda.status, 403);
    });

    test('pedido aprovado com 3 dias nao cobre 5 dias', async () => {
        const pedidos = require('../services/pedidosPermissao');
        const u = await H.gravarUsuario(db, { login: 'campo-3d', papeis: ['tecnico_campo'] });
        const adm = { id: 'dono-x', nome: 'Dono', acesso: resolverAcesso({ papeis: ['dono'] }) };
        const p = await pedidos.criar(db, { usuario: { id: u.id, nome: u.nome }, permissao: 'baixar', parametros: { retroativo_dias: 3 }, motivo: 'fim de semana' });
        await pedidos.decidir(db, p.id, { aprovar: true, ator: adm });
        assert.strictEqual(await pedidos.consumir(db, { usuario_id: u.id, permissao: 'baixar', parametros: { retroativo_dias: 5 } }), null);
        assert.strictEqual(await pedidos.consumir(db, { usuario_id: u.id, permissao: 'baixar', parametros: { retroativo_dias: 2 } }), p.id);
    });

    test('quem aprova precisa ter a permissao pedida; ninguem aprova o proprio pedido', async () => {
        const pedidos = require('../services/pedidosPermissao');
        const aprovadorSemBaixa = { id: 'ap1', nome: 'Ap', acesso: resolverAcesso({ papeis: ['tecnico_interno'], extras: ['permissao.aprovar'] }) };
        const p = await pedidos.criar(db, { usuario: { id: 'alguem', nome: 'Alguem' }, permissao: 'baixar', motivo: 'precisa muito' });
        await assert.rejects(pedidos.decidir(db, p.id, { aprovar: true, ator: aprovadorSemBaixa }), { codigo: 'concessao_negada' });
        const proprio = await pedidos.criar(db, { usuario: { id: 'ap1', nome: 'Ap' }, permissao: 'rede.reset_onu', alvo: 'onu:1|serial:X', motivo: 'quero eu mesmo' });
        await assert.rejects(pedidos.decidir(db, proprio.id, { aprovar: true, ator: aprovadorSemBaixa }), { codigo: 'auto_aprovacao' });
        await assert.rejects(pedidos.criar(db, { usuario: { id: 'x' }, permissao: 'sistema.admin', motivo: 'quero tudo' }), { codigo: 'nao_pedivel' });
        await assert.rejects(pedidos.criar(db, { usuario: { id: 'x' }, permissao: 'baixar', motivo: '' }), { codigo: 'motivo_obrigatorio' });
    });

    test('validade "ate": vale ate a data e depois expira; pendente expira em 24 h', async () => {
        const pedidos = require('../services/pedidosPermissao');
        const t0 = Date.parse('2026-12-10T12:00:00Z');
        let agora = t0;
        pedidos._definirRelogio(() => agora);
        try {
            const dono = { id: 'd', nome: 'D', acesso: resolverAcesso({ papeis: ['dono'] }) };
            const alvo = { alvo: 'cliente_id:9', exigeAlvo: true };
            const p = await pedidos.criar(db, { usuario: { id: 'u-ate', nome: 'U' }, permissao: 'estorno', alvo: 'cliente_id:9', motivo: 'semana de acerto' });
            await pedidos.decidir(db, p.id, { aprovar: true, validade: '2026-12-11T12:00:00Z', ator: dono });
            assert.strictEqual(await pedidos.consumir(db, { usuario_id: 'u-ate', permissao: 'estorno', ...alvo }), p.id);
            assert.strictEqual(await pedidos.consumir(db, { usuario_id: 'u-ate', permissao: 'estorno', ...alvo }), p.id, '"ate" vale mais de uma vez');
            agora = t0 + 25 * 3600000;
            assert.strictEqual(await pedidos.consumir(db, { usuario_id: 'u-ate', permissao: 'estorno', ...alvo }), null);

            const pend = await pedidos.criar(db, { usuario: { id: 'u-pend', nome: 'U' }, permissao: 'estorno', alvo: 'cliente_id:9', motivo: 'vai expirar' });
            agora += 25 * 3600000;
            await assert.rejects(pedidos.decidir(db, pend.id, { aprovar: true, ator: dono }), { codigo: 'ja_decidido' });
        } finally { pedidos._definirRelogio(null); }
    });
});

describe('escopo de POP no servidor', () => {
    let ouro;
    before(async () => {
        ouro = await H.gravarUsuario(db, { login: 'tec-ouro', papeis: ['tecnico_interno'], pops: ['OURO'] });
    });

    test('lista dos ~70 (POP JME) barrada para quem so tem OURO', async () => {
        const r = await chamar('get', '/api/clientes/buscar', H.tokenPessoa(ouro));
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.codigo, 'pop_negado');
    });

    // Revisao de seguranca, item 1: o POP sai do que o handler usa (ONU/PON), nunca
    // do contratoId que o navegador manda.
    test('fttx/autorizar: POP da PON (slot/pon); contratoId do corpo nao escolhe POP, so restringe', async () => {
        const t = H.tokenPessoa(ouro);
        const serial = '48575443BBBB0001';
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { serial, slot: 2, pon: 3 })).status, 200, 'PON do OURO');
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { serial, slot: 1, pon: 1 })).status, 404, 'PON do JME');
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { serial, slot: 1, pon: 1, contratoId: '200' })).status, 404,
            'contrato do OURO no corpo nao libera PON do JME');
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { serial, slot: 2, pon: 3, contratoId: '100' })).status, 404,
            'amarrar contrato do JME numa PON do OURO');
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { serial, slot: 2, pon: 3, pppoeLogin: 'cli.jme' })).status, 404,
            'amarrar login do JME');
        assert.strictEqual((await chamar('post', '/api/fttx/autorizar', t, { contratoId: '200' })).status, 404, 'sem slot/pon');
    });

    test('fttx/operacao: POP da ONU (sgp_onus -> login -> contrato), serial conferido; contratoId ignorado', async () => {
        const t = H.tokenPessoa(ouro);
        const op = (corpo) => chamar('post', '/api/fttx/operacao', t, { comando: 'resetar', ...corpo });
        assert.strictEqual((await op({ onuId: 7002, phyAddr: '48575443aaaa0002' })).status, 200, 'ONU do OURO');
        assert.strictEqual((await op({ onuId: 7001, phyAddr: '48575443AAAA0001', contratoId: '200' })).status, 404,
            'ONU do JME, mesmo mandando contrato do OURO');
        assert.strictEqual((await op({ onuId: 7002, phyAddr: '48575443AAAA0001' })).status, 404, 'serial de outra ONU');
        assert.strictEqual((await op({ onuId: 7003, phyAddr: '48575443AAAA0003' })).status, 200, 'bridge sem login: POP pela PON');
        assert.strictEqual((await op({ onuId: 9999, phyAddr: 'X' })).status, 404, 'fora da copia');
        assert.strictEqual((await op({ contratoId: '200' })).status, 404, 'sem onuId');
    });

    test('popParaLista: ?pop fora = 403; sem ?pop com um POP usa ele; varios pede escolha', () => {
        const comPops = (pops) => ({ acesso: resolverAcesso({ papeis: ['socio_pop'], pops }) });
        assert.deepStrictEqual(escopo.popParaLista(comPops(['*']), undefined), { pop: undefined });
        assert.strictEqual(escopo.popParaLista(comPops(['OURO']), 'JME').status, 403);
        assert.deepStrictEqual(escopo.popParaLista(comPops(['OURO']), 'ouro'), { pop: 'ouro' });
        assert.deepStrictEqual(escopo.popParaLista(comPops(['OURO']), undefined), { pop: 'OURO' });
        assert.strictEqual(escopo.popParaLista(comPops(['OURO', 'ERI']), undefined).status, 400);
        assert.strictEqual(escopo.popParaLista(comPops([]), undefined).status, 403);
    });

    test('socio_pop nasce com todos os POPs (resposta do dono)', () => {
        const cat = catalogo().papeis.find((p) => p.id === 'socio_pop');
        assert.deepStrictEqual(cat.pops_padrao, ['*']);
        assert.ok(!cat.permissoes.some((p) => PERMISSOES[p].grupo !== 'leitura'), 'socio so le');
    });

    test('rotas reais da gestao: ?pop=OUTRO = 403; sinal de cliente de outro POP = 404', async () => {
        const express = require('express');
        const { configurarHttp } = require('../config/httpApp');
        const real = express();
        configurarHttp(real, { db });
        require('../routes/gestao')(real, { db });
        const t = H.tokenPessoa(ouro);
        const lista = await H.req(real, 'get', '/api/gestao/clientes?pop=JME').set('Authorization', bearer(t));
        assert.strictEqual(lista.status, 403);
        const sinal = await H.req(real, 'get', '/api/gestao/cliente/100/sinal').set('Authorization', bearer(t));
        assert.strictEqual(sinal.status, 404);
    });

    test('sem financeiro.ver a ficha sai sem valor', () => {
        const ficha = {
            contrato: { status: 'Ativo' },
            financeiro: { disponivel: true, titulos: [{ valor: 99.9 }], resumo_abertos: { vencidos: 2, total: 199.8 } },
        };
        const limpa = escopo.semDinheiro(ficha);
        assert.deepStrictEqual(limpa.financeiro, { disponivel: true, oculto: true, situacao: 'em_atraso' });
        assert.doesNotMatch(JSON.stringify(limpa), /99\.9|199\.8/);
        assert.strictEqual(escopo.podeVerDinheiro({ acesso: resolverAcesso({ papeis: ['tecnico_interno'] }) }), false);
        assert.strictEqual(escopo.podeVerDinheiro({ acesso: resolverAcesso({ papeis: ['socio_pop'] }) }), true);
    });
});

describe('fase D: papeis e rotas de rede por contrato (respostas do dono, 06/12/2026)', () => {
    const corpo = (extra = {}) => ({ contratoId: '100', login: 'cli.jme', ...extra });
    let campo, interno, atendente, ouro;
    before(async () => {
        // Logins de rede vem dos SERVICOS do cliente (PPPoE), nunca do contratoCentralLogin.
        await db.collection('sgp_clientes').doc('10').set({ contratos: [{ id: 100, servicos: [{ id: 1, login: 'cli.jme' }] }] });
        await db.collection('sgp_clientes').doc('20').set({ contratos: [{ id: 200, servicos: [{ id: 2, login: 'cli.ouro' }] }] });
        campo = await H.gravarUsuario(db, { login: 'campo-d', papeis: ['tecnico_campo'] });
        interno = await H.gravarUsuario(db, { login: 'interno-d', papeis: ['tecnico_interno'] });
        atendente = await H.gravarUsuario(db, { login: 'atend-d', papeis: ['atendente'] });
        ouro = await H.gravarUsuario(db, { login: 'ouro-d', papeis: ['tecnico_interno'], pops: ['OURO'] });
    });

    test('presets: campo ve senha e derruba, pede MAC; interno troca MAC e ve senha; ninguem com reservada', () => {
        const c = resolverAcesso({ papeis: ['tecnico_campo'] });
        assert.ok(c.permissoes.has('senha_pppoe.ver') && c.permissoes.has('rede.derrubar_sessao'));
        assert.ok(!c.permissoes.has('rede.trocar_mac') && !c.permissoes.has('rede.desautorizar_onu'));
        const i = resolverAcesso({ papeis: ['tecnico_interno'] });
        for (const p of ['rede.trocar_mac', 'senha_pppoe.ver', 'rede.desautorizar_onu', 'rede.derrubar_sessao']) assert.ok(i.permissoes.has(p), p);
        assert.ok(!resolverAcesso({ papeis: ['atendente'] }).permissoes.has('senha_pppoe.ver'));
        for (const p of ['rede.derrubar_sessao', 'rede.trocar_mac', 'senha_pppoe.ver']) assert.ok(!PERMISSOES[p].reservada, p);
    });

    test('porta: campo derruba e ve senha; MAC = precisa_permissao; atendente pede a senha por contrato', async () => {
        const t = H.tokenPessoa(campo);
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, corpo())).status, 200);
        assert.strictEqual((await chamar('post', '/api/rede/servico/senha', t, corpo())).status, 200);
        const mac = await chamar('post', '/api/rede/servico/mac', t, corpo({ motivo: 'roteador novo' }));
        assert.strictEqual(mac.status, 403);
        assert.strictEqual(mac.body.permissao, 'rede.trocar_mac');
        assert.strictEqual(mac.body.pedido_possivel, true);
        assert.strictEqual((await chamar('post', '/api/rede/servico/mac', H.tokenPessoa(interno), corpo({ motivo: 'roteador novo' }))).status, 200);
        const s = await chamar('post', '/api/rede/servico/senha', H.tokenPessoa(atendente), corpo());
        assert.strictEqual(s.status, 403);
        assert.strictEqual(s.body.alvo, 'contrato:100');
    });

    test('POP pelo contrato: login de outro contrato = 404; contrato de outro POP = 404; /api/rede/* nao e "lista do painel"', async () => {
        const t = H.tokenPessoa(ouro);
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, corpo())).status, 404, 'contrato do JME');
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, { contratoId: '200', login: 'cli.jme' })).status, 404,
            'contrato do OURO com login do JME');
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, { contratoId: '200', login: 'cli.ouro' })).status, 200);
        const previa = await chamar('get', '/api/rede/servico/200', t);
        assert.notStrictEqual(previa.body.codigo, 'pop_negado');
        assert.strictEqual(escopo.daListaPainel('/api/rede'), true);
        assert.strictEqual(escopo.daListaPainel('/api/rede/'), true);
        assert.strictEqual(escopo.daListaPainel('/api/rede/servico/200'), false);
    });

    test('formato do corpo vale para todos (400 antes da permissao)', async () => {
        const t = H.tokenPessoa(interno);
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, { contratoId: '../x', login: 'a' })).status, 400);
        assert.strictEqual((await chamar('post', '/api/rede/sessao/derrubar', t, { contratoId: '100', login: ['a'] })).status, 400);
        assert.strictEqual((await chamar('post', '/api/rede/servico/mac', t, corpo())).status, 400, 'MAC sem motivo');
    });
});
