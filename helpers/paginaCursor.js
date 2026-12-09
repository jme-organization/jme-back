// helpers/paginaCursor.js
// Teto + cursor pras listas do painel que liam a colecao inteira sem limit
// (/api/cancelamentos, /api/instalacoes, /api/instalacoes-agendadas, /api/carne).
//
// Contrato (docs/API.md):
//  - sem parametro novo: a resposta continua um ARRAY, como sempre foi, agora com
//    no maximo TETO_LISTA itens (as colecoes reais estao bem abaixo disso);
//  - `?paginar=1` (primeira pagina) ou `?cursor=<id>` (proximas): a resposta vira
//    `{ itens, proximoCursor }`, e `proximoCursor` null = acabou.
'use strict';

const TETO_LISTA = 200;

class CursorInvalido extends Error {}

// `q` ja vem com where/orderBy. Devolve os docs da pagina e o cursor da proxima.
async function lerPagina(db, colecao, q, req, rotulo) {
    const cursor = req.query.cursor;
    if (cursor) {
        const doc = await db.collection(colecao).doc(String(cursor)).get();
        if (!doc.exists) throw new CursorInvalido('cursor invalido');
        q = q.startAfter(doc);
    }
    // limite+1: so ha proxima pagina se sobrou um doc alem do limite.
    const snap = await q.limit(TETO_LISTA + 1).get();
    const cheia = snap.size > TETO_LISTA;
    const docs = cheia ? snap.docs.slice(0, TETO_LISTA) : snap.docs;
    if (cheia && !querPaginado(req)) {
        console.warn(`⚠️ ${rotulo} atingiu o teto de ${TETO_LISTA} itens — a tela mostra so os primeiros; hora de paginar no painel.`);
    }
    return { docs, proximoCursor: cheia ? docs[docs.length - 1].id : null };
}

function querPaginado(req) {
    return Boolean(req.query.cursor) || req.query.paginar === '1' || req.query.paginar === 'true';
}

function responder(req, res, itens, proximoCursor) {
    if (querPaginado(req)) return res.json({ itens, proximoCursor });
    return res.json(itens);
}

module.exports = { TETO_LISTA, lerPagina, responder, CursorInvalido };
