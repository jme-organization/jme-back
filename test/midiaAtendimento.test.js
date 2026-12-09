// test/midiaAtendimento.test.js — as defesas da mídia do atendimento.
//
// O que estes testes protegem, e por que cada um existe:
//
//   - allowlist de mime: o mime chega numa mensagem controlada pelo remetente;
//   - caminho canônico: `..%2f`, encoding duplo e caminho absoluto não podem
//     virar leitura de arquivo do disco;
//   - aborto por tamanho: baixar 500 MB pra Buffer derruba o container;
//   - corte de 180 dias: errar o sinal aqui apaga conversa recém-chegada;
//   - `wa_id` como id: o Baileys reentrega evento depois de reconectar.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { Readable } = require('node:stream');

// A raiz tem que ser decidida ANTES do require — o módulo lê MIDIA_DIR na carga.
const RAIZ = fs.mkdtempSync(path.join(os.tmpdir(), 'jme-midia-'));
process.env.MIDIA_DIR = RAIZ;

const midia = require('../services/midiaAtendimento');
const atendimento = require('../services/atendimentoService');
const limpeza = require('../services/limpezaConversas');

// ── allowlist de mime ──────────────────────────────────
test('mime permitido só sai da allowlist, e o parâmetro do WhatsApp é ignorado', () => {
    assert.equal(midia.mimePermitido('image/jpeg'), true);
    assert.equal(midia.mimePermitido('audio/ogg; codecs=opus'), true, 'o mime do PTT vem com codecs');
    assert.equal(midia.mimePermitido('IMAGE/PNG'), true, 'caixa alta é o mesmo mime');

    assert.equal(midia.mimePermitido('video/mp4'), false, 'vídeo está fora de escopo de propósito');
    assert.equal(midia.mimePermitido('application/pdf'), false);
    assert.equal(midia.mimePermitido('text/html'), false, 'html servido do nosso domínio seria XSS');
    assert.equal(midia.mimePermitido(''), false);
    assert.equal(midia.mimePermitido(null), false);
});

// ── caminho canônico ───────────────────────────────────
test('caminhoAbsoluto aceita só o formato canônico e recusa travessia', () => {
    const bom = 'll';
    const valido = `2026-09/${'a1'.repeat(16)}.jpg`;
    assert.ok(midia.caminhoAbsoluto(valido)?.endsWith(path.join('2026-09', `${'a1'.repeat(16)}.jpg`)), bom);

    for (const ruim of [
        '../../etc/passwd',
        '2026-09/../../etc/passwd',
        `2026-09/${'a1'.repeat(16)}.jpg/../../../etc/passwd`,
        '2026-09/..%2f..%2fetc%2fpasswd',
        '/etc/passwd',
        `2026-09/${'A1'.repeat(16)}.jpg`,       // hex maiúsculo não é o nosso formato
        `2026-9/${'a1'.repeat(16)}.jpg`,        // partição fora de aaaa-mm
        `2026-09/${'a1'.repeat(15)}.jpg`,       // id curto
        '',
        null,
    ]) {
        assert.equal(midia.caminhoAbsoluto(ruim), null, `deveria recusar: ${ruim}`);
    }
});

// ── download: allowlist, tamanho, vazio ────────────────
function streamDe(pedacos) {
    return () => Promise.resolve(Readable.from(pedacos));
}

test('baixarParaDisco recusa mime fora da allowlist antes de tocar no disco', async () => {
    await assert.rejects(
        () => midia.baixarParaDisco(streamDe([Buffer.alloc(10)]), 'application/pdf'),
        /allowlist/,
    );
});

test('baixarParaDisco grava com nome sorteado e sem telefone no nome', async () => {
    const r = await midia.baixarParaDisco(streamDe([Buffer.from('foto')]), 'image/jpeg');
    assert.match(r.midia_id, /^[a-f0-9]{32}$/);
    assert.match(r.midia_caminho, /^\d{4}-\d{2}\/[a-f0-9]{32}\.jpg$/);
    assert.equal(r.midia_bytes, 4);
    assert.equal(r.midia_mime, 'image/jpeg');
    assert.ok(fs.existsSync(midia.caminhoAbsoluto(r.midia_caminho)));
});

test('baixarParaDisco aborta ao cruzar 16 MB e não deixa arquivo parcial', async () => {
    // Um pedaço de 1 MB por vez: o corte tem que acontecer no meio do stream,
    // não depois de tudo na memória.
    const pedaco = Buffer.alloc(1024 * 1024);
    const muitos = function* () { for (let i = 0; i < 20; i++) yield pedaco; };

    const antes = await midia.listarParticao(midia.particaoAtual());
    await assert.rejects(
        () => midia.baixarParaDisco(() => Promise.resolve(Readable.from(muitos())), 'image/png'),
        /maior que/,
    );
    const depois = await midia.listarParticao(midia.particaoAtual());
    assert.equal(depois.length, antes.length, 'arquivo parcial não pode sobrar no disco');
});

test('baixarParaDisco recusa mídia vazia', async () => {
    await assert.rejects(() => midia.baixarParaDisco(streamDe([]), 'audio/ogg'), /vazia/);
});

// ── retenção ───────────────────────────────────────────
test('retenção é de 180 dias pra frente e o corte é 180 dias pra trás', () => {
    const agora = Date.parse('2026-09-06T12:00:00.000Z');
    const dia = 24 * 60 * 60 * 1000;

    assert.equal(atendimento.RETENCAO_DIAS, 180);
    assert.equal(atendimento.retencaoEm(agora), new Date(agora + 180 * dia).toISOString());
    assert.equal(limpeza.corteRetencao(agora), new Date(agora - 180 * dia).toISOString());

    // O sinal trocado apagaria mensagem recém-chegada: o corte tem que ficar no
    // passado, e uma mensagem de hoje nunca pode cair abaixo dele.
    assert.ok(limpeza.corteRetencao(agora) < new Date(agora).toISOString());
    assert.ok(atendimento.retencaoEm(agora) > limpeza.corteRetencao(agora));
});

// ── idempotência por wa_id ─────────────────────────────
test('wa_id só vira id de documento quando é seguro', () => {
    assert.equal(atendimento.waIdValido('3EB0C767D26D8C1F0F0A'), true);
    assert.equal(atendimento.waIdValido('ABC-123_x.y:z='), true);

    assert.equal(atendimento.waIdValido('a/b'), false, 'barra quebraria o caminho do documento');
    assert.equal(atendimento.waIdValido('.'), false);
    assert.equal(atendimento.waIdValido('..'), false);
    assert.equal(atendimento.waIdValido(''), false);
    assert.equal(atendimento.waIdValido(null), false, 'sem wa_id não há como deduplicar');
    assert.equal(atendimento.waIdValido('x'.repeat(201)), false);
});

// ── limpeza: cursor e perda do lease ───────────────────
// Os dois vieram da revisão cruzada do Codex em 07/09/2026, contra o código já
// em produção. Sem cursor, 200 documentos que falhem ao apagar voltam pra
// sempre no topo (a ordem é por `retencao_em` crescente) e a retenção inteira
// para atrás deles — sem erro nenhum na tela. Sem checar a sentinela, uma
// instância que perdeu o lease continua apagando em paralelo com a nova.
function bancoFalso(docs) {
    const lidas = [];
    // O código encadeia where → orderBy → limit → startAfter, então o falso
    // precisa carregar o teto E o cursor juntos: perder o limit no startAfter
    // faria a página trazer tudo e o teste passar por engano.
    const query = (depois, n) => ({
        where: () => query(depois, n),
        orderBy: () => query(depois, n),
        limit: (novoN) => query(depois, novoN),
        startAfter: (doc) => query(doc, n),
        get: async () => {
            const inicio = depois ? docs.findIndex(d => d.id === depois.id) + 1 : 0;
            const fatia = docs.slice(inicio, inicio + (n ?? docs.length));
            lidas.push(fatia.map(d => d.id));
            return { empty: fatia.length === 0, size: fatia.length, docs: fatia };
        },
    });
    return { db: { collectionGroup: () => query(null, null) }, lidas };
}

const docFalso = (id, { falhaAoApagar = false } = {}) => {
    const doc = {
        id,
        data: () => ({ retencao_em: '2020-01-01T00:00:00.000Z' }),
        apagado: false,
    };
    doc.ref = {
        set: async () => {},
        delete: async () => {
            if (falhaAoApagar) throw new Error('permissao negada');
            doc.apagado = true;
        },
    };
    return doc;
};

test('limpeza usa cursor: uma página inteira de falhas não bloqueia o resto', async () => {
    // A página é de 200. Com 200 documentos que falham ao apagar seguidos de um
    // bom, o código antigo (sem cursor) releria a MESMA primeira página até o
    // teto de 50 voltas e o de número 201 nunca sairia — a retenção inteira
    // parada atrás de um punhado de documentos, sem erro nenhum na tela.
    const travados = Array.from({ length: 200 }, (_, i) => docFalso(`travado-${i}`, { falhaAoApagar: true }));
    const bom = docFalso('bom');
    const { db, lidas } = bancoFalso([...travados, bom]);

    const r = await limpeza.limparMensagensVencidas(db);

    assert.equal(r.docsApagados, 1, 'o documento depois da página travada precisa sair');
    assert.equal(r.falhas, 200);
    assert.equal(bom.apagado, true);
    assert.equal(lidas.length, 2, 'a segunda leitura tem que avançar, não repetir');
    assert.deepEqual(lidas[1], ['bom'], 'a segunda página não pode repetir os travados');
});

test('limpeza para no ato quando o lease do lock é perdido', async () => {
    const docs = [docFalso('a'), docFalso('b'), docFalso('c')];
    const { db } = bancoFalso(docs);
    const sentinela = { ativo: false };   // lease perdido antes do primeiro lote

    const r = await limpeza.limparMensagensVencidas(db, { sentinela });

    assert.equal(r.docsApagados, 0, 'quem perdeu o lock não apaga nada');
    assert.ok(docs.every(d => !d.apagado));
});
