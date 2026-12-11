// test/iaWhatsapp.test.js
// IA assistente no WhatsApp: tudo mockado (API do Claude, Firestore, SGP e OLT).
// NUNCA chama a API real nem gasta credito.
'use strict';

process.env.ADMIN_PHONE = '5581990000001';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarIaWhatsapp, habilitada, ehAdmin } = require('../services/iaWhatsapp');
const { criarSessoes, TTL_MS } = require('../services/iaWhatsapp/sessao');
const { criarCusto, calcularUsd } = require('../services/iaWhatsapp/custo');
const { criarFerramentas, FERRAMENTAS } = require('../services/iaWhatsapp/ferramentas');
const { criarAgente } = require('../services/iaWhatsapp/agente');

// ── Firestore falso ──
function criarDb(seed = {}) {
    const cols = new Map(Object.entries(seed).map(([k, v]) => [k, new Map(Object.entries(v))]));
    const col = (n) => { if (!cols.has(n)) cols.set(n, new Map()); return cols.get(n); };
    let auto = 0;
    const docRef = (n, id) => ({
        id,
        get: async () => ({ exists: col(n).has(id), data: () => col(n).get(id) }),
        set: async (d, o) => { col(n).set(id, o?.merge ? { ...(col(n).get(id) || {}), ...d } : d); },
        delete: async () => { col(n).delete(id); },
    });
    const consulta = (n, filtros = [], lim = null, apos = null) => ({
        where: (campo, _op, v) => consulta(n, [...filtros, [campo, v]], lim, apos),
        orderBy: () => consulta(n, filtros, lim, apos),
        limit: (x) => consulta(n, filtros, x, apos),
        startAfter: (c) => consulta(n, filtros, lim, c),
        get: async () => {
            let ids = [...col(n).keys()].sort();
            if (apos) ids = ids.filter((i) => i > apos);
            ids = ids.filter((i) => filtros.every(([c, v]) => col(n).get(i)[c] === v));
            if (lim) ids = ids.slice(0, lim);
            const docs = ids.map((i) => ({ id: i, data: () => col(n).get(i) }));
            return { empty: !docs.length, size: docs.length, docs };
        },
    });
    return {
        cols,
        collection: (n) => ({ doc: (id) => docRef(n, id), add: async (d) => { col(n).set(`auto${++auto}`, d); }, ...consulta(n) }),
        runTransaction: async (fn) => fn({
            get: (ref) => ref.get(),
            set: (ref, d, o) => ref.set(d, o),
        }),
    };
}

const cliente = (id, nome, cpf, login, extra = {}) => ({
    id, nome, cpfcnpj: cpf, contratos: [{ id: id * 10, contratoCentralLogin: login, status: 'Ativo', servicos: [{ login, plano: { nome: 'Fibra 300' } }] }], ...extra,
});

const sgpFalso = (titulos = [], radius = []) => ({
    chamadas: [],
    sgpAtivo: () => true,
    TITULO_PAGO: 'pago',
    listarTitulos: async () => titulos,
    resumoAbertos: (t) => {
        const ab = t.filter((x) => x.status === 'aberto');
        return ab.length ? { quantidade: ab.length, vencidos: ab.length, total: 99.9, maisAntigo: { vencimento: ab[0].dataVencimento, valor: 99.9, link: 'http://x', pix: 'SEGREDO-PIX' } } : null;
    },
    chamar: async function (caminho, f) { this.chamadas.push([caminho, f]); return { sessoes: radius }; },
});

const oltFalsa = (on = true, leitura = null) => ({
    lidos: [],
    habilitada: () => on, configCompleta: () => on, TTL: { sinal: 1 },
    lembrar: async (_k, _t, fn) => fn(),
    obterLeituras: function () {
        return { sinalDaOnuPorSerial: async (sn) => { this.lidos.push(sn); return leitura || { onu: { estado: 'online' }, sinal: { rxDbm: -20 }, diagnostico: { causa: 'ok' } }; } };
    },
});

const SEED = () => ({
    sgp_clientes: {
        a: cliente(1, 'Maria Silva', '11111111111', 'marias'),
        b: cliente(2, 'Joao Souza', '22222222222', 'joaos'),
        c: cliente(3, 'Joao Pereira', '33333333333', 'joaop'),
        d: cliente(4, 'Ana Cabo', '44444444444', 'anac'),
    },
    sgp_onus: { o1: { login: 'marias', phy_addr: '48575443AABBCCDD', slot: 7, pon: 0, mode: 'PPPoE', info_rx: -19 } },
});

// ── API do Claude falsa ──
function apiFalsa(roteiro) {
    const chamadas = [];
    return {
        chamadas,
        messages: { create: async (req) => { chamadas.push(JSON.parse(JSON.stringify(req))); const r = roteiro.shift(); if (r instanceof Error) throw r; return r; } },
    };
}
const usage = { input_tokens: 1000, output_tokens: 200 };
const fala = (t) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }], usage });
const usaTool = (nome, input, id = 'tu1') => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: nome, input }], usage });

// ── roteamento ──
let db, enviados, agente, ia, agoraMs;
const msg = (texto, numero = '5581990000001', extra = {}) => ({ id: 'm', jid: `${numero}@s.whatsapp.net`, numero, texto, tipo: 'texto', ...extra });

function montar(env = {}, agenteResp = 'resposta da IA') {
    agente = { chamadas: [], responder: async function (a) { this.chamadas.push(a); return { texto: agenteResp, ferramentas: [{ nome: 'consultarCliente', entrada: { busca: 'x' } }], usage, usd: 0.01, passos: 1 }; } };
    ia = criarIaWhatsapp({
        db, agente,
        sessoes: criarSessoes({ db, agora: () => agoraMs }),
        enviar: async (jid, t) => { enviados.push({ jid, t }); },
        env: { ADMIN_PHONE: '5581990000001', IA_WHATSAPP_ENABLED: 'true', ...env },
    });
}

beforeEach(() => { db = criarDb(); enviados = []; agoraMs = 1_800_000_000_000; montar(); });

test('flag desligada: nada acontece, nem !bot de admin', async () => {
    montar({ IA_WHATSAPP_ENABLED: 'false' });
    assert.strictEqual(await ia.tratar(msg('!bot')), false);
    assert.strictEqual(enviados.length, 0);
    assert.strictEqual(habilitada({}), false);
    assert.strictEqual(habilitada({ IA_WHATSAPP_ENABLED: 'true' }), true);
});

test('nao-admin e ignorado: sem resposta, sem sessao', async () => {
    assert.strictEqual(await ia.tratar(msg('!bot', '5581999990000')), false);
    assert.strictEqual(await ia.tratar(msg('oi', '5581999990000')), false);
    assert.strictEqual(enviados.length, 0);
    assert.strictEqual(db.cols.get('ia_sessoes')?.size || 0, 0);
    assert.strictEqual(ehAdmin('5581999990000', { ADMIN_PHONE: '5581990000001' }), false);
});

test('EQUIPE_PHONE nao e admin; LID nao reconhecido e ignorado', async () => {
    assert.strictEqual(ehAdmin('5581977776666', { ADMIN_PHONE: '5581990000001', EQUIPE_PHONE: '5581977776666' }), false);
    assert.strictEqual(await ia.tratar(msg('!bot', '5581990000001', { ehLid: true })), false);
    assert.strictEqual(enviados.length, 0);
});

test('!bot abre sessao; mensagem seguinte vai pro agente; sem !bot nao vai', async () => {
    assert.strictEqual(await ia.tratar(msg('oi, ta conectado?')), false);   // sem sessao: segue atendimento normal
    assert.strictEqual(agente.chamadas.length, 0);

    assert.strictEqual(await ia.tratar(msg('!bot')), true);
    assert.match(enviados[0].t, /IA da JME aberta/);

    assert.strictEqual(await ia.tratar(msg('o fulano ta conectado?')), true);
    assert.strictEqual(agente.chamadas.length, 1);
    assert.strictEqual(agente.chamadas[0].texto, 'o fulano ta conectado?');
    // So ADMIN_PHONE chega aqui: as ferramentas do painel recebem acesso total (todos os POPs).
    assert.strictEqual(agente.chamadas[0].contexto.acesso.acessoTotal, true);
    assert.strictEqual(agente.chamadas[0].contexto.acesso.pops, null);
    assert.strictEqual(enviados[1].t, 'resposta da IA');
    assert.strictEqual(enviados[1].jid, '5581990000001@s.whatsapp.net');   // mesmo thread
    assert.strictEqual([...db.cols.get('ia_logs').values()].length, 1);     // auditoria
    assert.strictEqual([...db.cols.get('ia_logs').values()][0].ferramentas[0].nome, 'consultarCliente');
});

test('!sair fecha a sessao; proxima mensagem nao vai pra IA', async () => {
    await ia.tratar(msg('!bot'));
    await ia.tratar(msg('!sair'));
    assert.match(enviados.at(-1).t, /encerrada/);
    assert.strictEqual(await ia.tratar(msg('e agora?')), false);
    assert.strictEqual(agente.chamadas.length, 0);
});

test('15 min parado fecha; mensagem dentro do prazo renova', async () => {
    await ia.tratar(msg('!bot'));
    agoraMs += TTL_MS - 1000;
    assert.strictEqual(await ia.tratar(msg('ainda aqui')), true);     // renovou
    agoraMs += TTL_MS - 1000;
    assert.strictEqual(await ia.tratar(msg('ainda aqui 2')), true);
    agoraMs += TTL_MS + 1000;
    assert.strictEqual(await ia.tratar(msg('sumi um tempo')), false);  // venceu
});

test('tratar nunca rejeita: falha no envio vira false', async () => {
    ia = criarIaWhatsapp({ db, agente, sessoes: criarSessoes({ db, agora: () => agoraMs }), enviar: async () => { throw new Error('whatsapp caiu'); }, env: { ADMIN_PHONE: '5581990000001', IA_WHATSAPP_ENABLED: 'true' } });
    const orig = console.error; console.error = () => {};
    try { assert.strictEqual(await ia.tratar(msg('!bot')), false); } finally { console.error = orig; }
});

test('mensagem que nao e texto e ignorada', async () => {
    assert.strictEqual(await ia.tratar({ ...msg('x'), tipo: 'audio' }), false);
});

// ── ferramentas ──
const novasFerramentas = (sgp = sgpFalso(), olt = oltFalsa()) => criarFerramentas({ db: criarDb(SEED()), sgp, olt });

test('conjunto de ferramentas e SO LEITURA: nenhum nome de escrita', () => {
    const nomes = FERRAMENTAS.map((f) => f.name).sort();
    assert.deepStrictEqual(nomes, [
        'clientesPorSituacao', 'consultarCliente', 'diagnosticoQueda', 'foraAgora', 'numerosDoPainel', 'ocorrenciasAbertas',
        'onusSemAutorizacao', 'ordensServicoAbertas', 'promessasPagamento', 'quedasDoDia', 'resumoCliente', 'statusConexao', 'statusOnu',
    ]);
    assert.ok(nomes.every((n) => !/baixa|liquid|cadastr|criar|editar|atualizar|apagar|excluir|bloquear|liberar|autorizar|reiniciar|salvar|escrever|enviar|cobrar|abrir|gerar/i.test(n)));
    // e o codigo nao chama nenhum verbo de escrita do SGP/OLT/Firestore
    for (const arq of ['../services/iaWhatsapp/ferramentas', '../services/iaWhatsapp/ferramentasPainel']) {
        const src = require('node:fs').readFileSync(require.resolve(arq), 'utf8');
        assert.ok(!/liquidarTitulo|gerarMensalidade|autorizarOnu|runTransaction|\.update\(|(?<!memo)\.delete\(|\.batch\(|collection\([^)]*\)\.(doc\([^)]*\)\.)?(set|add)\(|metodo:\s*'POST'/.test(src), arq);
    }
});

test('consultarCliente: dado do cadastro + pagamento do SGP ao vivo, sem PIX', async () => {
    const sgp = sgpFalso([{ status: 'aberto', dataVencimento: '2026-12-01' }, { status: 'pago', dataVencimento: '2026-11-01', dataPagamento: '2026-11-02', valor: 99.9 }]);
    const f = novasFerramentas(sgp);
    const r = JSON.parse(await f.executar('consultarCliente', { busca: 'maria' }));
    assert.strictEqual(r.nome, 'Maria Silva');
    assert.strictEqual(r.pagamento.fonte, 'SGP ao vivo');
    assert.strictEqual(r.pagamento.em_aberto.quantidade, 1);
    assert.strictEqual(r.pagamento.ultimo_pago.pagamento, '2026-11-02');
    assert.ok(!JSON.stringify(r).includes('SEGREDO-PIX'));
});

test('cliente ambiguo: ferramenta devolve candidatos e avisa pra perguntar (nao escolhe)', async () => {
    const f = novasFerramentas();
    const r = JSON.parse(await f.executar('consultarCliente', { busca: 'joao' }));
    assert.strictEqual(r.ambiguo, true);
    assert.strictEqual(r.candidatos.length, 2);
    assert.match(r.aviso, /Nao escolha/);
    assert.strictEqual(r.nome, undefined);
    // as outras ferramentas tambem nao escolhem
    const s = JSON.parse(await f.executar('statusOnu', { cliente: 'joao' }));
    assert.strictEqual(s.ambiguo, true);
});

test('statusOnu: fibra le na OLT; cabo avisa que e cabo', async () => {
    const olt = oltFalsa();
    const f = novasFerramentas(sgpFalso(), olt);
    const fibra = JSON.parse(await f.executar('statusOnu', { cliente: 'marias' }));
    assert.strictEqual(fibra.tipo, 'fibra');
    assert.strictEqual(fibra.onus[0].fonte, 'OLT ao vivo');
    assert.deepStrictEqual(olt.lidos, ['48575443AABBCCDD']);
    const cabo = JSON.parse(await f.executar('statusOnu', { cliente: 'Ana Cabo' }));
    assert.strictEqual(cabo.tipo, 'sem_onu');
    assert.match(cabo.mensagem, /cabo/);
    assert.strictEqual(olt.lidos.length, 1);   // nao procurou ONU do cabo
});

test('statusOnu com OLT desligada cai na copia, sem tocar a OLT', async () => {
    const olt = oltFalsa(false);
    const f = novasFerramentas(sgpFalso(), olt);
    const r = JSON.parse(await f.executar('statusOnu', { cliente: 'marias' }));
    assert.match(r.onus[0].fonte, /copia SGP/);
    assert.strictEqual(olt.lidos.length, 0);
});

test('diagnosticoQueda valida o identificador e usa a OLT', async () => {
    const olt = oltFalsa();
    const f = novasFerramentas(sgpFalso(), olt);
    assert.ok(JSON.parse(await f.executar('diagnosticoQueda', { onu: 'lixo; reboot' })).erro);
    assert.strictEqual(JSON.parse(await f.executar('diagnosticoQueda', { onu: '48575443aabbccdd' })).diagnostico.causa, 'ok');
    assert.deepStrictEqual(olt.lidos, ['48575443AABBCCDD']);
});

test('statusConexao: so campos seguros do RADIUS (senha nunca sai)', async () => {
    const radius = [
        { username: 'marias', acctstarttime: '2026-12-05 10:00:00', acctstoptime: null, framedipaddress: '10.0.0.5', nas: 'NAS1', password: 'senha-pppoe', senha: 'x' },
        { username: 'outro', acctstarttime: '2026-12-05 10:00:00', password: 'de-outro' },
    ];
    const f = novasFerramentas(sgpFalso([], radius));
    const txt = await f.executar('statusConexao', { cliente: 'marias' });
    const r = JSON.parse(txt);
    assert.strictEqual(r.logins[0].sessao_ativa, true);
    assert.strictEqual(r.logins[0].ip, '10.0.0.5');
    assert.ok(!/senha|password|de-outro/i.test(txt));
});

test('resumoCliente junta tudo e tolera falha parcial', async () => {
    const sgp = sgpFalso();
    sgp.listarTitulos = async () => { throw new Error('SGP fora'); };
    const f = novasFerramentas(sgp);
    const r = JSON.parse(await f.executar('resumoCliente', { cliente: 'marias' }));
    assert.strictEqual(r.nome, 'Maria Silva');
    assert.ok(r.pagamento.indisponivel);
    assert.strictEqual(r.onu.tipo, 'fibra');
});

// ── agente ──
test('agente: ferramenta devolve dado e a IA responde com ele (sem inventar)', async () => {
    const api = apiFalsa([usaTool('consultarCliente', { busca: 'maria' }), fala('Maria Silva esta com 1 boleto em aberto (SGP ao vivo).')]);
    const custo = { liberada: async () => true, registrar: async () => ({ usd: 0.001 }) };
    const f = novasFerramentas(sgpFalso([{ status: 'aberto', dataVencimento: '2026-12-01' }]));
    const ag = criarAgente({ client: api, ferramentas: f, custo });
    const r = await ag.responder({ texto: 'maria pagou?' });
    assert.match(r.texto, /1 boleto/);
    assert.strictEqual(r.passos, 1);
    assert.deepStrictEqual(r.ferramentas.map((x) => x.nome), ['consultarCliente']);
    // o dado real da ferramenta voltou pra API como tool_result
    const volta = api.chamadas[1].messages.at(-1).content[0];
    assert.strictEqual(volta.type, 'tool_result');
    assert.strictEqual(volta.tool_use_id, 'tu1');
    assert.match(volta.content, /Maria Silva/);
    // modelo e ferramentas certos, e nenhuma ferramenta de escrita no pedido
    assert.strictEqual(api.chamadas[0].model, 'claude-sonnet-5-5');
    assert.strictEqual(api.chamadas[0].tools.length, FERRAMENTAS.length);
    assert.match(api.chamadas[0].system, /LISTE os candidatos/);
});

test('agente: cliente ambiguo -> resultado da ferramenta vira pergunta ao admin', async () => {
    const api = apiFalsa([usaTool('consultarCliente', { busca: 'joao' }), fala('Achei 2 Joao: Souza (final 2222) e Pereira (final 3333). Qual?')]);
    const f = novasFerramentas();
    const ag = criarAgente({ client: api, ferramentas: f, custo: { liberada: async () => true, registrar: async () => ({ usd: 0 }) } });
    const r = await ag.responder({ texto: 'verifica o joao' });
    assert.match(api.chamadas[1].messages.at(-1).content[0].content, /ambiguo/);
    assert.match(r.texto, /Qual\?/);
});

test('agente: erro de ferramenta volta como is_error; teto de passos para o laco', async () => {
    const f = { definicoes: FERRAMENTAS, executar: async () => { throw new Error('boom'); } };
    const roteiro = Array.from({ length: 5 }, (_, i) => usaTool('statusOnu', { cliente: 'x' }, `t${i}`));
    const api = apiFalsa(roteiro);
    const ag = criarAgente({ client: api, ferramentas: f, custo: { liberada: async () => true, registrar: async () => ({ usd: 0 }) }, maxPassos: 3 });
    const r = await ag.responder({ texto: 'x' });
    assert.strictEqual(r.limitePassos, true);
    assert.strictEqual(r.passos, 3);
    assert.strictEqual(api.chamadas.length, 4);
    assert.strictEqual(api.chamadas[1].messages.at(-1).content[0].is_error, true);
});

test('agente: API fora do ar -> avisa, nao lanca', async () => {
    const api = apiFalsa([new Error('rede caiu')]);
    const ag = criarAgente({ client: api, ferramentas: novasFerramentas(), custo: { liberada: async () => true, registrar: async () => ({ usd: 0 }) } });
    const orig = console.error; console.error = () => {};
    try {
        const r = await ag.responder({ texto: 'oi' });
        assert.match(r.texto, /indisponivel/);
        assert.ok(r.erro);
    } finally { console.error = orig; }
});

// ── custo ──
test('custo: tokens viram dolar (Sonnet 5.5) e acumulam em config/ia_custo', async () => {
    assert.strictEqual(calcularUsd({ input_tokens: 1_000_000, output_tokens: 1_000_000 }), 12);
    const c = criarCusto({ db });
    await c.registrar({ input_tokens: 1000, output_tokens: 200 });
    await c.registrar({ input_tokens: 1000, output_tokens: 200 });
    const doc = db.cols.get('config').get('ia_custo');
    assert.ok(Math.abs(doc.gasto_usd - 0.008) < 1e-9);
    assert.strictEqual(doc.desligada, false);
});

test('custo: ao chegar no teto a IA desliga e o alerta sai UMA vez; a IA para de responder', async () => {
    const alertas = [];
    db = criarDb({ config: { ia_custo: { gasto_usd: 89.999, teto_usd: 90 } } });
    const c = criarCusto({ db, alertar: async (e, t) => { alertas.push([e, t]); } });
    assert.strictEqual(await c.liberada(), true);
    const r = await c.registrar({ output_tokens: 10000 });    // +US$ 0.10
    assert.strictEqual(r.desligou, true);
    assert.strictEqual(alertas.length, 1);
    assert.strictEqual(alertas[0][0], 'ia_teto_custo');
    assert.strictEqual(db.cols.get('config').get('ia_custo').desligada, true);
    assert.strictEqual(await c.liberada(), false);
    await c.registrar({ output_tokens: 10 });
    assert.strictEqual(alertas.length, 1);                    // nao repete

    const api = apiFalsa([]);
    const ag = criarAgente({ client: api, ferramentas: novasFerramentas(), custo: c });
    const resp = await ag.responder({ texto: 'oi' });
    assert.strictEqual(resp.bloqueada, true);
    assert.strictEqual(api.chamadas.length, 0);               // nem chamou a API
});

test('custo: cruzar o teto no meio de um laco interrompe antes de rodar mais ferramenta', async () => {
    db = criarDb({ config: { ia_custo: { gasto_usd: 89.999, teto_usd: 90 } } });
    const c = criarCusto({ db, alertar: async () => {} });
    const api = apiFalsa([usaTool('consultarCliente', { busca: 'maria' })]);
    const ag = criarAgente({ client: api, ferramentas: novasFerramentas(), custo: c });
    const r = await ag.responder({ texto: 'maria?' });
    assert.strictEqual(r.bloqueada, true);
    assert.strictEqual(r.ferramentas.length, 0);
});

test('a chave da API nunca aparece em log nem em ia_logs', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-TESTE-NAO-VAZAR';
    try {
        await ia.tratar(msg('!bot'));
        await ia.tratar(msg('oi'));
        const tudo = JSON.stringify([...db.cols.values()].map((m) => [...m.values()])) + JSON.stringify(enviados);
        assert.ok(!tudo.includes('sk-ant-TESTE-NAO-VAZAR'));
        const fonte = require('node:fs').readdirSync(require('node:path').join(__dirname, '../services/iaWhatsapp'))
            .map((n) => require('node:fs').readFileSync(require('node:path').join(__dirname, '../services/iaWhatsapp', n), 'utf8')).join('\n');
        assert.ok(!/sk-ant-/.test(fonte));
    } finally { delete process.env.ANTHROPIC_API_KEY; }
});
