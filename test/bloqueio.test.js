// test/bloqueio.test.js — bloqueio de verdade (fatia 1), SGP de mentira
//
// Prova (plano bloqueio-de-verdade, "Como se prova que ficou pronto", itens 1-5)
// e os ajustes da revisao dos PRs #104/#66 (R1..R13), um teste por defeito grave.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const SENHA = 'SenhaOriginal#7781';
const CHAVE = 'a1'.repeat(32);

function dadosIniciais() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        sgp_contratos: {
            100: { id_contrato: 100, id_cliente: 10, pop_id: 1 },
            200: { id_contrato: 200, id_cliente: 20, pop_id: 2 },
            300: { id_contrato: 300, id_cliente: 30, pop_id: 1 },
        },
        sgp_clientes: {
            10: { id: 10, nome: 'Cliente Teste', cpfcnpj: '11122233344', contratos: [{ id: 100, pop_id: 1, servicos: [{ id: 555, login: 'login_de_teste' }] }] },
            20: { id: 20, nome: 'Outro Cliente', cpfcnpj: '55566677788', contratos: [{ id: 200, pop_id: 2, servicos: [{ id: 655, login: 'outro.login' }] }] },
            30: { id: 30, nome: 'Dois Logins', cpfcnpj: '99988877766', contratos: [{ id: 300, pop_id: 1, servicos: [{ id: 755, login: 'login.a' }, { id: 756, login: 'login.b' }] }] },
        },
        cad_contratos: { 100: { pop_id: 1, cobranca_cliente_id: 'cob1' } },
        clientes: { cob1: { nome: 'Cliente Teste', status: 'pendente', dia_vencimento: 10 } },
    };
}

let db = criarFirestoreFalso(dadosIniciais());
// O app le o banco pelo config/firebase: um proxy deixa trocar o banco a cada teste.
const dbProxy = new Proxy({}, { get: (_, p) => (typeof db[p] === 'function' ? db[p].bind(db) : db[p]) });
instalarFirebaseFalso(dbProxy);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const sgpRede = require('../services/sgpRede');
const sgpService = require('../services/sgpService');
const bloqueio = require('../services/bloqueioService');
const adaptadorReal = { alterarSenhaServico: sgpRede.alterarSenhaServico, titulosDoContrato: sgpRede.titulosDoContrato };

let silencio, app, sgp, avisos, relogio;
const u = {};
const ORIGINAIS = { login_de_teste: SENHA, 'outro.login': 'OutraSenha#1', 'login.a': 'SenhaA#1', 'login.b': 'SenhaB#1' };
const SERVICOS = { 555: 'login_de_teste', 655: 'outro.login', 755: 'login.a', 756: 'login.b' };

// SGP de mentira: guarda a senha de cada servico e a sessao.
function sgpFalso() {
    const estado = {
        senhas: { ...ORIGINAIS }, online: { login_de_teste: true, 'outro.login': true, 'login.a': true, 'login.b': true },
        chamadas: [], senhasEnviadas: [], titulos: null, recusar: false, gravarComo: null, falharTitulos: false,
    };
    sgpRede.servicoAoVivo = async (contratoId, login, { comSenha = false } = {}) => {
        estado.chamadas.push(`ler:${login}`);
        const id = Object.keys(SERVICOS).find((k) => SERVICOS[k] === login);
        const s = { servico: { id, login, mac: '' } };
        if (comSenha) s.senha = estado.senhas[login];
        return s;
    };
    sgpRede.alterarSenhaServico = async (servicoId, senha) => {
        estado.chamadas.push('senha/edit');
        estado.senhasEnviadas.push(senha);
        if (estado.recusar) return { http: 400, texto: null };
        estado.senhas[SERVICOS[servicoId]] = estado.gravarComo ? estado.gravarComo(senha) : senha;
        return { http: 200, texto: 'Senha alterada.' };
    };
    sgpRede.derrubarSessao = async (login) => {
        estado.chamadas.push('disconnect');
        // O roteador so volta se a senha do SGP for a que ele tem (a original).
        estado.online[login] = estado.senhas[login] === ORIGINAIS[login];
        return { http: 200, texto: 'Servico Desconectado' };
    };
    sgpRede.sessaoDoLogin = async (login) => ({ online: Boolean(estado.online[login]), sessao: null, sessoes: [] });
    sgpRede.titulosDoContrato = async () => {
        estado.chamadas.push('titulos');
        if (estado.falharTitulos) return { erro: 'sgp_indisponivel' };
        return estado.titulos || { vencidos: 0, pagamentos: [] };
    };
    return estado;
}

const tok = (quem) => H.tokenPessoa(quem);
const post = (caminho, quem, corpo = {}) => H.req(app, 'post', caminho).set('Authorization', `Bearer ${tok(quem)}`).send(corpo);
const get = (caminho, quem) => H.req(app, 'get', caminho).set('Authorization', `Bearer ${tok(quem)}`);
const doc = (id = '100') => db._doc('bloqueios', id);
const edits = () => sgp.chamadas.filter((x) => x === 'senha/edit').length;
const BRT = (iso) => Date.parse(`${iso}-03:00`);

/** Tudo que saiu: respostas, logs, auditoria, avisos e o doc. A senha nao pode estar em nada. */
function semSenhaEmLugarNenhum(respostas) {
    const segredos = [SENHA, ...sgp.senhasEnviadas.filter((s) => s !== SENHA)];
    const textos = [
        ...respostas.map((r) => JSON.stringify(r?.body ?? r)),
        silencio.linhas(), JSON.stringify(db._docs('auditoria')), JSON.stringify(avisos), JSON.stringify(db._docs('bloqueios')),
    ];
    for (const s of segredos) for (const t of textos) assert.ok(!t.includes(s), `a senha vazou: ${t.slice(0, 200)}`);
}

before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(dbProxy, { reais: ['bloqueio', 'cobranca'] });
});
after(() => silencio.restaurar());

beforeEach(async () => {
    db = criarFirestoreFalso(dadosIniciais());
    u.dono = await H.gravarUsuario(db, { login: 'dono-b', nome: 'Dono', papeis: ['dono'] });
    u.admin = await H.gravarUsuario(db, { login: 'adm-b', nome: 'Ana Admin', papeis: ['administrador'] });
    u.atendente = await H.gravarUsuario(db, { login: 'atend-b', nome: 'Ana Atende', papeis: ['atendente'] });
    u.interno = await H.gravarUsuario(db, { login: 'interno-b', nome: 'Ivo Interno', papeis: ['tecnico_interno'] });
    u.socioOuro = await H.gravarUsuario(db, { login: 'ouro-b', nome: 'Oscar Ouro', papeis: ['tecnico_interno'], extras: ['cliente.bloquear'], pops: ['OURO'] });
    process.env.BLOQUEIO_REAL_ENABLED = 'true';
    process.env.BLOQUEIO_CHAVE = CHAVE;
    process.env.BLOQUEIO_SO_LOGINS = '';
    process.env.BLOQUEIO_CONFIRMAR_ATE_MS = '30';
    process.env.BLOQUEIO_CONFIRMAR_CADA_MS = '10';
    delete process.env.BLOQUEIO_PROMESSA_MAX_DIAS;
    relogio = BRT('2026-12-08T15:00:00');
    avisos = [];
    bloqueio._usar({ agora: () => relogio, espera: async () => {}, avisar: async (evento, texto) => { avisos.push({ evento, texto }); } });
    sgp = sgpFalso();
    silencio.limpar();
});

const bloquearTio = (quem = u.dono, corpo = {}) => post('/api/clientes/100/bloqueio', quem, corpo);
// Baixa do ciclo de STATUS atual (o que o painel usa para dizer "em dia").
const cicloStatus = () => require('../services/statusService').getCicloStatusParaCliente({ dia_vencimento: 10 }, new Date(relogio)).docId;
async function baixaDepois(minutos = 60, ciclo = cicloStatus()) {
    await db.collection('clientes').doc('cob1').collection('historico_pagamentos').doc(ciclo)
        .set({ status: 'pago', pago_em: new Date(relogio + minutos * 60000).toISOString() });
}

describe('1. bloquear', () => {
    test('grava a original cifrada, chama senha/edit e depois disconnect, confere a queda e espelha na cobranca', async () => {
        const r = await bloquearTio(u.dono, { motivo: 'Atraso de 2 meses' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.estado.estado, 'bloqueado');
        assert.strictEqual(r.body.estado.bloqueado_por, 'Dono');
        assert.strictEqual(r.body.estado.queda_confirmada, true);
        assert.deepStrictEqual(sgp.chamadas.filter((c) => c === 'senha/edit' || c === 'disconnect'), ['senha/edit', 'disconnect']);
        assert.match(sgp.senhasEnviadas[0], /^[a-z0-9]{12}$/, 'senha aleatoria conservadora');
        assert.strictEqual(sgp.online.login_de_teste, false);
        const d = doc();
        assert.ok(d.senha_original.startsWith('v1:'));
        assert.strictEqual(bloqueio.decifrar(d.senha_original, '100'), SENHA);
        assert.strictEqual(bloqueio.decifrar(d.senha_original, '200'), null, 'nao abre como outro contrato');
        assert.strictEqual(db._doc('clientes', 'cob1').status, 'bloqueado');
        const passos = db._docs('auditoria').map(([, a]) => a.acao);
        assert.ok(passos.includes('cliente.bloquear') && passos.includes('bloqueio.bloqueado'));
        semSenhaEmLugarNenhum([r]);
    });

    test('R13: a auditoria guarda so o status HTTP, nunca o texto cru do SGP', async () => {
        await bloquearTio();
        await post('/api/clientes/100/desbloqueio', u.dono);
        const aud = JSON.stringify(db._docs('auditoria'));
        assert.ok(!aud.includes('Senha alterada') && !aud.includes('Servico Desconectado'));
        assert.match(aud, /"http":200/);
    });

    test('a leitura de estado nao traz senha, cifrada nem impressao', async () => {
        await bloquearTio();
        const g = await get('/api/clientes/100/bloqueio', u.dono);
        assert.strictEqual(g.body.bloqueio.estado, 'bloqueado');
        assert.strictEqual(g.body.bloqueio.senha_guardada, true);
        assert.doesNotMatch(JSON.stringify(g.body), /v1:|senha_original|senha_nossa/);
        semSenhaEmLugarNenhum([g]);
    });

    test('R5: SGP que nao troca: rele antes de concluir, nada de disconnect, cifrada MANTIDA e estado falhou', async () => {
        sgp.recusar = true;
        const r = await bloquearTio();
        assert.strictEqual(r.status, 502);
        assert.strictEqual(r.body.codigo, 'sgp_recusou');
        assert.ok(sgp.chamadas.filter((c) => c === 'ler:login_de_teste').length >= 3, 'releu antes de concluir');
        assert.ok(!sgp.chamadas.includes('disconnect'));
        assert.strictEqual(doc().estado, 'falhou');
        assert.strictEqual(bloqueio.decifrar(doc().senha_original, '100'), SENHA, 'a cifrada ficou');
        // Desbloquear limpa: a senha do SGP ja e a original, sem derrubar ninguem.
        sgp.chamadas.length = 0;
        const d = await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(d.status, 200);
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().senha_original, null);
        assert.ok(!sgp.chamadas.includes('senha/edit') && !sgp.chamadas.includes('disconnect'));
    });

    test('bloqueio duplo (dois cliques juntos e um depois) chama o SGP uma vez so', async () => {
        const [a, b] = await Promise.all([bloquearTio(), bloquearTio()]);
        assert.strictEqual(a.status, 200);
        assert.strictEqual(b.status, 200);
        const c = await bloquearTio();
        assert.strictEqual(c.body.ja_estava, true);
        assert.strictEqual(edits(), 1);
        assert.strictEqual(sgp.chamadas.filter((x) => x === 'disconnect').length, 1);
    });

    test('contrato com dois logins: bloquear o outro login nao responde ja_estava com o estado do primeiro', async () => {
        assert.strictEqual((await post('/api/clientes/300/bloqueio', u.dono, { login: 'login.a' })).status, 200);
        const r = await post('/api/clientes/300/bloqueio', u.dono, { login: 'login.b' });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'outro_login_bloqueado');
        assert.strictEqual(sgp.senhas['login.b'], 'SenhaB#1');
        const s = await post('/api/clientes/300/bloqueio', u.dono, { login: 'login.a' });
        assert.strictEqual(s.body.ja_estava, true);
    });

    test('R10: espelho nao sobrescreve cobranca ja paga', async () => {
        await db.collection('clientes').doc('cob1').update({ status: 'pago' });
        await bloquearTio();
        assert.strictEqual(db._doc('clientes', 'cob1').status, 'pago');
    });
});

describe('2. desbloquear', () => {
    test('devolve a senha original, derruba para reconectar e apaga a cifrada', async () => {
        await bloquearTio();
        sgp.chamadas.length = 0;
        const r = await post('/api/clientes/100/desbloqueio', u.admin);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.estado.estado, 'liberado');
        assert.strictEqual(r.body.estado.liberado_por, 'Ana Admin');
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
        assert.deepStrictEqual(sgp.chamadas.filter((c) => c === 'senha/edit' || c === 'disconnect'), ['senha/edit', 'disconnect']);
        assert.strictEqual(sgp.online.login_de_teste, true);
        assert.strictEqual(doc().senha_original, null);
        assert.strictEqual(doc().senha_nossa_hash, null);
        assert.strictEqual(db._doc('clientes', 'cob1').status, 'pendente');
        semSenhaEmLugarNenhum([r]);
    });

    test('desbloqueio duplo (juntos e depois) nao chama o SGP duas vezes', async () => {
        await bloquearTio();
        sgp.chamadas.length = 0;
        const [a, b] = await Promise.all([post('/api/clientes/100/desbloqueio', u.dono), post('/api/clientes/100/desbloqueio', u.dono)]);
        assert.strictEqual(a.status, 200);
        assert.strictEqual(b.status, 200);
        assert.strictEqual((await post('/api/clientes/100/desbloqueio', u.dono)).body.ja_estava, true);
        assert.strictEqual(edits(), 1);
    });

    test('R4: senha mudada no SGP: nao sobrescreve, MANTEM a cifrada, estado conferir; descartar e acao explicita auditada', async () => {
        await bloquearTio();
        sgp.senhas.login_de_teste = 'TrocadaNoSgp#55';
        sgp.chamadas.length = 0;
        const r = await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'conferir');
        assert.strictEqual(sgp.senhas.login_de_teste, 'TrocadaNoSgp#55');
        assert.ok(!sgp.chamadas.includes('senha/edit'));
        assert.strictEqual(doc().estado, 'conferir');
        assert.strictEqual(bloqueio.decifrar(doc().senha_original, '100'), SENHA, 'a unica copia ficou');
        assert.ok(avisos.some((a) => a.evento === 'bloqueio_senha_mudou'));
        // Bloquear de novo em conferencia nao pisa na cifrada.
        assert.strictEqual((await bloquearTio()).body.codigo, 'conferir');
        // O dono pode tentar de novo depois de arrumar no SGP...
        sgp.senhas.login_de_teste = SENHA;
        assert.strictEqual((await post('/api/clientes/100/desbloqueio', u.dono)).status, 200);
        assert.strictEqual(doc().estado, 'liberado');
    });

    test('R4: descartar a senha guardada so em conferir/falhou, com motivo, e fica na auditoria', async () => {
        await bloquearTio();
        assert.strictEqual((await post('/api/clientes/100/bloqueio/descartar-senha', u.dono, { motivo: 'Senha nova' })).status, 409, 'bloqueado normal nao descarta');
        sgp.senhas.login_de_teste = 'TrocadaNoSgp#55';
        await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual((await post('/api/clientes/100/bloqueio/descartar-senha', u.dono, {})).status, 400);
        assert.strictEqual((await post('/api/clientes/100/bloqueio/descartar-senha', u.atendente, { motivo: 'xxx' })).status, 403);
        const r = await post('/api/clientes/100/bloqueio/descartar-senha', u.dono, { motivo: 'Cliente trocou a senha na loja' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().senha_original, null);
        assert.strictEqual(doc().liberado_motivo, 'descartado');
        assert.ok(db._docs('auditoria').some(([, a]) => a.acao === 'bloqueio.senha_descartada' && a.nome === 'Dono'));
    });

    test('R4: SGP que normaliza a senha (espacos/caixa) ainda reconhece a nossa', async () => {
        sgp.gravarComo = (s) => ` ${s.toUpperCase()} `;
        const r = await bloquearTio();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        sgp.gravarComo = null;
        const d = await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(d.status, 200, JSON.stringify(d.body));
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
    });

    test('R6: flag desligada e login fora da lista NAO impedem desbloquear; GET mostra o bloco', async () => {
        await bloquearTio();
        process.env.BLOQUEIO_REAL_ENABLED = 'false';
        process.env.BLOQUEIO_SO_LOGINS = 'outro.login';
        const g = await get('/api/clientes/100/bloqueio', u.dono);
        assert.strictEqual(g.body.ligado, false);
        assert.strictEqual(g.body.desbloqueio_disponivel, true);
        assert.strictEqual(g.body.bloqueio.estado, 'bloqueado');
        const r = await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
        // ... e o bloquear continua travado
        assert.strictEqual((await bloquearTio()).status, 503);
    });

    test('R6: desligado, o pagamento tambem libera (timer)', async () => {
        await bloquearTio();
        process.env.BLOQUEIO_REAL_ENABLED = 'false';
        await baixaDepois();
        const r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Cliente Teste']);
    });
});

describe('3. promessa', () => {
    const prometer = (corpo) => post('/api/promessas', u.dono, { cliente_id: 'cob1', nome: 'Cliente Teste', data_promessa: '2026-12-10', ...corpo });

    test('R11: responde na hora com desbloqueio pendente; libera em segundo plano; X+1 as 9h rebloqueia e avisa', async () => {
        await bloquearTio();
        const p = await prometer();
        assert.strictEqual(p.status, 200, JSON.stringify(p.body));
        assert.strictEqual(p.body.desbloqueio, 'pendente');
        await bloqueio._aguardarSegundoPlano();
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().promessa_ate, '2026-12-10');
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
        assert.strictEqual(db._doc('clientes', 'cob1').status, 'promessa');
        assert.ok(db._docs('auditoria').some(([, a]) => a.acao === 'bloqueio.promessa_recebida' && a.nome === 'Dono'), 'auditoria de quem');

        relogio = BRT('2026-12-10T23:00:00');
        await bloqueio.rodarRotina(db);
        relogio = BRT('2026-12-11T08:59:00');
        await bloqueio.rodarRotina(db);
        assert.strictEqual(doc().estado, 'liberado');

        relogio = BRT('2026-12-11T09:00:30');
        const r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.rebloqueados.length, 1);
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().origem, 'promessa_vencida');
        const lista = avisos.find((a) => a.evento === 'bloqueio_promessa_vencida');
        assert.ok(lista && /Cliente Teste/.test(lista.texto));
        semSenhaEmLugarNenhum([p]);
    });

    test('R11: retry do mesmo pedido nao duplica a promessa', async () => {
        await bloquearTio();
        const a = await prometer();
        const b = await prometer();
        assert.strictEqual(b.body.id, a.body.id);
        assert.strictEqual(b.body.repetida, true);
        assert.strictEqual(db._docs('promessas').length, 1);
        await bloqueio._aguardarSegundoPlano();
        assert.strictEqual(edits(), 2, 'um bloqueio + um desbloqueio');
    });

    test('R1: promessa so com nome (sem cliente_id) NAO desbloqueia ninguem', async () => {
        await bloquearTio();
        const p = await post('/api/promessas', u.dono, { nome: 'Cliente Teste', data_promessa: '2026-12-10' });
        assert.strictEqual(p.status, 200);
        assert.strictEqual(p.body.desbloqueio, undefined);
        await bloqueio._aguardarSegundoPlano();
        assert.strictEqual(doc().estado, 'bloqueado');
    });

    test('R3: data invalida, vazia de sentido, passada ou distante = 400 e nada muda', async () => {
        await bloquearTio();
        for (const data of ['lixo', '2026-12-07', '2027-06-01', '2026-02-31']) {
            const p = await prometer({ data_promessa: data });
            assert.strictEqual(p.status, 400, data);
            assert.strictEqual(p.body.codigo, 'data_promessa_invalida');
        }
        assert.strictEqual(db._docs('promessas').length, 0);
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(bloqueio.dataPromessaValida('2027-01-07'), '2027-01-07', 'hoje + 30 vale');
        assert.strictEqual(bloqueio.dataPromessaValida(null), null);
    });

    test('R2: promessa estendida para cliente ja liberado atualiza promessa_ate (nao rebloqueia na data velha)', async () => {
        await bloquearTio();
        await prometer();
        await bloqueio._aguardarSegundoPlano();
        relogio = BRT('2026-12-10T10:00:00');
        const p = await prometer({ data_promessa: '2026-12-20' });
        assert.strictEqual(p.body.desbloqueio, 'pendente');
        await bloqueio._aguardarSegundoPlano();
        assert.strictEqual(doc().promessa_ate, '2026-12-20');
        relogio = BRT('2026-12-11T09:00:30');
        const r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.rebloqueados.length, 0);
        assert.strictEqual(doc().estado, 'liberado');
    });

    test('R2: promessa que chega durante o bloqueio libera logo depois dele', async () => {
        let soltar;
        const segura = new Promise((ok) => { soltar = ok; });
        const derrubar = sgpRede.derrubarSessao;
        sgpRede.derrubarSessao = async (login) => { await segura; return derrubar(login); };
        const b = bloquearTio().then((r) => r);   // supertest so envia no then
        while (doc()?.estado !== 'bloqueando' || !sgp.chamadas.includes('senha/edit')) await new Promise((ok) => setImmediate(ok));
        const p = await prometer();
        assert.strictEqual(p.body.desbloqueio, 'pendente');
        await bloqueio._aguardarSegundoPlano();
        assert.strictEqual(doc().promessa_pendente.ate, '2026-12-10');
        soltar();
        const r = await b;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().promessa_ate, '2026-12-10');
        assert.strictEqual(doc().promessa_pendente, null);
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
    });

    test('quem pagou dentro da promessa nao e rebloqueado', async () => {
        await bloquearTio();
        await prometer();
        await bloqueio._aguardarSegundoPlano();
        await baixaDepois();
        relogio = BRT('2026-12-11T09:00:30');
        const r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.rebloqueados.length, 0);
        assert.strictEqual(doc().aguarda_promessa, false);
    });
});

describe('4. pagou, libera', () => {
    test('baixa no painel DEPOIS do bloqueio desbloqueia e avisa o dono', async () => {
        await bloquearTio();
        await baixaDepois();
        const r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Cliente Teste']);
        assert.strictEqual(doc().liberado_motivo, 'pagou');
        assert.strictEqual(db._doc('clientes', 'cob1').status, 'pago');
        assert.ok(avisos.some((a) => /Cliente Teste pagou e foi liberado/.test(a.texto)));
    });

    test('R8: status pago solto ou baixa ANTES do bloqueio nao libera', async () => {
        await bloquearTio();
        await db.collection('clientes').doc('cob1').update({ status: 'pago' });
        await baixaDepois(-60);
        const r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.liberados.length, 0);
        assert.strictEqual(doc().estado, 'bloqueado');
    });

    test('SGP: sem titulo vencido E pago desde o dia do bloqueio libera; so sem vencido nao', async () => {
        await post('/api/clientes/200/bloqueio', u.dono, {});
        sgp.titulos = { vencidos: 0, pagamentos: ['2026-11-10'] };
        let r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.liberados.length, 0, 'pagamento antigo nao conta');
        sgp.titulos = { vencidos: 0, pagamentos: ['2026-12-08'] };
        r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Outro Cliente']);
    });

    test('R9: SGP que nao responde = contrato pulado, nunca "nao pagou" nem rebloqueio', async () => {
        await post('/api/clientes/200/bloqueio', u.dono, {});
        sgp.falharTitulos = true;
        const r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.pulados, ['200']);
        // promessa vencida com leitura falhando: nao rebloqueia
        await bloqueio.desbloquear(db, { contratoId: '200', motivo: 'promessa', promessaAte: '2026-12-08', quem: { nome: 'x' } });
        relogio = BRT('2026-12-09T09:30:00');
        const s = await bloqueio.rodarRotina(db);
        assert.strictEqual(s.rebloqueados.length, 0);
        assert.strictEqual(db._doc('bloqueios', '200').estado, 'liberado');
    });

    test('R10: timer reivindica com o seq lido: doc mudou no meio = nada feito', async () => {
        await bloquearTio();
        const seq = doc().seq;
        await db.collection('bloqueios').doc('100').update({ seq: seq + 1 });
        await assert.rejects(bloqueio.desbloquear(db, { contratoId: '100', motivo: 'pagou', quem: { nome: 'sistema' }, esperadoSeq: seq }), (e) => e.codigo === 'mudou');
        assert.strictEqual(doc().estado, 'bloqueado');
    });
});

describe('5. flags e permissao', () => {
    test('login fora de BLOQUEIO_SO_LOGINS = 403 enquanto a lista nao esta vazia', async () => {
        process.env.BLOQUEIO_SO_LOGINS = 'login_de_teste';
        const fora = await post('/api/clientes/200/bloqueio', u.dono, {});
        assert.strictEqual(fora.status, 403);
        assert.strictEqual(fora.body.codigo, 'login_fora_do_teste');
        assert.deepStrictEqual(sgp.chamadas, []);
        assert.strictEqual((await bloquearTio()).status, 200);
        const g = await get('/api/clientes/200/bloqueio', u.dono);
        assert.strictEqual(g.body.restrito_a_teste, true);
        assert.deepStrictEqual(g.body.logins, [{ login: 'outro.login', liberado: false }]);
        process.env.BLOQUEIO_SO_LOGINS = '';
        assert.strictEqual((await post('/api/clientes/200/bloqueio', u.dono, {})).status, 200);
    });

    test('flag desligada (padrao) = 503 sem tocar no SGP; sem chave tambem', async () => {
        delete process.env.BLOQUEIO_REAL_ENABLED;
        const r = await bloquearTio();
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.codigo, 'bloqueio_desligado');
        process.env.BLOQUEIO_REAL_ENABLED = 'true';
        process.env.BLOQUEIO_CHAVE = 'curta';
        assert.strictEqual((await bloquearTio()).status, 503);
        assert.deepStrictEqual(sgp.chamadas, []);
        const g = await get('/api/clientes/100/bloqueio', u.dono);
        assert.strictEqual(g.body.motivo_desligado, 'sem_chave');
        assert.strictEqual(g.body.desbloqueio_disponivel, false);
        assert.strictEqual((await bloqueio.rodarRotina(db)).ligado, false);
    });

    test('so dono e administrador bloqueiam; pode_bloquear respeita a permissao e o POP', async () => {
        for (const quem of [u.atendente, u.interno]) assert.strictEqual((await bloquearTio(quem)).status, 403, quem.login);
        assert.deepStrictEqual(sgp.chamadas, []);
        assert.strictEqual((await get('/api/clientes/100/bloqueio', u.atendente)).body.pode_bloquear, false);
        const gj = await get('/api/clientes/100/bloqueio', u.socioOuro);
        assert.ok([403, 404].includes(gj.status) || gj.body.pode_bloquear === false, `POP JME fora dele: ${gj.status} ${JSON.stringify(gj.body)}`);
        assert.strictEqual((await get('/api/clientes/200/bloqueio', u.socioOuro)).body.pode_bloquear, true, 'POP OURO dele');
        assert.strictEqual((await post('/api/clientes/100/bloqueio', u.socioOuro, {})).status, 404, 'escrever no POP dos outros = 404');
        assert.strictEqual((await post('/api/clientes/200/bloqueio', u.socioOuro, {})).status, 200, 'no POP dele funciona');
        assert.strictEqual((await bloquearTio(u.admin)).status, 200);
    });

    test('login de outro contrato = 404 sem chamar o SGP', async () => {
        assert.strictEqual((await bloquearTio(u.dono, { login: 'outro.login' })).status, 404);
        assert.deepStrictEqual(sgp.chamadas, []);
    });
});

describe('adaptador do SGP (um lugar so)', () => {
    test('senha/edit manda { servico, tipo: 1, senha }; titulos por cpfcnpj, filtrados pelo contrato', async () => {
        const chamar = sgpService.chamar;
        const listar = sgpService.listarTitulos;
        const enviados = [];
        sgpService.chamar = async (caminho, corpo) => { enviados.push({ caminho, corpo }); return { resposta: 'Senha alterada.', _status: 200 }; };
        try {
            const r = await adaptadorReal.alterarSenhaServico('555', 'novasenhax1');
            assert.deepStrictEqual(enviados, [{ caminho: '/api/ura/cliente/servico/senha/edit/', corpo: { servico: 555, tipo: 1, senha: 'novasenhax1' } }]);
            assert.deepStrictEqual(r, { http: 200, texto: 'Senha alterada.' });
            assert.strictEqual((await adaptadorReal.alterarSenhaServico('abc', 'x')).erro, 'pedido_invalido');
            assert.strictEqual(enviados.length, 1);

            const pedidos = [];
            sgpService.listarTitulos = async (cpf) => {
                pedidos.push(cpf);
                return [
                    { clienteContrato: 100, status: 'aberto', dataVencimento: '2026-11-10' },
                    { clienteContrato: 100, status: 'pago', dataPagamento: '2026-12-08 10:00:00' },
                    { clienteContrato: 999, status: 'aberto', dataVencimento: '2026-10-10' },
                ];
            };
            assert.deepStrictEqual(await adaptadorReal.titulosDoContrato('100', '11122233344', '2026-12-08'), { vencidos: 1, pagamentos: ['2026-12-08'] });
            assert.deepStrictEqual(pedidos, ['11122233344']);
            sgpService.listarTitulos = async () => [{ status: 'aberto', dataVencimento: '2026-11-10' }];
            assert.strictEqual((await adaptadorReal.titulosDoContrato('100', '11122233344')).erro, 'titulo_sem_contrato');
            sgpService.listarTitulos = async () => null;
            assert.strictEqual((await adaptadorReal.titulosDoContrato('100', '11122233344')).erro, 'sgp_indisponivel');
        } finally {
            sgpService.chamar = chamar;
            sgpService.listarTitulos = listar;
        }
    });
});

describe('rodada 2 da revisao', () => {
    const prometer = (corpo) => post('/api/promessas', u.dono, { cliente_id: 'cob1', nome: 'Cliente Teste', data_promessa: '2026-12-10', ...corpo });

    test('R2.1: promessa que nao libera avisa o dono, fica no doc e a rotina tenta de novo ate liberar', async () => {
        await bloquearTio();
        const ler = sgpRede.servicoAoVivo;
        sgpRede.servicoAoVivo = async () => ({ erro: 'sgp_indisponivel' });
        const p = await prometer();
        assert.strictEqual(p.body.desbloqueio, 'pendente');
        await bloqueio._aguardarSegundoPlano();
        await new Promise((ok) => setImmediate(ok));
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().promessa_pendente.ate, '2026-12-10');
        assert.ok(avisos.some((a) => a.evento === 'bloqueio_promessa_falhou' && /Cliente Teste/.test(a.texto)), JSON.stringify(avisos));
        // SGP volta: a rotina de 15 min libera.
        sgpRede.servicoAoVivo = ler;
        const r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Cliente Teste']);
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().promessa_ate, '2026-12-10');
        assert.strictEqual(doc().promessa_pendente, null);
        assert.strictEqual(sgp.senhas.login_de_teste, SENHA);
    });

    test('R2.1: promessa pendente vencida sai do doc sem liberar', async () => {
        await bloquearTio();
        await db.collection('bloqueios').doc('100').update({ promessa_pendente: { ate: '2026-12-09', em: new Date(relogio).toISOString() }, promessa_pendente_ativa: true });
        relogio = BRT('2026-12-10T10:00:00');
        await bloqueio.rodarRotina(db);
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().promessa_pendente, null);
        assert.strictEqual(doc().promessa_pendente_ativa, false);
    });

    test('R2.2: promessa_pendente velha (de antes da op) nao desfaz um bloqueio novo', async () => {
        await db.collection('bloqueios').doc('100').set({
            contrato_id: '100', estado: 'liberado', login: 'login_de_teste', seq: 5,
            promessa_pendente: { ate: '2026-12-20', em: '2026-12-01T10:00:00.000Z' }, promessa_pendente_ativa: true,
        });
        const r = await bloquearTio();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().promessa_pendente, null);
        assert.notStrictEqual(sgp.senhas.login_de_teste, SENHA);
    });

    test('R2.3: retomar de falhou com cifrada: nunca sobrescreve a original; senha estranha = conferir', async () => {
        sgp.recusar = true;
        await bloquearTio();
        const cifrada = doc().senha_original;
        sgp.recusar = false;
        sgp.senhas.login_de_teste = 'MexidaNoSgp#9';
        const r = await bloquearTio();
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.codigo, 'conferir');
        assert.strictEqual(doc().estado, 'conferir');
        assert.strictEqual(doc().senha_original, cifrada, 'a original nao foi tocada');
        assert.strictEqual(sgp.senhas.login_de_teste, 'MexidaNoSgp#9');
    });

    test('R2.3: retomar de falhou com a original no SGP bloqueia sem regravar a cifrada', async () => {
        sgp.recusar = true;
        await bloquearTio();
        const cifrada = doc().senha_original;
        sgp.recusar = false;
        const r = await bloquearTio();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().senha_original, cifrada);
        assert.strictEqual(bloqueio.decifrar(doc().senha_original, '100'), SENHA);
    });

    test('R2.4/R3.2: cobranca do painel: com outro ciclo vencido em aberto nao libera; o SGP nao veta, so avisa uma vez', async () => {
        await bloquearTio();
        const hist = db.collection('clientes').doc('cob1').collection('historico_pagamentos');
        await hist.doc('10-2026').set({ status: 'pendente' });
        await baixaDepois();
        let r = await bloqueio.rodarRotina(db);
        assert.strictEqual(r.liberados.length, 0, 'ciclo 10/2026 em aberto');
        await hist.doc('10-2026').set({ status: 'isento' });
        sgp.titulos = { vencidos: 2, pagamentos: [] };
        r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Cliente Teste'], 'painel diz pago: SGP nao veta');
        assert.strictEqual(avisos.filter((a) => a.evento === 'bloqueio_divergencia_sgp').length, 1);
    });

    test('R3.2: fora da cobranca do painel, o SGP decide (vencido veta; leitura falhou pula)', async () => {
        await post('/api/clientes/200/bloqueio', u.dono, {});
        sgp.titulos = { vencidos: 1, pagamentos: ['2026-12-08'] };
        assert.strictEqual((await bloqueio.rodarRotina(db)).liberados.length, 0);
        sgp.falharTitulos = true;
        assert.deepStrictEqual((await bloqueio.rodarRotina(db)).pulados, ['200']);
        sgp.falharTitulos = false;
        sgp.titulos = { vencidos: 0, pagamentos: ['2026-12-08'] };
        assert.deepStrictEqual((await bloqueio.rodarRotina(db)).liberados, ['Outro Cliente']);
    });

    test('R2.5: sem conseguir conferir o bloqueio, a promessa responde 503 e nada e gravado', async () => {
        const original = bloqueio.ativosDaCobranca;
        bloqueio.ativosDaCobranca = async () => { throw new Error('firestore fora'); };
        try {
            const p = await prometer();
            assert.strictEqual(p.status, 503);
            assert.strictEqual(p.body.codigo, 'bloqueio_indisponivel');
            assert.strictEqual(db._docs('promessas').length, 0);
        } finally {
            bloqueio.ativosDaCobranca = original;
        }
    });
});

describe('rodada 3 da revisao', () => {
    const prometer = (corpo) => post('/api/promessas', u.dono, { cliente_id: 'cob1', nome: 'Cliente Teste', data_promessa: '2026-12-10', ...corpo });

    test('R3.1: promessa pendente em conferir: larga e avisa UMA vez, nao a cada 15 min', async () => {
        await bloquearTio();
        sgp.senhas.login_de_teste = 'MexidaNoSgp#9';
        await post('/api/clientes/100/desbloqueio', u.dono);   // -> conferir
        avisos.length = 0;
        await db.collection('bloqueios').doc('100').update({ promessa_pendente: { ate: '2026-12-10', em: new Date(relogio).toISOString() }, promessa_pendente_ativa: true });
        await bloqueio.rodarRotina(db);
        await bloqueio.rodarRotina(db);
        relogio += 15 * 60000;
        await bloqueio.rodarRotina(db);
        assert.strictEqual(avisos.filter((a) => a.evento === 'bloqueio_promessa_falhou').length, 1);
        assert.strictEqual(doc().promessa_pendente, null);
        assert.strictEqual(doc().estado, 'conferir');
    });

    test('R3.1: falha nao transitoria (nao_confirmado) larga a promessa; transitoria (SGP fora) tenta de novo', async () => {
        await bloquearTio();
        const ler = sgpRede.servicoAoVivo;
        sgpRede.servicoAoVivo = async () => ({ erro: 'sgp_indisponivel' });
        await prometer();
        await bloqueio._aguardarSegundoPlano();
        await bloqueio.rodarRotina(db);
        assert.ok(doc().promessa_pendente, 'SGP fora: continua tentando');
        sgpRede.servicoAoVivo = ler;
        sgp.recusar = true;   // devolve a senha, mas o SGP nao aplica -> nao_confirmado
        await bloqueio.rodarRotina(db);
        assert.strictEqual(doc().promessa_pendente, null, 'nao transitorio: largou');
        const n = avisos.filter((a) => a.evento === 'bloqueio_promessa_falhou').length;
        await bloqueio.rodarRotina(db);
        assert.strictEqual(avisos.filter((a) => a.evento === 'bloqueio_promessa_falhou').length, n, 'sem repetir');
    });

    test('R3.1: aviso ao dono tem trava de 6 h por contrato e tipo', async () => {
        await bloquearTio();
        sgp.senhas.login_de_teste = 'MexidaNoSgp#9';
        await post('/api/clientes/100/desbloqueio', u.dono);
        await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(avisos.filter((a) => a.evento === 'bloqueio_senha_mudou').length, 1);
        relogio += 6 * 3600000 + 1;
        await post('/api/clientes/100/desbloqueio', u.dono);
        assert.strictEqual(avisos.filter((a) => a.evento === 'bloqueio_senha_mudou').length, 2);
    });

    test('R3.3: dia 30 usa o ciclo de status: o mes ainda nao vencido nao conta', async () => {
        await db.collection('clientes').doc('cob1').update({ dia_vencimento: 30 });
        relogio = BRT('2026-12-20T15:00:00');
        await bloquearTio();
        const hist = db.collection('clientes').doc('cob1').collection('historico_pagamentos');
        // ciclo de status do dia 30 em 20/12 = 11/2026 (o 12/2026 ainda nao venceu)
        await hist.doc('12-2026').set({ status: 'pendente' });
        await hist.doc('11-2026').set({ status: 'pago', pago_em: new Date(relogio + 3600000).toISOString() });
        const r = await bloqueio.rodarRotina(db);
        assert.deepStrictEqual(r.liberados, ['Cliente Teste']);
    });

    test('R3.4: promessa durante o bloqueio que nao consegue liberar fica pendente e avisa', async () => {
        let soltar;
        const segura = new Promise((ok) => { soltar = ok; });
        const derrubar = sgpRede.derrubarSessao;
        sgpRede.derrubarSessao = async (login) => { await segura; return derrubar(login); };
        const b = bloquearTio().then((r) => r);
        while (doc()?.estado !== 'bloqueando' || !sgp.chamadas.includes('senha/edit')) await new Promise((ok) => setImmediate(ok));
        await prometer();
        await bloqueio._aguardarSegundoPlano();
        const ler = sgpRede.servicoAoVivo;
        sgpRede.servicoAoVivo = async (c, l, o) => (sgp.chamadas.includes('disconnect') ? { erro: 'sgp_indisponivel' } : ler(c, l, o));
        soltar();
        const r = await b;
        assert.strictEqual(r.status, 200);
        assert.strictEqual(doc().estado, 'bloqueado');
        assert.strictEqual(doc().promessa_pendente.ate, '2026-12-10');
        assert.ok(avisos.some((a) => a.evento === 'bloqueio_promessa_falhou'));
        sgpRede.servicoAoVivo = ler;
        await bloqueio.rodarRotina(db);
        assert.strictEqual(doc().estado, 'liberado');
    });

    test('R3.5: bloqueio que desiste com promessa no meio volta a liberado COM o prazo', async () => {
        let soltar;
        const segura = new Promise((ok) => { soltar = ok; });
        const ler = sgpRede.servicoAoVivo;
        let primeira = true;
        sgpRede.servicoAoVivo = async (c, l, o) => {
            if (primeira) { primeira = false; await segura; return { erro: 'servico_nao_encontrado' }; }
            return ler(c, l, o);
        };
        const b = bloquearTio().then((r) => r);
        while (doc()?.estado !== 'bloqueando') await new Promise((ok) => setImmediate(ok));
        await prometer();
        await bloqueio._aguardarSegundoPlano();
        soltar();
        assert.strictEqual((await b).status, 404);
        assert.strictEqual(doc().estado, 'liberado');
        assert.strictEqual(doc().promessa_ate, '2026-12-10');
        assert.strictEqual(doc().aguarda_promessa, true);
        assert.strictEqual(doc().promessa_pendente, null);
    });

    test('R3.5: retomar op velha mantem a promessa que chegou durante a op original', async () => {
        const inicio = new Date(relogio).toISOString();
        await db.collection('bloqueios').doc('100').set({
            contrato_id: '100', estado: 'bloqueando', login: 'login_de_teste', seq: 3, estado_antes: 'liberado',
            op: { id: 'velha', tipo: 'bloquear', em: inicio, origem_em: inicio },
            promessa_pendente: { ate: '2026-12-10', em: new Date(relogio + 60000).toISOString() }, promessa_pendente_ativa: true,
        });
        relogio += 11 * 60000;
        const r = await bloquearTio();
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(doc().estado, 'liberado', 'a promessa da op original foi honrada');
        assert.strictEqual(doc().promessa_ate, '2026-12-10');
    });
});
