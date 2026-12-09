// test/redeOnline.test.js — Fase B: online quase ao vivo, quedas e aviso de queda em massa.
// SGP e Firestore falsos (o Firestore recusa consulta sem limit). Nada aqui fala com rede.
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');

const rede = require('../services/redeOnline');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

// O servico loga com emoji; no Node 20 o runner as vezes corrompe o stream com isso
// ("Unable to deserialize cloned data"). Mesmo remedio dos outros testes: silenciar.
let orig;
before(() => { orig = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {}; });
after(() => { [console.log, console.warn, console.error] = orig; });

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-05T15:00:00Z');   // 12:00 BRT

const sess = (logins) => logins.map((u) => ({ username: u, acctstoptime: null, framedipaddress: '10.0.0.9', password: 'pppoe-secreta', nas: 'NAS1' }));
const nomes = (prefixo, n) => Array.from({ length: n }, (_, i) => `${prefixo}${String(i + 1).padStart(2, '0')}`);
const sem = (lista, ...tirar) => lista.filter((l) => !tirar.flat().includes(l));

function cenario({ mapa = new Map(), alerta = false, enviarAdmins, dados = {} } = {}) {
    const c = {
        t: T0,
        resp: [],
        fila: [],           // respostas extras (dupla leitura)
        envios: [],
        leiturasSgp: 0,
    };
    c.db = criarFirestoreFalso({ sgp_espelho: { ultima_rodada: { concluida_em: '2026-12-05T06:31:00.000Z' } }, ...dados }, { exigirLimit: true });
    c.col = rede.criarColetor({
        db: c.db,
        lerSessoes: async () => { c.leiturasSgp++; return c.fila.length ? c.fila.shift() : c.resp; },
        carregarMapa: async () => mapa,
        enviarAdmins: enviarAdmins || (async (texto) => { c.envios.push(texto); return { enviado: true }; }),
        alertaLigado: () => alerta,
        agora: () => c.t,
        esperar: async (ms) => { c.t += ms; },
    });
    // Uma rodada com `logins` (ou resposta crua) e o relogio anda 5 min.
    c.passo = async (logins, { avancar = 5 } = {}) => {
        c.resp = Array.isArray(logins) ? sess(logins) : logins;
        c.fila.unshift(c.resp);   // 1a leitura da rodada; `fila` extra = repeticao
        const r = await c.col.rodada();
        c.t += avancar * MIN;
        return r;
    };
    c.atual = () => c.db._doc('sessoes_agora', 'atual');
    c.eventos = () => c.db._docs('sessoes_eventos').map(([id, d]) => ({ id, ...d }));
    return c;
}

const BASE = nomes('cli', 20);

describe('confirmacao de queda (N = 2 rodadas boas)', () => {
    test('some em 1 rodada -> so ausente; em 2 rodadas boas -> 1 evento com caiu_em certo', async () => {
        const c = cenario();
        const r1 = await c.passo(BASE);
        assert.strictEqual(r1.linha_de_base, true);
        await c.passo(sem(BASE, 'cli01'));
        assert.deepStrictEqual(Object.keys(c.atual().ausentes), ['cli01']);
        assert.strictEqual(c.eventos().length, 0);

        const r3 = await c.passo(sem(BASE, 'cli01'));
        assert.strictEqual(r3.novas_quedas, 1);
        const [ev] = c.eventos();
        assert.strictEqual(ev.login, 'cli01');
        assert.strictEqual(ev.caiu_em, new Date(T0).toISOString(), 'caiu_em = visto por ultimo (rodada 1)');
        assert.strictEqual(ev.confirmada_em, new Date(T0 + 10 * MIN).toISOString());
        assert.strictEqual(ev.voltou_em, null);
        assert.strictEqual(ev.em_massa, false);
        assert.strictEqual(ev.dia, '2026-12-05');
        assert.deepStrictEqual(c.atual().ausentes, {});
        assert.strictEqual(c.db._doc('sessoes_serie', '2026-12-05').quedas, 1);
    });

    test('reconexao curta (some 1 rodada e volta) nunca vira queda', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli02'));
        await c.passo(BASE);
        await c.passo(BASE);
        assert.strictEqual(c.eventos().length, 0);
        assert.deepStrictEqual(c.atual().ausentes, {});
    });

    test('evento nao guarda IP, MAC nem senha (so login e horarios)', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli03'));
        await c.passo(sem(BASE, 'cli03'));
        const texto = JSON.stringify(c.db._docs('sessoes_eventos')) + JSON.stringify(c.atual());
        assert.ok(!texto.includes('10.0.0.9'));
        assert.ok(!texto.includes('pppoe-secreta'));
        assert.ok(!/password|senha/i.test(texto));
    });
});

describe('rodada falha nao muda nada', () => {
    for (const [nome, resposta] of [
        ['null (SGP fora)', null],
        ['HTTP 500', { _httpErro: 500 }],
        ['nao-JSON', { _naoJson: true }],
        ['corpo vazio', { _vazio: true }],
        ['formato inesperado', { mensagem: 'erro interno' }],
        ['espera no portao', { _esperaPortao: true }],
    ]) {
        test(`falha: ${nome}`, async () => {
            const c = cenario();
            await c.passo(BASE);
            await c.passo(sem(BASE, 'cli01'));
            const antes = structuredClone(c.atual());
            const serieAntes = structuredClone(c.db._doc('sessoes_serie', '2026-12-05'));

            const r = await c.passo(resposta);
            assert.strictEqual(r.ok, false);
            const depois = c.atual();
            assert.deepStrictEqual(depois.logins, antes.logins);
            assert.deepStrictEqual(depois.ausentes, antes.ausentes);
            assert.strictEqual(depois.lido_em, antes.lido_em);
            assert.strictEqual(depois.falhas_seguidas, 1);
            assert.ok(depois.ultima_falha.motivo);
            assert.deepStrictEqual(c.db._doc('sessoes_serie', '2026-12-05'), serieAntes, 'balde da rodada falha fica AUSENTE (nunca 0)');
            assert.strictEqual(c.eventos().length, 0);
        });
    }

    test('falha entre duas boas nao confirma ninguem; falhas_seguidas sobe e volta a 0', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(null);
        await c.passo(null);
        assert.strictEqual(c.atual().falhas_seguidas, 2);
        await c.passo(sem(BASE, 'cli05'));
        assert.strictEqual(c.eventos().length, 0, 'ausente so envelhece com rodada boa');
        assert.deepStrictEqual(Object.keys(c.atual().ausentes), ['cli05']);
        assert.strictEqual(c.atual().falhas_seguidas, 0);
        await c.passo(sem(BASE, 'cli05'));
        assert.strictEqual(c.eventos().length, 1);
    });

    test('serie: balde da rodada falha ausente, boas presentes', async () => {
        const c = cenario();
        await c.passo(BASE);            // 12:00
        await c.passo(null);            // 12:05 falha
        await c.passo(BASE);            // 12:10
        const b = c.db._doc('sessoes_serie', '2026-12-05').b;
        assert.deepStrictEqual(Object.keys(b).sort(), ['1200', '1210']);
        assert.strictEqual(b['1200'].t, 20);
    });
});

describe('queda brusca (lista vazia ou > 40%): dupla leitura', () => {
    test('lista vazia e segunda leitura diferente -> nada gravado como queda', async () => {
        const c = cenario();
        await c.passo(BASE);
        c.fila.push(sess(BASE));          // a repeticao 60 s depois volta cheia
        const r = await c.passo([]);
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.motivo, 'queda_brusca_nao_confirmada');
        assert.strictEqual(c.leiturasSgp, 3);
        assert.deepStrictEqual(c.atual().ausentes, {});
        assert.strictEqual(c.atual().logins.length, 20);
        await c.passo(BASE);
        assert.strictEqual(c.eventos().length, 0);
    });

    test('queda de 60% confirmada pelas duas leituras -> aceita e eventos em_massa', async () => {
        const c = cenario();
        await c.passo(BASE);
        const ficam = BASE.slice(0, 8);
        c.fila.push(sess(ficam));
        const r = await c.passo(ficam);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.queda_brusca, true);
        assert.strictEqual(Object.keys(c.atual().ausentes).length, 12);
        await c.passo(ficam);
        const evs = c.eventos();
        assert.strictEqual(evs.length, 12);
        assert.ok(evs.every((e) => e.em_massa === true));
    });

    test('lista vazia nas duas leituras -> aceita (ASR caiu de verdade)', async () => {
        const c = cenario();
        await c.passo(BASE);
        c.fila.push(sess([]));
        const r = await c.passo([]);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(c.atual().total, 0);
        c.fila.push(sess([]));
        await c.passo([]);
        assert.strictEqual(c.eventos().length, 20);
    });
});

describe('buraco (> 20 min sem rodada boa) vira linha de base', () => {
    test('30 min de buraco: zero evento, ausentes antigos descartados', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli01'), { avancar: 30 });
        const r = await c.passo(sem(BASE, 'cli01', 'cli02'));
        assert.strictEqual(r.linha_de_base, true);
        assert.strictEqual(c.eventos().length, 0);
        assert.deepStrictEqual(c.atual().ausentes, {});
    });

    test('reinicio: estado volta do Firestore (1 leitura) e respeita o buraco', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli07'));
        // Processo novo, mesmo banco, 5 min depois: confirma normalmente.
        const novo = rede.criarColetor({
            db: c.db, lerSessoes: async () => sess(sem(BASE, 'cli07')), carregarMapa: async () => new Map(),
            agora: () => c.t, esperar: async () => {}, alertaLigado: () => false,
        });
        const r = await novo.rodada();
        assert.strictEqual(r.novas_quedas, 1);
    });
});

describe('oscilacao reabre o mesmo evento (janela de 30 min)', () => {
    test('cai, volta, cai em 15 min -> 1 evento, oscilacoes=1; volta -> duracao_min', async () => {
        const c = cenario();
        await c.passo(BASE);                       // 12:00
        await c.passo(sem(BASE, 'cli04'));         // 12:05 ausente
        await c.passo(sem(BASE, 'cli04'));         // 12:10 queda (caiu 12:00)
        await c.passo(BASE);                       // 12:15 voltou
        let [ev] = c.eventos();
        assert.strictEqual(ev.voltou_em, new Date(T0 + 15 * MIN).toISOString());
        assert.strictEqual(ev.duracao_min, 15);
        await c.passo(sem(BASE, 'cli04'));         // 12:20 ausente
        await c.passo(sem(BASE, 'cli04'));         // 12:25 confirma -> reabre
        const evs = c.eventos();
        assert.strictEqual(evs.length, 1);
        assert.strictEqual(evs[0].oscilacoes, 1);
        assert.strictEqual(evs[0].voltou_em, null);
        await c.passo(BASE);                       // 12:30 volta
        [ev] = c.eventos();
        assert.strictEqual(ev.duracao_min, 30);
        assert.strictEqual(c.db._doc('sessoes_serie', '2026-12-05').quedas, 1, 'conta 1 queda, nao 2');
    });

    test('cai de novo depois de 30 min -> evento novo', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli04'));
        await c.passo(sem(BASE, 'cli04'));
        await c.passo(BASE);                       // voltou 12:15
        for (let i = 0; i < 7; i++) await c.passo(BASE);   // ate 12:50
        await c.passo(sem(BASE, 'cli04'));
        await c.passo(sem(BASE, 'cli04'));
        assert.strictEqual(c.eventos().length, 2);
    });
});

// ─────────────────────────────────────────────────────
// Massa e aviso no WhatsApp
// ─────────────────────────────────────────────────────

// POP JME com 20 logins: cli01..cli12 na PON 0/7/1, o resto espalhado; uma rua por login.
function mapaJme() {
    const m = new Map();
    for (const l of BASE) {
        const n = Number(l.slice(3));
        m.set(l, { contrato_id: `c${n}`, pop: 'JME', pon: n <= 12 ? '0/7/1' : `0/1/${n}`, rua: `Rua ${n}`, bairro: 'Centro' });
    }
    return m;
}

describe('queda em massa', () => {
    test('>= 5 quedas na mesma PON no mesmo instante -> em_massa; isolada nao', async () => {
        const c = cenario({ mapa: mapaJme() });
        const caem = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli15'];
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        await c.passo(sem(BASE, caem));
        const evs = c.eventos();
        assert.strictEqual(evs.length, 6);
        for (const e of evs) assert.strictEqual(e.em_massa, e.login !== 'cli15', e.login);
        assert.strictEqual(evs.find((e) => e.login === 'cli01').pon, '0/7/1');
        assert.strictEqual(evs.find((e) => e.login === 'cli01').contrato_id, 'c1');
    });

    test('> 40% do POP no mesmo instante -> em_massa (mesmo espalhado)', () => {
        const mapa = new Map();
        for (let i = 1; i <= 10; i++) mapa.set(`p${i}`, { pop: 'OURO', pon: `x/${i}`, rua: `R${i}` });
        const presentes = new Set(['p1', 'p2', 'p3', 'p4']);
        const grupos = rede.gruposEmMassa(['p5', 'p6', 'p7', 'p8', 'p9', 'p10'], mapa, presentes, (l) => mapa.get(l)?.pop);
        assert.deepStrictEqual(grupos.map((g) => g.tipo), ['pop']);
        assert.strictEqual(grupos[0].base, 10);
    });

    test('4 quedas na PON nao e massa', () => {
        const mapa = mapaJme();
        const grupos = rede.gruposEmMassa(['cli01', 'cli02', 'cli03', 'cli04'], mapa, new Set(BASE.slice(4)), (l) => mapa.get(l)?.pop);
        assert.deepStrictEqual(grupos, []);
    });
});

describe('aviso de queda em massa no WhatsApp', () => {
    const caem = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06'];

    test('um aviso por grupo, deduplicado, e "voltou" com >= 80% de volta', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        assert.strictEqual(c.envios.length, 0, 'ausente ainda nao avisa');
        await c.passo(sem(BASE, caem));            // confirma 6 na PON 0/7/1
        assert.strictEqual(c.envios.length, 1, 'UMA mensagem');
        assert.match(c.envios[0], /Queda em massa/);
        assert.match(c.envios[0], /PON 0\/7\/1 \(JME\) caiu: 6 clientes/);
        assert.match(c.envios[0], /por volta das 12:00; confirmado às 12:10/);
        assert.deepStrictEqual(Object.keys(c.atual().alertas), ['pon:0/7/1']);

        // Segunda leva na MESMA PON enquanto o aviso esta aberto: nao avisa de novo.
        const leva2 = ['cli07', 'cli08', 'cli09', 'cli10', 'cli11'];
        await c.passo(sem(BASE, caem, leva2));
        await c.passo(sem(BASE, caem, leva2));
        assert.strictEqual(c.envios.length, 1);
        assert.strictEqual(c.atual().alertas['pon:0/7/1'].logins.length, 11);
        assert.ok(c.eventos().every((e) => e.em_massa));

        // 8 de 11 voltam (73%): ainda nao.
        await c.passo(sem(BASE, 'cli09', 'cli10', 'cli11'));
        assert.strictEqual(c.envios.length, 1);
        // 9 de 11 (82%): um "voltou" so.
        await c.passo(sem(BASE, 'cli10', 'cli11'));
        assert.strictEqual(c.envios.length, 2);
        assert.match(c.envios[1], /Rede voltou/);
        assert.match(c.envios[1], /PON 0\/7\/1 \(JME\): 9 de 11 de volta/);
        assert.deepStrictEqual(c.atual().alertas, {});
        await c.passo(BASE);
        assert.strictEqual(c.envios.length, 2);
    });

    test('nunca avisa de rodada falha nem de linha de base', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        await c.passo(null, { avancar: 30 });      // falha, e o SGP fica fora 30 min
        assert.strictEqual(c.envios.length, 0);
        const r = await c.passo(sem(BASE, caem));  // depois do buraco: linha de base
        assert.strictEqual(r.linha_de_base, true);
        assert.strictEqual(c.envios.length, 0);
        assert.strictEqual(c.eventos().length, 0);
    });

    test('flag do aviso desligada: em_massa grava, mensagem nao sai', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: false });
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        await c.passo(sem(BASE, caem));
        assert.strictEqual(c.envios.length, 0);
        assert.ok(c.eventos().every((e) => e.em_massa));
    });

    test('WhatsApp desconectado: pula, loga, nao lanca e nao manda "voltou" depois', async () => {
        let chamadas = 0;
        const cliente = { sendMessage: async () => { chamadas++; } };
        let online = false;
        const enviar = rede.criarEnvioAdmins({ admins: ['5581999990000@c.us'], getClient: () => cliente, online: () => online });
        const c = cenario({ mapa: mapaJme(), alerta: true, enviarAdmins: enviar });
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        const r = await c.passo(sem(BASE, caem));
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.avisos.queda.enviado, false);
        assert.strictEqual(r.avisos.queda.motivo, 'whatsapp_offline');
        assert.strictEqual(chamadas, 0);
        online = true;
        await c.passo(BASE);
        assert.strictEqual(chamadas, 0, 'sem aviso de queda, sem aviso de volta');
    });

    test('criarEnvioAdmins manda pra cada admin com comTimeout e sobrevive a erro', async () => {
        const enviados = [];
        const cliente = { sendMessage: async (n, t) => { if (n.startsWith('2')) throw new Error('falhou'); enviados.push([n, t]); } };
        const enviar = rede.criarEnvioAdmins({ admins: ['1@c.us', '2@c.us', '3@c.us'], getClient: () => cliente, online: () => true });
        const r = await enviar('oi');
        assert.deepStrictEqual(r, { enviado: true, enviados: 2 });
        assert.deepStrictEqual(enviados.map((e) => e[0]), ['1@c.us', '3@c.us']);
        assert.deepStrictEqual(await rede.criarEnvioAdmins({ admins: [] })('x'), { enviado: false, motivo: 'sem_admins' });
    });
});

describe('criarEnvioAdmins expoe o motivo quando nada sai (08/12/2026)', () => {
    test('todas por timeout = motivo timeout; rejeicao rapida = erro; sucesso nao muda', async () => {
        const timeout = { sendMessage: async () => { throw new Error('Timeout (30s): rede-alerta'); } };
        const rapido = { sendMessage: async () => { throw new Error('not-authorized'); } };
        const misto = { sendMessage: async (n) => { throw new Error(n.startsWith('1') ? 'Timeout (30s): x' : 'boom'); } };
        const envio = (cli) => rede.criarEnvioAdmins({ admins: ['1@c.us', '2@c.us'], getClient: () => cli, online: () => true });
        assert.deepStrictEqual(await envio(timeout)('oi'), { enviado: false, enviados: 0, motivo: 'timeout' });
        assert.deepStrictEqual(await envio(rapido)('oi'), { enviado: false, enviados: 0, motivo: 'erro' });
        assert.deepStrictEqual(await envio(misto)('oi'), { enviado: false, enviados: 0, motivo: 'erro' }, 'so timeout puro e "talvez"');
    });
});

describe('orcamento de gravacoes', () => {
    test('rodada sem mudanca grava 2 docs; falha 1; queda N+2; contador bate', async () => {
        const c = cenario();
        await c.passo(BASE);
        let antes = c.db.escritas.total;
        await c.passo(BASE);
        assert.strictEqual(c.db.escritas.total - antes, 2, 'serie + atual');

        antes = c.db.escritas.total;
        await c.passo(null);
        assert.strictEqual(c.db.escritas.total - antes, 1, 'so o contador de falha');

        await c.passo(sem(BASE, 'cli01', 'cli02', 'cli03'));
        antes = c.db.escritas.total;
        await c.passo(sem(BASE, 'cli01', 'cli02', 'cli03'));
        assert.strictEqual(c.db.escritas.total - antes, 5, '3 eventos + serie + atual');

        antes = c.db.escritas.total;
        await c.passo(BASE);
        assert.strictEqual(c.db.escritas.total - antes, 5, '3 voltas + serie + atual');

        assert.strictEqual(c.atual().gravacoes_hoje, c.db.escritas.porColecao.sessoes_agora
            + c.db.escritas.porColecao.sessoes_serie + c.db.escritas.porColecao.sessoes_eventos);
        // 288 rodadas/dia sem queda = 576 gravacoes, dentro do orcamento (~780).
        assert.ok(2 * 288 < 780);
    });

    test('nenhuma consulta sem limit (o Firestore falso recusa)', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli01'));
        await c.passo(sem(BASE, 'cli01'));
        await rede.limparRetencao(c.db, c.t);
        assert.ok(c.db.consultas.every((q) => q.limite));
    });

    test('rodada concorrente pula (trava em memoria)', async () => {
        let soltar;
        const db = criarFirestoreFalso({}, { exigirLimit: true });
        const col = rede.criarColetor({
            db, lerSessoes: () => new Promise((r) => { soltar = () => r(sess(BASE)); }),
            carregarMapa: async () => new Map(), agora: () => T0, esperar: async () => {}, alertaLigado: () => false,
        });
        const p1 = col.rodada();
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(await col.rodada(), { pulada: 'em_execucao' });
        soltar();
        assert.strictEqual((await p1).ok, true);
    });
});

describe('mapa login -> POP/PON/rua (da copia)', () => {
    test('casa login do servico e do contrato, PON pela ONU, endereco do contrato', async () => {
        const db = criarFirestoreFalso({
            sgp_pops: { 1: { id: 1, pop: 'JME' } },
            sgp_contratos: {
                10: { id_contrato: 10, id_cliente: 5, pop_id: 1, status: 'Ativo', endereco: { logradouro: 'Rua X', bairro: 'Centro' } },
                11: { id_contrato: 11, pop_id: 1, contratoCentralLogin: 'Solto' },
            },
            sgp_clientes: { 5: { id: 5, nome: 'Maria Lima', contratos: [{ id_contrato: 10, servicos: [{ login: 'Maria.PPPoE' }] }] } },
            sgp_onus: { o1: { login: 'maria.pppoe', olt_name: 'OLT1', slot: 7, pon: 1 } },
        }, { exigirLimit: true });
        const m = await rede.carregarMapaRede(db);
        assert.deepStrictEqual(m.get('maria.pppoe'), { contrato_id: '10', pop: 'JME', pon: 'OLT1/7/1', rua: 'Rua X', bairro: 'Centro', status: 'Ativo', nome: 'Maria Lima' });
        assert.strictEqual(m.get('solto').pop, 'JME');
        assert.strictEqual(m.get('solto').status, null, 'sem status na copia: null (conta como ativo)');
    });

    test('resposta crua: lista pura ou { sessoes:[...] }', () => {
        assert.strictEqual(rede.interpretarResposta(sess(['a'])).ok, true);
        assert.strictEqual(rede.interpretarResposta({ sessoes: sess(['a']) }).sessoes.length, 1);
        assert.strictEqual(rede.interpretarResposta({ a: [], b: [] }).motivo, 'formato_inesperado');
    });
});

describe('retencao', () => {
    test('apaga so o que passou do prazo, com where + limit', async () => {
        const db = criarFirestoreFalso({
            sessoes_eventos: { velho: { dia: '2026-05-01' }, novo: { dia: '2026-12-01' } },
            sessoes_serie: { '2026-08-01': { dia: '2026-08-01' }, '2026-11-30': { dia: '2026-11-30' } },
            onu_sinal_hist: { '2025-11-01_11': { dia: '2025-11-01' }, '2026-06-01_11': { dia: '2026-06-01' } },
        }, { exigirLimit: true });
        const r = await rede.limparRetencao(db, T0);
        assert.deepStrictEqual(r, { sessoes_eventos: 1, sessoes_serie: 1, onu_sinal_hist: 1 });
        assert.deepStrictEqual(db._docs('sessoes_eventos').map(([id]) => id), ['novo']);
        assert.deepStrictEqual(db._docs('sessoes_serie').map(([id]) => id), ['2026-11-30']);
        assert.deepStrictEqual(db._docs('onu_sinal_hist').map(([id]) => id), ['2026-06-01_11']);
    });
});

describe('flags', () => {
    const salvo = {};
    beforeEach(() => { salvo.a = process.env.REDE_ONLINE_ENABLED; salvo.b = process.env.REDE_ALERTA_ZAP_ENABLED; });
    after(() => { process.env.REDE_ONLINE_ENABLED = salvo.a ?? ''; process.env.REDE_ALERTA_ZAP_ENABLED = salvo.b ?? ''; });

    test('nascem desligadas; aviso exige as duas', () => {
        delete process.env.REDE_ONLINE_ENABLED;
        delete process.env.REDE_ALERTA_ZAP_ENABLED;
        assert.strictEqual(rede.habilitado(), false);
        assert.strictEqual(rede.alertaHabilitado(), false);
        process.env.REDE_ALERTA_ZAP_ENABLED = 'true';
        assert.strictEqual(rede.alertaHabilitado(), false, 'sem a coleta, sem aviso');
        process.env.REDE_ONLINE_ENABLED = 'true';
        assert.strictEqual(rede.alertaHabilitado(), true);
        delete process.env.REDE_ONLINE_ENABLED;
        delete process.env.REDE_ALERTA_ZAP_ENABLED;
    });

    test('timers: com a flag desligada a coleta nao sobe (nenhum coletor, nenhuma chamada ao SGP)', () => {
        delete process.env.REDE_ONLINE_ENABLED;
        const fonte = require('node:fs').readFileSync(require.resolve('../middleware/timers'), 'utf8');
        assert.match(fonte, /if \(redeOnline\.habilitado\(\)\) \{[\s\S]*iniciarColeta/);
        assert.strictEqual(rede.coletorAtual(), null);
    });
});

// ─────────────────────────────────────────────────────
// Revisao adversarial do PR #63
// ─────────────────────────────────────────────────────

describe('aviso: PON instavel nao vira spam (carencia de 60 min + teto diario)', () => {
    const pon = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06'];

    test('PON oscilando por 4 h (e por 8 h) manda no maximo 6 mensagens', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        // Ciclo de 30 min: some, confirma, segue caida, volta e fica 3 rodadas.
        const ciclo = async () => {
            await c.passo(sem(BASE, pon));
            await c.passo(sem(BASE, pon));
            await c.passo(sem(BASE, pon));
            await c.passo(BASE);
            await c.passo(BASE);
            await c.passo(BASE);
        };
        await ciclo();
        assert.strictEqual(c.envios.length, 2, '1a queda avisa e o "voltou" sai');
        assert.ok(c.atual().alertas_voltou['pon:0/7/1'], 'marcador de volta gravado no atual');
        await ciclo();
        assert.strictEqual(c.envios.length, 2, 'caiu de novo 20 min depois do "voltou": calado');
        for (let i = 2; i < 8; i++) await ciclo();         // 4 h
        assert.ok(c.envios.length <= 6, `4 h: ${c.envios.length} mensagens`);
        for (let i = 8; i < 16; i++) await ciclo();        // 8 h
        assert.ok(c.envios.length <= 6, `8 h: ${c.envios.length} mensagens (teto de 6 por grupo/dia)`);
        assert.ok(c.atual().avisos_dia.por_chave['pon:0/7/1'] <= 6);
        assert.strictEqual(c.atual().avisos_dia.total, c.envios.length);
    });

    test('reinicio dentro da carencia respeita o marcador gravado', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, pon));
        await c.passo(sem(BASE, pon));                     // aviso
        await c.passo(BASE);                               // voltou
        assert.strictEqual(c.envios.length, 2);
        const envios = [];
        let t = c.t;
        let resp = sess(sem(BASE, pon));
        const novo = rede.criarColetor({
            db: c.db, lerSessoes: async () => resp, carregarMapa: async () => mapaJme(),
            enviarAdmins: async (x) => { envios.push(x); return { enviado: true }; },
            alertaLigado: () => true, agora: () => t, esperar: async () => {},
        });
        await novo.rodada(); t += 5 * MIN;
        await novo.rodada(); t += 5 * MIN;                // confirma de novo 10 min depois
        assert.strictEqual(envios.length, 0, 'processo novo leu alertas_voltou e ficou calado');
        assert.strictEqual(c.atual().alertas['pon:0/7/1'].adiado, true);
        // Segue caida depois da carencia (60 min do "voltou"): avisa uma vez.
        for (let i = 0; i < 12; i++) { await novo.rodada(); t += 5 * MIN; }
        assert.strictEqual(envios.length, 1);
        assert.match(envios[0], /Queda em massa/);
        resp = sess(BASE);
        await novo.rodada();
        assert.strictEqual(envios.length, 2);
        assert.match(envios[1], /Rede voltou/);
    });

    test('teto de 20 mensagens por dia (persistido) e zera na virada do dia BRT', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        c.col._estado.avisosDia = { dia: '2026-12-05', total: 20, por_chave: {} };
        await c.passo(sem(BASE, pon));
        const r = await c.passo(sem(BASE, pon));
        assert.strictEqual(c.envios.length, 0, 'acima do teto: so loga');
        assert.strictEqual(r.avisos.queda.motivo, 'teto_diario');
        assert.strictEqual(c.atual().alertas['pon:0/7/1'].avisado, false);
        await c.passo(BASE);
        assert.strictEqual(c.envios.length, 0, 'sem aviso de queda, sem "voltou"');

        const d = cenario({ mapa: mapaJme(), alerta: true });
        await d.passo(BASE);
        d.col._estado.avisosDia = { dia: '2026-12-04', total: 20, por_chave: { 'pon:0/7/1': 6 } };
        await d.passo(sem(BASE, pon));
        await d.passo(sem(BASE, pon));
        assert.strictEqual(d.envios.length, 1, 'contador de ontem nao vale hoje');
        assert.deepStrictEqual(d.atual().avisos_dia, { dia: '2026-12-05', total: 1, por_chave: { 'pon:0/7/1': 1 } });
    });
});

describe('aviso enviado nao expira enquanto o grupo segue caido', () => {
    const pon = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06'];

    test('aviso enviado ha 25 h com o grupo caido fica, sem reaviso, e manda "voltou"; nao enviado expira', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, pon));
        await c.passo(sem(BASE, pon));
        assert.strictEqual(c.envios.length, 1);
        c.col._estado.alertas['pon:0/7/1'].em = new Date(c.t - 25 * 60 * MIN).toISOString();
        await c.passo(sem(BASE, pon));
        assert.ok(c.atual().alertas['pon:0/7/1'], 'aviso enviado continua aberto');
        assert.strictEqual(c.envios.length, 1);
        await c.passo(BASE);
        assert.strictEqual(c.envios.length, 2);
        assert.match(c.envios[1], /Rede voltou/);

        const d = cenario({ mapa: mapaJme(), alerta: true, enviarAdmins: async () => ({ enviado: false, motivo: 'whatsapp_offline' }) });
        await d.passo(BASE);
        await d.passo(sem(BASE, pon));
        await d.passo(sem(BASE, pon));
        d.col._estado.alertas['pon:0/7/1'].em = new Date(d.t - 25 * 60 * MIN).toISOString();
        await d.passo(sem(BASE, pon));
        assert.deepStrictEqual(d.atual().alertas, {}, 'avisado:false expira em 24 h');
    });
});

describe('mesma ocorrencia confirmada em duas rodadas nao manda 2 avisos', () => {
    test('grupo novo com >= 50% dos logins num aviso aberto junta nele, calado', async () => {
        // cli01..06 na PON 0/7/1; o resto em PONs soltas. 1a leva: 10 de 20 (50%
        // do POP, 4 deles da PON) -> aviso do POP. 2a leva: os 4 voltam e caem de
        // novo com o cli05 -> grupo da PON (5) com 4/5 no aviso aberto: junta, calado.
        const mapa = mapaJme();
        for (const l of ['cli07', 'cli08', 'cli09', 'cli10', 'cli11', 'cli12']) mapa.get(l).pon = `0/2/${l}`;
        const c = cenario({ mapa, alerta: true });
        const outros = ['cli13', 'cli14', 'cli15', 'cli16', 'cli17', 'cli18'];
        const daPon = ['cli01', 'cli02', 'cli03', 'cli04'];
        await c.passo(BASE);
        await c.passo(sem(BASE, daPon, outros));
        await c.passo(sem(BASE, daPon, outros));
        assert.strictEqual(c.envios.length, 1);
        assert.deepStrictEqual(Object.keys(c.atual().alertas), ['pop:jme']);
        await c.passo(sem(BASE, outros));
        await c.passo(sem(BASE, outros, daPon, 'cli05'));
        await c.passo(sem(BASE, outros, daPon, 'cli05'));
        assert.strictEqual(c.envios.length, 1, 'PON com 4/5 ja no aviso do POP: sem 2a mensagem');
        assert.deepStrictEqual(Object.keys(c.atual().alertas), ['pop:jme']);
        assert.deepStrictEqual([...c.atual().alertas['pop:jme'].logins].sort(), [...daPon, ...outros, 'cli05'].sort());
    });
});

describe('lista parcial do SGP e rodada falha', () => {
    test('paginacao.total maior que a lista -> lista_parcial; igual -> ok', () => {
        assert.strictEqual(rede.interpretarResposta({ paginacao: { total: 700 }, sessoes: sess(['a', 'b']) }).motivo, 'lista_parcial');
        assert.strictEqual(rede.interpretarResposta({ paginacao: { total: 2 }, sessoes: sess(['a', 'b']) }).ok, true);
        assert.strictEqual(rede.interpretarResposta({ paginacao: {}, sessoes: sess(['a']) }).ok, true);
    });

    test('rodada com lista parcial nao mexe em nada', async () => {
        const c = cenario();
        await c.passo(BASE);
        const antes = structuredClone(c.atual());
        const r = await c.passo({ paginacao: { total: 20 }, sessoes: sess(BASE.slice(0, 10)) });
        assert.strictEqual(r.motivo, 'lista_parcial');
        assert.deepStrictEqual(c.atual().logins, antes.logins);
        assert.deepStrictEqual(c.atual().ausentes, {});
        assert.strictEqual(c.atual().falhas_seguidas, 1);
    });
});

describe('estado nao lido no boot', () => {
    test('falha ao ler o atual: rodada falha, doc intocado; proxima le e preserva campo alheio', async () => {
        const c = cenario({ mapa: mapaJme(), alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli01'));
        await c.passo(sem(BASE, 'cli01'));                    // evento aberto de cli01
        c.db._doc('sessoes_agora', 'atual').campo_alheio = { de: 'outro processo' };
        const antes = structuredClone(c.atual());

        let falhar = true;
        const db = { ...c.db, collection: (n) => {
            const col = c.db.collection(n);
            if (n !== 'sessoes_agora') return col;
            return { ...col, doc: (id) => {
                const ref = col.doc(id);
                return { ...ref, get: async () => { if (falhar) { falhar = false; throw new Error('UNAVAILABLE'); } return ref.get(); } };
            } };
        } };
        const novo = rede.criarColetor({
            db, lerSessoes: async () => sess(BASE), carregarMapa: async () => mapaJme(),
            alertaLigado: () => false, agora: () => c.t, esperar: async () => {},
        });
        const r1 = await novo.rodada();
        assert.strictEqual(r1.ok, false);
        assert.strictEqual(r1.motivo, 'estado_nao_lido');
        assert.deepStrictEqual(c.atual(), antes, 'nada regravado de estado vazio');

        const r2 = await novo.rodada();
        assert.strictEqual(r2.linha_de_base, undefined, 'leu o estado: rodada normal, nao linha de base');
        assert.strictEqual(r2.voltaram, 1, 'fechou o evento aberto que veio do banco');
        assert.deepStrictEqual(c.atual().campo_alheio, { de: 'outro processo' }, 'campo que o coletor nao conhece fica');
    });
});

describe('evento aberto ha mais de 7 dias sai do estado', () => {
    test('some de eventos (caidos_agora/quedas_abertas) e o doc ganha fechado_por:expirou', async () => {
        const c = cenario();
        await c.passo(BASE);
        await c.passo(sem(BASE, 'cli09'));
        await c.passo(sem(BASE, 'cli09'));
        assert.ok(c.atual().eventos.cli09);
        c.col._estado.eventos.get('cli09').caiu_em = new Date(c.t - 8 * 24 * 60 * MIN).toISOString();
        await c.passo(sem(BASE, 'cli09'));
        assert.strictEqual(c.atual().eventos.cli09, undefined);
        const [ev] = c.eventos();
        assert.strictEqual(ev.fechado_por, 'expirou');
        assert.strictEqual(ev.voltou_em, null);
        // Volta depois: nao reabre nem fecha evento velho.
        await c.passo(BASE);
        assert.strictEqual(c.eventos()[0].voltou_em, null);
    });
});

describe('contrato inativo (bloqueio em lote do SGP) nao e queda em massa', () => {
    test('6 suspensos na mesma PON: eventos individuais com contrato_inativo, sem em_massa nem aviso', async () => {
        const mapa = mapaJme();
        const susp = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06'];
        for (const l of susp) mapa.get(l).status = 'Suspenso';
        mapa.get('cli07').status = 'Ativo';
        mapa.get('cli08').status = 1;
        const c = cenario({ mapa, alerta: true });
        await c.passo(BASE);
        await c.passo(sem(BASE, susp));
        await c.passo(sem(BASE, susp));
        const evs = c.eventos();
        assert.strictEqual(evs.length, 6);
        assert.ok(evs.every((e) => e.contrato_inativo === true && e.em_massa === false));
        assert.strictEqual(c.envios.length, 0);
        assert.deepStrictEqual(c.atual().alertas, {});
    });

    test('ativos da mesma PON ainda formam massa sem contar os inativos', async () => {
        const mapa = mapaJme();
        for (const l of ['cli01', 'cli02', 'cli03']) mapa.get(l).status = 'Bloqueado';
        const c = cenario({ mapa, alerta: true });
        const caem = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06', 'cli07', 'cli08'];
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        await c.passo(sem(BASE, caem));
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /PON 0\/7\/1 \(JME\) caiu: 5 clientes/);
        assert.strictEqual(c.eventos().find((e) => e.login === 'cli01').em_massa, false);
        assert.strictEqual(c.eventos().find((e) => e.login === 'cli04').em_massa, true);
    });

    test('queda brusca com contratos inativos: os inativos nao ganham em_massa', async () => {
        const mapa = mapaJme();
        for (const l of BASE.slice(8)) mapa.get(l).status = 'Suspenso';
        const c = cenario({ mapa });
        await c.passo(BASE);
        const ficam = BASE.slice(0, 8);
        c.fila.push(sess(ficam));
        await c.passo(ficam);
        await c.passo(ficam);
        const evs = c.eventos();
        assert.strictEqual(evs.length, 12);
        assert.ok(evs.every((e) => e.em_massa === false && e.contrato_inativo === true));
    });
});

describe('aviso com clientes, tecnicos e tempo fora (07/12/2026)', () => {
    const nomeDe = (l) => ({ cli01: 'Maria Silva', cli02: 'Joao Souza' }[l] || null);

    test('queda lista "Nome (login)" e corta em 15 com "e mais"', () => {
        const logins = nomes('cli', 20);
        const t = rede.textoAvisoQueda([{ tipo: 'pon', nome: '0/7/1', pop: 'JME', logins }], T0, T0 + 10 * MIN, nomeDe);
        assert.match(t, /Clientes\/PPPoE fora:/);
        assert.match(t, /- Maria Silva \(cli01\)/);
        assert.match(t, /- cli03\n/);                 // sem nome: so o login
        assert.match(t, /- e mais 5 — ver o painel/);
        assert.ok(!/cli16/.test(t));
    });

    test('volta curta diz "queda rapida" e o tempo fora; longa nao', () => {
        const g = { tipo: 'pon', nome: '0/7/1', pop: 'JME', logins: nomes('cli', 6), voltaram: 6, caiu_em: new Date(T0).toISOString() };
        const curta = rede.textoAvisoVolta([g], T0 + 12 * MIN, nomeDe);
        assert.match(curta, /foi só uma queda rápida/);
        assert.match(curta, /fora por 12 min/);
        const longa = rede.textoAvisoVolta([g], T0 + 95 * MIN, nomeDe);
        assert.ok(!/queda rápida/.test(longa));
        assert.match(longa, /fora por 1h35/);
    });

    test('volta lista quem ainda esta fora', () => {
        const g = { tipo: 'rua', nome: 'Rua 1', pop: 'JME', logins: nomes('cli', 5), voltaram: 4, faltam: ['cli02'], caiu_em: new Date(T0).toISOString() };
        const t = rede.textoAvisoVolta([g], T0 + 30 * MIN, nomeDe);
        assert.match(t, /Ainda fora:\*\n- Joao Souza \(cli02\)/);
        const curtaComFalta = rede.textoAvisoVolta([g], T0 + 5 * MIN, nomeDe);
        assert.ok(!/queda rápida/.test(curtaComFalta), 'com gente fora nao e "rapida"');
    });

    test('nome sem formatacao do zap e com teto de 60', () => {
        const t = rede.textoAvisoQueda([{ tipo: 'rua', nome: 'Rua 1', pop: 'JME', logins: ['cli01'] }], T0, T0, () => `*Ana_~${'x'.repeat(80)}`);
        assert.match(t, /- Anax{57} \(cli01\)/);
    });

    test('destinos com REDE_ALERTA_TECNICOS_ZAP=true: admins + tecnicos do env, com 55, sem repetir', () => {
        const d = rede.destinosAlerta(['5587999990000@c.us'], '87 99999-0000, 5587988887777, x, 123, 55 99999-1111, 12345678901234', true);
        // DDD 55 (RS) com 11 digitos ganha o 55 do pais; 14 digitos e lixo.
        assert.deepStrictEqual(d, ['5587999990000@c.us', '5587988887777@c.us', '5555999991111@c.us']);
        assert.deepStrictEqual(rede.destinosAlerta(['a@c.us'], '', true), ['a@c.us']);
    });

    test('destinos por padrao (08/12/2026): SO os admins, mesmo com REDE_ALERTA_TECNICOS preenchido', () => {
        const salvo = process.env.REDE_ALERTA_TECNICOS_ZAP;
        delete process.env.REDE_ALERTA_TECNICOS_ZAP;
        try {
            assert.deepStrictEqual(rede.destinosAlerta(['5587999990000@c.us'], '87 99999-0000, 5587988887777'), ['5587999990000@c.us']);
            process.env.REDE_ALERTA_TECNICOS_ZAP = 'false';
            assert.deepStrictEqual(rede.destinosAlerta(['a@c.us'], '87 99999-0000'), ['a@c.us']);
            process.env.REDE_ALERTA_TECNICOS_ZAP = 'true';
            assert.deepStrictEqual(rede.destinosAlerta(['a@c.us'], '87 99999-0000'), ['a@c.us', '5587999990000@c.us']);
        } finally {
            if (salvo === undefined) delete process.env.REDE_ALERTA_TECNICOS_ZAP; else process.env.REDE_ALERTA_TECNICOS_ZAP = salvo;
        }
    });

    test('no coletor, o aviso real leva os nomes do mapa', async () => {
        const mapa = mapaJme();
        mapa.get('cli01').nome = 'Maria Silva';
        const c = cenario({ mapa, alerta: true });
        const caem = ['cli01', 'cli02', 'cli03', 'cli04', 'cli05', 'cli06'];
        await c.passo(BASE);
        await c.passo(sem(BASE, caem));
        await c.passo(sem(BASE, caem));
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /- Maria Silva \(cli01\)/);
        assert.ok(c.eventos().every((e) => !('nome' in e)), 'nome nao vai pro banco');
        await c.passo(BASE);
        assert.match(c.envios[1], /fora por \d+ min/);
    });
});

// ─────────────────────────────────────────────────────
// Aviso por PON/POP com a rua provavel (08/12/2026)
// ─────────────────────────────────────────────────────

describe('rua nao e grupo; PON leva a rua provavel', () => {
    // PON 7/2 com 31 clientes: 25 na Rua Lage de Una escrita de varios jeitos,
    // 6 espalhados. Mais 10 de outra PON, todos na mesma rua (Rua Dois).
    function mapaOuro() {
        const m = new Map();
        const grafias = ['Rua Lage de Una', 'R. Lage de Una', 'RUA LAGE DE UNA', 'Rua Lage de Uná', 'rua  lage de una, 120'];
        for (let i = 1; i <= 31; i++) {
            // 15 com a grafia "certa", 10 com as outras: o nome mostrado e o mais escrito.
            const rua = i <= 15 ? 'Rua Lage de Una' : i <= 25 ? grafias[1 + (i % 4)] : `Rua Avulsa ${i}`;
            m.set(`o${i}`, { pop: 'OURO-PE', pon: '7/2', rua, bairro: i <= 25 ? 'Alto José do Pinho' : 'Centro' });
        }
        for (let i = 1; i <= 10; i++) m.set(`d${i}`, { pop: 'OURO-PE', pon: '9/1', rua: 'Rua Dois', bairro: 'Centro' });
        return m;
    }

    test('normalizarRua junta grafias (prefixo, caixa, acento, numero)', () => {
        const n = ['Rua Lage de Una', 'R. Lage de Una', 'RUA LAGE DE UNA', 'Rua Lage de Uná', 'rua  lage de una, 120'].map(rede.normalizarRua);
        assert.strictEqual(new Set(n).size, 1, n.join(' | '));
        assert.strictEqual(rede.normalizarRua('Av. Norte'), rede.normalizarRua('Avenida Norte'));
        assert.notStrictEqual(rede.normalizarRua('Rua Estrela'), rede.normalizarRua('Estrada Estrela'));
    });

    test('rua_provavel conta TODOS os clientes da PON (nao so os caidos), com a fracao', () => {
        const mapa = mapaOuro();
        const r = rede.ruaDaPon(mapa, '7/2');
        assert.strictEqual(r.rua_provavel, 'Rua Lage de Una (Alto José do Pinho)');
        assert.deepStrictEqual(r.rua_fracao, { qtd: 25, total: 31 });
        // Nenhuma rua repetida: nulos.
        const solto = new Map([['a', { pon: '1/1', rua: 'Rua A' }], ['b', { pon: '1/1', rua: 'Rua B' }]]);
        assert.deepStrictEqual(rede.ruaDaPon(solto, '1/1'), { rua_provavel: null, rua_fracao: null });
        assert.deepStrictEqual(rede.ruaDaPon(mapa, null), { rua_provavel: null, rua_fracao: null });
    });

    test('5+ caidos na mesma rua mas em PONs diferentes NAO viram grupo; PON vira, com rua_provavel', () => {
        const mapa = mapaOuro();
        for (const l of ['d1', 'd2', 'd3', 'd4', 'd5']) mapa.get(l).pon = `x/${l}`;   // mesma rua, PONs soltas
        const presentes = new Set([...mapa.keys()].filter((l) => !['d1', 'd2', 'd3', 'd4', 'd5', 'o26', 'o27', 'o28', 'o29', 'o30'].includes(l)));
        const popDe = (l) => mapa.get(l)?.pop;
        const soRua = rede.gruposEmMassa(['d1', 'd2', 'd3', 'd4', 'd5'], mapa, presentes, popDe);
        assert.deepStrictEqual(soRua, [], 'rua sozinha nao e mais grupo');
        const grupos = rede.gruposEmMassa(['o26', 'o27', 'o28', 'o29', 'o30'], mapa, presentes, popDe);
        assert.deepStrictEqual(grupos.map((g) => g.tipo), ['pon']);
        assert.strictEqual(grupos[0].rua_provavel, 'Rua Lage de Una (Alto José do Pinho)', 'os caidos moram em outra rua; vale a PON inteira');
        assert.deepStrictEqual(grupos[0].rua_fracao, { qtd: 25, total: 31 });
    });

    test('texto do zap: "PON 7/2 (OURO-PE) caiu: 25 clientes — maioria cadastrada na ..."', () => {
        const mapa = mapaOuro();
        const logins = Array.from({ length: 25 }, (_, i) => `o${i + 1}`);
        const g = { tipo: 'pon', nome: '7/2', pop: 'OURO-PE', logins, ...rede.ruaDaPon(mapa, '7/2') };
        const t = rede.textoAvisoQueda([g], T0, T0 + 10 * MIN);
        assert.match(t, /• PON 7\/2 \(OURO-PE\) caiu: 25 clientes — maioria cadastrada na Rua Lage de Una \(Alto José do Pinho\)/);
        // Rua que so se repete (nao e maioria): "mais comum", com a fracao.
        const fraco = rede.textoAvisoQueda([{ ...g, rua_fracao: { qtd: 8, total: 31 } }], T0, T0);
        assert.match(fraco, /— mais comum: Rua Lage de Una \(Alto José do Pinho\) \(8 de 31\)/);
        // Sem rua provavel: so a PON.
        const sem = rede.textoAvisoQueda([{ ...g, rua_provavel: null, rua_fracao: null }], T0, T0);
        assert.match(sem, /• PON 7\/2 \(OURO-PE\) caiu: 25 clientes\n/);
    });

    test('no coletor: evento grava rua_provavel/rua_fracao da PON e o aviso real cita a rua', async () => {
        const mapa = mapaOuro();
        const todos = [...mapa.keys()];
        const c = cenario({ mapa, alerta: true });
        const caem = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6'];
        await c.passo(todos);
        await c.passo(sem(todos, caem));
        await c.passo(sem(todos, caem));
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /PON 7\/2 \(OURO-PE\) caiu: 6 clientes — maioria cadastrada na Rua Lage de Una/);
        const ev = c.eventos().find((e) => e.login === 'o1');
        assert.strictEqual(ev.rua_provavel, 'Rua Lage de Una (Alto José do Pinho)');
        assert.deepStrictEqual(ev.rua_fracao, { qtd: 25, total: 31 });
        assert.strictEqual(c.atual().alertas['pon:7/2'].rua_provavel, 'Rua Lage de Una (Alto José do Pinho)');
    });
});
