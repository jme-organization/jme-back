// services/auditoria.js
// Auditoria SO-ACRESCENTA. Este modulo e o unico que escreve em `auditoria`, e
// so com `add()` (id automatico): nao existe update, set nem delete aqui — um
// teste faz grep no repo e falha se aparecer. Escrita de rede e de dinheiro grava
// DOIS registros (intencao antes, resultado depois, mesma `correlacao`) em vez de
// atualizar um. Copia diaria fora do banco com hash encadeado (exportarDia).
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const COLECAO = 'auditoria';
const MAX_JSON = 2048;
const SEGREDO = /senha|token|secret|segredo|password|authorization|cookie|chave_privada|client_secret|pix_key|ticket/i;

const ativa = () => process.env.AUDITORIA_ATIVA !== 'false';

/** Copia sem segredo nenhum, cortada em ~2 KB. */
function sanear(valor, profundidade = 0) {
    if (valor === undefined) return null;
    if (valor === null || typeof valor !== 'object') {
        return typeof valor === 'string' && valor.length > 500 ? `${valor.slice(0, 500)}…` : valor;
    }
    if (profundidade > 5) return '[profundo]';
    if (Array.isArray(valor)) return valor.slice(0, 50).map((v) => sanear(v, profundidade + 1));
    if (typeof valor.toDate === 'function') { try { return valor.toDate().toISOString(); } catch (_) { return null; } }
    const saida = {};
    for (const [k, v] of Object.entries(valor)) {
        saida[k] = SEGREDO.test(k) ? '[omitido]' : sanear(v, profundidade + 1);
    }
    if (profundidade === 0) {
        const texto = JSON.stringify(saida);
        if (texto.length > MAX_JSON) return { _cortado: true, previa: texto.slice(0, MAX_JSON) };
    }
    return saida;
}

const correlacao = () => crypto.randomUUID();

/**
 * Grava um registro. Devolve o id, ou null com a auditoria desligada.
 * Lanca se o Firestore falhar: quem chama decide (rede/dinheiro: 503; generico: alerta).
 */
async function registrar(db, registro) {
    if (!ativa()) return null;
    const doc = {
        quando: new Date().toISOString(),
        usuario_id: null, nome: null, papeis: [], ip: null, metodo: null, rota: null, acao: null,
        alvo: null, pop: null, antes: null, depois: null, resultado: null, status_http: null,
        motivo: null, pedido_id: null, correlacao: null, emergencia: false, fase: null,
        ...registro,
    };
    for (const campo of ['antes', 'depois', 'corpo', 'alvo', 'parametros']) {
        if (doc[campo] !== undefined && doc[campo] !== null) doc[campo] = sanear(doc[campo]);
    }
    const ref = await db.collection(COLECAO).add(doc);
    return ref?.id ?? null;
}

const FILTROS = {
    usuario_id: 'usuario_id',
    cliente_id: 'alvo.cliente_id',
    pop: 'pop',
    acao: 'acao',
};

/**
 * Historico de um cliente pelo id que a tela tiver: o do cliente da lista do
 * painel (`alvo.cliente_id`) OU o do contrato do SGP (`alvo.contrato_id`). Duas
 * consultas com limite, juntadas por `quando` desc. Cursor seguro: se uma das
 * duas veio cheia, o corte da pagina fica no `quando` do ultimo item juntado,
 * que nunca passa do que ela trouxe (o que ficou de fora vem na proxima pagina).
 */
async function listarDoCliente(db, id, { lim, cursor, pops }) {
    const consulta = (campo) => {
        let q = db.collection(COLECAO).where(campo, '==', String(id)).orderBy('quando', 'desc');
        if (cursor) q = q.startAfter(String(cursor));
        return q.limit(lim).get();
    };
    const [a, b] = await Promise.all([consulta('alvo.cliente_id'), consulta('alvo.contrato_id')]);
    const porId = {};
    for (const d of [...a.docs, ...b.docs]) porId[d.id] = { id: d.id, ...d.data() };
    const todos = Object.values(porId).sort((x, y) => String(y.quando).localeCompare(String(x.quando)) || (x.id < y.id ? -1 : 1));
    let itens = todos.slice(0, lim);
    const cheia = a.docs.length === lim || b.docs.length === lim || todos.length > lim;
    const proximo = cheia && itens.length ? itens[itens.length - 1].quando : null;
    if (pops) itens = itens.filter((i) => pops.includes(i.pop));
    return { itens, proximo };
}

const LOTE_IN = 30;   // teto do operador `in` do Firestore

/**
 * Registros dos POPs do usuario, `where pop in` em lotes de 30 (issue #11: os
 * POPs do usuario saem expandidos — curto, nome completo, id —, entao a lista
 * passa de 30 com menos POPs). Juntados por `quando` desc; cursor seguro como o
 * de listarDoCliente: lote cheio = corte no `quando` do ultimo item da pagina.
 */
async function listarPorPops(base, pops, { lim, cursor }) {
    const lotes = [];
    for (let i = 0; i < pops.length; i += LOTE_IN) lotes.push(pops.slice(i, i + LOTE_IN));
    const snaps = await Promise.all(lotes.map((lote) => {
        let q = base.where('pop', 'in', lote).orderBy('quando', 'desc');
        if (cursor) q = q.startAfter(String(cursor));
        return q.limit(lim).get();
    }));
    const porId = {};
    for (const snap of snaps) for (const d of snap.docs) porId[d.id] = { id: d.id, ...d.data() };
    const todos = Object.values(porId).sort((x, y) => String(y.quando).localeCompare(String(x.quando)) || (x.id < y.id ? -1 : 1));
    const itens = todos.slice(0, lim);
    const cheia = snaps.some((s) => s.docs.length === lim) || todos.length > lim;
    return { itens, proximo: cheia && itens.length ? itens[itens.length - 1].quando : null };
}

/**
 * Lista paginada (50 por pagina, cursor = `quando` do ultimo). Um filtro por vez
 * (cada um tem indice composto com `quando desc` em firestore.indexes.json).
 */
async function listar(db, { filtro = {}, limite = 50, cursor = null, pops = null } = {}) {
    const lim = Math.min(Math.max(parseInt(limite, 10) || 50, 1), 200);
    let q = db.collection(COLECAO);
    const usados = Object.entries(filtro).filter(([k, v]) => FILTROS[k] && v !== undefined && v !== null && v !== '');
    if (usados.length > 1) return { erro: 'um_filtro_por_vez' };
    if (pops && !pops.length) return { itens: [], proximo: null };
    if (usados.length === 1 && usados[0][0] === 'cliente_id') return listarDoCliente(db, usados[0][1], { lim, cursor, pops });
    for (const [k, v] of usados) q = q.where(FILTROS[k], '==', String(v));
    if (pops) {
        if (!pops.length) return { itens: [], proximo: null };
        if (!usados.length) return listarPorPops(q, [...new Set(pops.map(String))], { lim, cursor });
    }
    q = q.orderBy('quando', 'desc');
    if (cursor) q = q.startAfter(String(cursor));
    const snap = await q.limit(lim).get();
    let itens = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    // Com outro filtro ativo, o recorte por POP e feito aqui (registro sem POP
    // de outro usuario nao vaza para quem tem POP restrito).
    if (pops && usados.length) itens = itens.filter((i) => pops.includes(i.pop));
    const ultimo = snap.docs.length === lim ? snap.docs[snap.docs.length - 1].data().quando : null;
    return { itens, proximo: ultimo };
}

const sha256 = (texto) => crypto.createHash('sha256').update(texto).digest('hex');

/**
 * Exporta o dia (AAAA-MM-DD, pelo `quando` em UTC) para <dir>/AAAA-MM-DD.jsonl.
 * 1a linha: { tipo:'cabecalho', dia, anterior, anterior_sha256 } — o sha256 do
 * arquivo do dia anterior que existir na pasta (corrente de hash): apagar ou
 * editar um registro no Firestore depois da exportacao fica denunciado.
 */
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Registros do dia (UTC), em ordem, paginados de 500 em 500. */
async function registrosDoDia(db, dia) {
    if (!DIA_RE.test(String(dia))) throw new Error('dia invalido');
    const inicio = `${dia}T00:00:00.000Z`;
    const fim = new Date(Date.parse(inicio) + 86400000).toISOString();
    const saida = [];
    let cursor = null;
    for (let pagina = 0; pagina < 200; pagina++) {
        let q = db.collection(COLECAO).where('quando', '>=', inicio).where('quando', '<', fim).orderBy('quando', 'asc');
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(500).get();
        for (const d of snap.docs) saida.push({ id: d.id, ...d.data() });
        if (snap.docs.length < 500) break;
        cursor = snap.docs[snap.docs.length - 1];
    }
    return saida;
}

async function exportarDia(db, dia, dir) {
    if (!DIA_RE.test(String(dia))) throw new Error('dia invalido');
    fs.mkdirSync(dir, { recursive: true });
    const anteriores = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f < `${dia}.jsonl`).sort();
    const anterior = anteriores.at(-1) || null;
    const anteriorSha = anterior ? sha256(fs.readFileSync(path.join(dir, anterior))) : null;

    const linhas = [JSON.stringify({ tipo: 'cabecalho', dia, anterior, anterior_sha256: anteriorSha })];
    for (const r of await registrosDoDia(db, dia)) linhas.push(JSON.stringify(r));
    const arquivo = path.join(dir, `${dia}.jsonl`);
    const conteudo = `${linhas.join('\n')}\n`;
    fs.writeFileSync(arquivo, conteudo);
    return { arquivo, registros: linhas.length - 1, sha256: sha256(conteudo), anterior_sha256: anteriorSha };
}

module.exports = { registrar, listar, registrosDoDia, exportarDia, sanear, correlacao, ativa, sha256, COLECAO };
