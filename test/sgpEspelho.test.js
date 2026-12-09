// test/sgpEspelho.test.js
//
// O espelho diario do SGP, com SGP e Firestore falsos. Os riscos que so teste prova:
//  - segredo escapar pra disco ou Firestore (RN01);
//  - regravar tudo todo dia, gastando a cota do Firestore (RF01);
//  - rodada duas vezes no mesmo dia;
//  - marcar como "cobrado" quem o painel nao cobra (RN02).
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const espelho = require('../services/sgpEspelho');

// O servico loga com emoji via console.log/error. No Node 20 o runner serializa a saida dos
// testes entre processos e o log com emoji intercalado as vezes corrompe o stream
// ("Unable to deserialize cloned data"). Mesmo remedio do cobrancaEfi.test.js: silenciar.
let origLog, origError;
before(() => { origLog = console.log; origError = console.error; console.log = () => {}; console.error = () => {}; });
after(() => { console.log = origLog; console.error = origError; });

// ─────────────────────────────────────────────────────
// Firestore falso, em memoria
// ─────────────────────────────────────────────────────

function criarDb() {
    const colecoes = new Map();                   // nome -> Map(id -> dados)
    const consultasSemLimite = [];
    const gravacoes = [];
    const lotes = [];
    const col = (n) => { if (!colecoes.has(n)) colecoes.set(n, new Map()); return colecoes.get(n); };

    const db = {
        colecoes, gravacoes, lotes, consultasSemLimite,
        collection(nome) {
            return {
                doc(id) {
                    return {
                        nome, id,
                        async get() {
                            const d = col(nome).get(id);
                            return { exists: d !== undefined, id, data: () => d };
                        },
                        async set(dados, op) {
                            col(nome).set(id, op?.merge ? { ...(col(nome).get(id) || {}), ...dados } : dados);
                            gravacoes.push(`${nome}/${id}`);
                        },
                    };
                },
                orderBy() {
                    const q = { limite: null, depois: null };
                    const api = {
                        select() { return api; },
                        limit(n) { q.limite = n; return api; },
                        startAfter(c) { q.depois = c; return api; },
                        async get() {
                            if (q.limite === null) consultasSemLimite.push(nome);
                            let ids = [...col(nome).keys()].sort();
                            if (q.depois) ids = ids.filter(i => i > q.depois);
                            if (q.limite) ids = ids.slice(0, q.limite);
                            const docs = ids.map(id => ({ id, data: () => col(nome).get(id) }));
                            return { empty: docs.length === 0, size: docs.length, docs };
                        },
                    };
                    return api;
                },
            };
        },
        batch() {
            const ops = [];
            return {
                set(ref, dados) { ops.push({ ref, dados }); },
                async commit() {
                    lotes.push(ops.length);
                    for (const { ref, dados } of ops) {
                        col(ref.nome).set(ref.id, dados);
                        gravacoes.push(`${ref.nome}/${ref.id}`);
                    }
                },
            };
        },
        async runTransaction(fn) {
            return fn({
                get: (ref) => ref.get(),
                set: (ref, dados, op) => ref.set(dados, op),
            });
        },
    };
    return db;
}

const dirTemp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'espelho-'));

// ─────────────────────────────────────────────────────
// Saneamento (RN01)
// ─────────────────────────────────────────────────────

test('RN01: sanear remove senhas, tokens e login de ONU', () => {
    const entrada = {
        id: 1, nome: 'Ana', login: 'ana01',
        password: 'a', wifi_password: 'b', wifi_password5: 'c', onu_password: 'd', onu_login: 'e',
        senha: 'f', senha_central: 'g', SenhaPPPoE: 'h', token: 'i', api_token_x: 'j', client_secret: 'k',
        servicos: [{ login: 'ana01', password: 'z', plano: { nome: 'Ultra', secret: 'y' } }],
        link: 'https://x.com/boleto?id=1&token=ABC123&ok=1',
    };
    const saida = espelho.sanear(entrada);
    const texto = JSON.stringify(saida);

    for (const segredo of ['"a"', '"b"', '"c"', '"d"', '"e"', '"f"', '"g"', '"h"', '"i"', '"j"', '"k"', '"z"', '"y"', 'ABC123']) {
        assert.ok(!texto.includes(segredo), `vazou ${segredo}`);
    }
    assert.strictEqual(saida.nome, 'Ana');
    assert.strictEqual(saida.login, 'ana01');             // login e identificador, nao segredo
    assert.strictEqual(saida.servicos[0].login, 'ana01');
    assert.strictEqual(saida.servicos[0].plano.nome, 'Ultra');
    assert.match(saida.link, /ok=1/);
});

test('sanear: nao muta a entrada e tira undefined', () => {
    const entrada = { a: 1, b: undefined, password: 'x' };
    const saida = espelho.sanear(entrada);
    assert.strictEqual(entrada.password, 'x');
    assert.ok(!('b' in saida));
    assert.ok(!('password' in saida));
});

// ─────────────────────────────────────────────────────
// Hash e diff (RF01)
// ─────────────────────────────────────────────────────

test('hashEstavel: nao depende da ordem das chaves, muda com o conteudo', () => {
    const a = espelho.hashEstavel({ x: 1, y: { b: 2, a: [1, 2] } });
    const b = espelho.hashEstavel({ y: { a: [1, 2], b: 2 }, x: 1 });
    assert.strictEqual(a, b);
    assert.notStrictEqual(a, espelho.hashEstavel({ x: 1, y: { b: 3, a: [1, 2] } }));
    assert.notStrictEqual(a, espelho.hashEstavel({ x: 1, y: { b: 2, a: [2, 1] } }));
});

test('RF01: grava so o que mudou', async () => {
    const db = criarDb();
    const itens = [1, 2, 3].map(n => ({ id: String(n), dados: { n } }));

    const r1 = await espelho.gravarIncremental(db, 'sgp_x', itens, 't1');
    assert.deepStrictEqual([r1.lidas, r1.gravadas, r1.inalteradas], [3, 3, 0]);

    const r2 = await espelho.gravarIncremental(db, 'sgp_x', itens, 't2');
    assert.deepStrictEqual([r2.lidas, r2.gravadas, r2.inalteradas], [3, 0, 3]);

    const mexido = [itens[0], { id: '2', dados: { n: 99 } }, itens[2], { id: '4', dados: { n: 4 } }];
    const r3 = await espelho.gravarIncremental(db, 'sgp_x', mexido, 't3');
    assert.deepStrictEqual([r3.lidas, r3.gravadas, r3.inalteradas], [4, 2, 2]);
    assert.strictEqual(db.colecoes.get('sgp_x').get('2').n, 99);
    assert.ok(db.colecoes.get('sgp_x').get('2')._hash);
});

test('gravarIncremental: lotes de no maximo 400 e leitura sempre com limit', async () => {
    const db = criarDb();
    const itens = Array.from({ length: 1000 }, (_, i) => ({ id: String(i).padStart(5, '0'), dados: { i } }));
    await espelho.gravarIncremental(db, 'sgp_y', itens, 't');
    assert.deepStrictEqual(db.lotes, [400, 400, 200]);

    await espelho.gravarIncremental(db, 'sgp_y', itens, 't');     // le 1000 hashes em paginas
    assert.deepStrictEqual(db.consultasSemLimite, []);
    assert.strictEqual(db.gravacoes.length, 1000);                // a segunda nao gravou nada
});

// ─────────────────────────────────────────────────────
// Retencao
// ─────────────────────────────────────────────────────

test('retencao: apaga backup com 30 dias ou mais e nao toca em outros arquivos', async () => {
    const dir = dirTemp();
    const nomes = ['2026-12-05.json.gz', '2026-11-06.json.gz', '2026-11-05.json.gz', '2026-10-01.json.gz', 'leia-me.txt', '2026-11-01.json'];
    for (const n of nomes) fs.writeFileSync(path.join(dir, n), 'x');

    const apagados = await espelho.aplicarRetencao(dir, '2026-12-05');

    assert.deepStrictEqual(apagados.sort(), ['2026-10-01.json.gz', '2026-11-05.json.gz']);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['2026-11-01.json', '2026-11-06.json.gz', '2026-12-05.json.gz', 'leia-me.txt']);
    assert.deepStrictEqual(await espelho.aplicarRetencao(path.join(dir, 'nao-existe'), '2026-12-05'), []);
});

// ─────────────────────────────────────────────────────
// Reserva do dia e interruptor
// ─────────────────────────────────────────────────────

test('reserva do dia: so a primeira chamada do dia reserva', async () => {
    const db = criarDb();
    const manha = Date.parse('2026-12-06T06:30:00Z');        // 03:30 BRT de 06/12
    assert.strictEqual(await espelho.reservarRodadaDoDia(db, manha), true);
    assert.strictEqual(await espelho.reservarRodadaDoDia(db, manha + 60000), false);
    assert.strictEqual(await espelho.reservarRodadaDoDia(db, manha + 3600000), false);
    assert.strictEqual(await espelho.reservarRodadaDoDia(db, manha + 24 * 3600000), true);   // outro dia
    assert.strictEqual(db.colecoes.get('config').get('sgp_espelho_rodada').dia, '2026-12-07');
});

test('reserva do dia: falha ao reservar significa NAO rodar', async () => {
    const db = criarDb();
    db.runTransaction = async () => { throw new Error('firestore fora'); };
    assert.strictEqual(await espelho.reservarRodadaDoDia(db), false);
});

test('interruptor: nasce ligado, desliga por config/sgp_espelho, erro de leitura nao liga', async () => {
    const db = criarDb();
    assert.strictEqual(await espelho.espelhoLigado(db), true);
    await espelho.definirLigado(db, false);
    assert.strictEqual(await espelho.espelhoLigado(db), false);
    await espelho.definirLigado(db, true);
    assert.strictEqual(await espelho.espelhoLigado(db), true);
    assert.strictEqual(await espelho.espelhoLigado({ collection() { throw new Error('x'); } }), false);
});

test('timer: a proxima rodada cai sempre as 03:30 BRT', () => {
    const ms = espelho.msAteProximaRodada(Date.parse('2026-12-06T06:00:00Z'));   // 03:00 BRT
    assert.strictEqual(ms, 30 * 60 * 1000);
    const dia = espelho.msAteProximaRodada(Date.parse('2026-12-06T06:30:00Z'));  // 03:30 em ponto: amanha
    assert.strictEqual(dia, 24 * 60 * 60 * 1000);
});

// ─────────────────────────────────────────────────────
// cobrado_pelo_painel (RN02)
// ─────────────────────────────────────────────────────

const clientesSgp = [
    { id: 10, nome: 'Maria Silva', cpfcnpj: '11111111111', contratos: [{ id: 100, contratoCentralLogin: 'marias', servicos: [{ login: 'marias' }] }] },
    { id: 20, nome: 'Joao Souza', cpfcnpj: '22222222222', contratos: [{ id: 200, contratoCentralLogin: 'joaos', servicos: [{ login: 'joaos' }] }] },
    { id: 30, nome: 'Pedro POP JME', cpfcnpj: '33333333333', contratos: [{ id: 300, contratoCentralLogin: 'pedrop' }] },
];

test('RN02: cobrado_pelo_painel vem da lista do painel, nao do POP', () => {
    const painel = [
        { id: 'a', nome: 'Maria Silva', cpf: '11111111111', senha: 'marias', status: 'pendente' },
        { id: 'b', nome: 'Joao Souza', cpf: '22222222222', senha: 'joaos', status: 'cancelado' },   // fora do ciclo
    ];
    const { clientes, contratos } = espelho.calcularCobrados(clientesSgp, painel);
    assert.deepStrictEqual([...clientes], ['10']);
    assert.deepStrictEqual([...contratos], ['100']);
    assert.ok(!clientes.has('30'));       // Pedro e do POP, mas nao esta na lista
});

test('RN02: CPF sem o nome batendo nao marca ninguem', () => {
    const painel = [{ id: 'c', nome: 'Diana Outra', cpf: '11111111111', senha: 'inexistente', status: 'pendente' }];
    const { clientes } = espelho.calcularCobrados(clientesSgp, painel);
    assert.strictEqual(clientes.size, 0);
});

// ─────────────────────────────────────────────────────
// Rodada completa
// ─────────────────────────────────────────────────────

function coletoresFalsos(extra = {}) {
    return {
        clientes: async () => JSON.parse(JSON.stringify(clientesSgp)).map(c => ({ ...c, password: 'segredo-pppoe', contratos: c.contratos.map(k => ({ ...k, wifi_password: 'segredo-wifi' })) })),
        contratos: async () => [{ id_contrato: 100, id_cliente: 10, pop_id: 1, status: 'ativo' }, { id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'ativo' }, { id_contrato: 300, id_cliente: 30, pop_id: 2, status: 'ativo' }],
        titulos: async () => [{ id: 1, valor: 50, clienteContrato: 100, linhaDigitavel: '0000', codigoPix: 'PIXCODE' }],
        planos: async () => [{ id: 1, nome: 'Ultra' }],
        pops: async () => [{ id: 1, pop: 'JME' }, { id: 2, pop: 'OURO' }],
        nas: async () => [{ id: 1, nome: 'ASR' }],
        olts: async () => [{ id: 2, nome: 'MA5680T' }],
        onus: async () => [{ id: 7, phy_addr: 'AA', onu_login: 'admin', onu_password: 'root', info_rx: -20 }],
        sessoes: async () => [
            { username: 'marias', nas: 'ASR', plano: 'Ultra' }, { username: 'MariaS', nas: 'ASR', plano: 'Basico' },
            { username: 'joaos', nas: 'ASR', plano: 'Ultra' }, { username: 'joaos', nas: 'ASR', plano: 'Ultra', acctstoptime: '2026-12-05 10:00' },
            { username: 'ninguem', nas: 'ASR', plano: 'Ultra' },
        ],
        ...extra,
    };
}
const painelFalso = async () => [{ id: 'a', nome: 'Maria Silva', cpf: '11111111111', senha: 'marias', status: 'pendente' }];

test('rodada: backup saneado, Firestore incremental, relatorio e sessoes agregadas', async () => {
    const db = criarDb();
    const dataPath = dirTemp();
    const agora = Date.parse('2026-12-06T06:30:00Z');

    const r1 = await espelho.rodarEspelho(db, { dataPath, agora, coletores: coletoresFalsos(), carregarPainel: painelFalso });

    assert.deepStrictEqual(r1.erros, []);
    assert.strictEqual(r1.fontes.clientes.gravadas, 3);
    assert.strictEqual(r1.fontes.onus.gravadas, 1);
    assert.strictEqual(r1.dia, '2026-12-06');

    // Backup em disco: gzip, saneado, com a fonte bruta (inclui NAS/OLT, que o Firestore nao recebe).
    const arquivo = path.join(dataPath, 'sgp-espelho', '2026-12-06.json.gz');
    const texto = zlib.gunzipSync(fs.readFileSync(arquivo)).toString();
    for (const segredo of ['segredo-pppoe', 'segredo-wifi', 'root', '"admin"']) assert.ok(!texto.includes(segredo), `backup vazou ${segredo}`);
    const backup = JSON.parse(texto);
    assert.strictEqual(backup.fontes.nas.length, 1);
    assert.strictEqual(backup.fontes.titulos[0].codigoPix, 'PIXCODE');

    // Firestore: sem segredo, sem pix/boleto no titulo, com a marca de cobranca.
    const tudo = JSON.stringify([...db.colecoes.entries()].map(([k, m]) => [k, [...m.entries()]]));
    for (const segredo of ['segredo-pppoe', 'segredo-wifi', 'root', 'PIXCODE', '0000']) assert.ok(!tudo.includes(segredo), `Firestore vazou ${segredo}`);
    assert.strictEqual(db.colecoes.get('sgp_clientes').get('10').cobrado_pelo_painel, true);
    assert.strictEqual(db.colecoes.get('sgp_clientes').get('30').cobrado_pelo_painel, false);
    assert.strictEqual(db.colecoes.get('sgp_contratos').get('100').cobrado_pelo_painel, true);
    assert.strictEqual(db.colecoes.get('sgp_contratos').get('300').cobrado_pelo_painel, false);
    assert.ok(!db.colecoes.has('sgp_sessoes'));                         // sessao nao vira documento

    // Sessoes: so o agregado, so as ativas.
    const s = db.colecoes.get('sgp_espelho').get('sessoes');
    assert.strictEqual(s.total, 4);
    assert.deepStrictEqual(s.por_pop, { JME: 2, OURO: 1, nao_identificado: 1 });
    assert.deepStrictEqual(s.por_plano, { Ultra: 3, Basico: 1 });
    assert.strictEqual(db.colecoes.get('sgp_espelho').get('ultima_rodada').dia, '2026-12-06');

    // Segunda rodada igual: nada muda, nada e gravado nas colecoes espelhadas.
    const antes = db.gravacoes.filter(g => g.startsWith('sgp_clientes') || g.startsWith('sgp_titulos')).length;
    const r2 = await espelho.rodarEspelho(db, { dataPath, agora: agora + 3600000, coletores: coletoresFalsos(), carregarPainel: painelFalso });
    assert.strictEqual(r2.fontes.clientes.gravadas, 0);
    assert.strictEqual(r2.fontes.clientes.inalteradas, 3);
    assert.strictEqual(db.gravacoes.filter(g => g.startsWith('sgp_clientes') || g.startsWith('sgp_titulos')).length, antes);
    assert.deepStrictEqual(db.consultasSemLimite, []);
});

test('rodada: falha de uma fonte nao derruba as outras e fica no relatorio', async () => {
    const db = criarDb();
    const r = await espelho.rodarEspelho(db, {
        dataPath: dirTemp(), agora: Date.parse('2026-12-06T06:30:00Z'), carregarPainel: painelFalso,
        coletores: coletoresFalsos({ onus: async () => { throw new Error('onus: HTTP 500'); } }),
    });
    assert.strictEqual(r.fontes.onus.erro, true);
    assert.strictEqual(r.fontes.clientes.gravadas, 3);
    assert.strictEqual(r.fontes.titulos.gravadas, 1);
    assert.ok(r.erros.some(e => e.includes('onus')));
    assert.ok(!db.colecoes.has('sgp_onus'));
});

test('rodada: sem a lista do painel nao grava clientes nem contratos', async () => {
    const db = criarDb();
    const r = await espelho.rodarEspelho(db, {
        dataPath: dirTemp(), agora: Date.parse('2026-12-06T06:30:00Z'),
        coletores: coletoresFalsos(), carregarPainel: async () => { throw new Error('painel fora'); },
    });
    assert.strictEqual(r.fontes.clientes.pulada, true);
    assert.ok(!db.colecoes.has('sgp_clientes'));
    assert.strictEqual(r.fontes.titulos.gravadas, 1);
});

test('rodada: duas ao mesmo tempo — a segunda recusa', async () => {
    const db = criarDb();
    let soltar;
    const trava = new Promise(r => { soltar = r; });
    const lenta = coletoresFalsos({ pops: async () => { await trava; return []; } });
    const opcoes = { dataPath: dirTemp(), agora: Date.parse('2026-12-06T06:30:00Z'), carregarPainel: painelFalso, coletores: lenta };

    const primeira = espelho.rodarEspelho(db, opcoes);
    assert.strictEqual(espelho.estaRodando(), true);
    assert.deepStrictEqual(await espelho.rodarEspelho(db, opcoes), { erro: 'ja_em_execucao' });
    soltar();
    await primeira;
    assert.strictEqual(espelho.estaRodando(), false);
});

test('timer: com o dia ja reservado nao roda de novo', async () => {
    const db = criarDb();
    process.env.SGP_APP = 't'; process.env.SGP_TOKEN = 't'; process.env.SGP_URL = process.env.SGP_URL || 'https://provedor-teste.sgp.tsmx.com.br';
    try {
        const agora = Date.parse('2026-12-06T06:30:00Z');
        await espelho.reservarRodadaDoDia(db, agora);
        const r = await espelho.rodarDoTimer(db, { agora, dataPath: dirTemp(), coletores: coletoresFalsos(), carregarPainel: painelFalso });
        assert.deepStrictEqual(r, { pulada: 'ja_reservada' });
        assert.ok(!db.colecoes.has('sgp_clientes'));

        await espelho.definirLigado(db, false);
        assert.deepStrictEqual(await espelho.rodarDoTimer(db, { agora }), { pulada: 'desligado' });
    } finally {
        delete process.env.SGP_APP; delete process.env.SGP_TOKEN;
    }
});

test('paginar: segue o offset ate o total, sem mandar limit pra rota de clientes', async () => {
    const base = Array.from({ length: 250 }, (_, i) => ({ id: i }));
    const pedidos = [];
    const chamar = async (caminho, filtros) => {
        pedidos.push(filtros);
        return { clientes: base.slice(filtros.offset, filtros.offset + 100), paginacao: { total: 250 } };
    };
    const todos = await espelho.paginar(chamar, '/x', {}, ['clientes'], 'clientes');
    assert.strictEqual(todos.length, 250);
    assert.deepStrictEqual(pedidos.map(p => p.offset), [0, 100, 200]);
    assert.ok(pedidos.every(p => !('limit' in p)));
});

test('paginar: erro no meio derruba a fonte e rota que ignora offset nao entra em laco', async () => {
    const falha = async (_c, f) => (f.offset === 0 ? { clientes: [{ id: 1 }], paginacao: { total: 5 } } : { _httpErro: 500 });
    await assert.rejects(() => espelho.paginar(falha, '/x', {}, ['clientes'], 'clientes'), /HTTP 500/);

    let chamadas = 0;
    const ignoraOffset = async () => { chamadas++; return { clientes: [{ id: 1 }, { id: 2 }] }; };
    const r = await espelho.paginar(ignoraOffset, '/x', {}, ['clientes'], 'clientes');
    assert.strictEqual(r.length, 2);
    assert.strictEqual(chamadas, 2);
});

test('contrato com id_contrato (campo real do SGP) e gravado, nao cai em sem_id (#25)', async () => {
    const db = criarDb();
    const r = await espelho.rodarEspelho(db, { dataPath: dirTemp(), agora: Date.parse('2026-12-06T06:30:00Z'), coletores: coletoresFalsos(), carregarPainel: painelFalso });
    assert.strictEqual(r.fontes.contratos.gravadas, 3);
    assert.strictEqual(r.fontes.contratos.sem_id, undefined);
    assert.ok(db.colecoes.get('sgp_contratos').has('100'));
});

test('por_pop: POP vem do contrato dono do login; login desconhecido nao e chutado (#25)', () => {
    const mapa = espelho.mapaLoginPop(
        [{ id: 1, contratos: [{ id: 100, contratoCentralLogin: 'Marias', servicos: [{ login: 'marias2' }] }, { id: 200, pop_id: 2, contratoCentralLogin: 'joaos' }] }],
        [{ id_contrato: 100, pop_id: 1 }],
        [{ id: 1, pop: 'JME-PE' }, { id: 2, pop: 'ERI-PE' }],
    );
    const r = espelho.resumirSessoes([{ username: 'MARIAS' }, { username: 'marias2' }, { username: 'joaos' }, { username: 'x' }, {}], mapa);
    assert.deepStrictEqual(r.por_pop, { 'JME-PE': 2, 'ERI-PE': 1, nao_identificado: 2 });
});
