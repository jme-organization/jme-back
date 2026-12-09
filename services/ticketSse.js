// services/ticketSse.js
// Ticket do SSE (plano acesso-e-auditoria, decisao 7): o EventSource nao manda
// header Authorization, entao o painel pede um ticket com o Bearer
// (POST /api/auth/ticket-sse) e abre /api/status-stream?t=<ticket>. O ticket
// vale 60 s e UMA vez, e mora so em memoria (ha um processo). Ticket morto em
// log de proxy nao abre nada — diferente da chave eterna do antigo /qr?k=.
'use strict';

const crypto = require('node:crypto');

const VALIDADE_MS = 60 * 1000;
const MAX = 500;
const tickets = new Map(); // ticket -> { dono, ate }
let relogio = () => Date.now();

function limpar(agora) {
    for (const [t, v] of tickets) if (v.ate <= agora) tickets.delete(t);
}

/** dono = { uid, v, nome } de quem pediu. */
function emitir(dono) {
    const agora = relogio();
    limpar(agora);
    if (tickets.size >= MAX) tickets.delete(tickets.keys().next().value);
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { dono, ate: agora + VALIDADE_MS });
    return { ticket, expiraEm: VALIDADE_MS / 1000 };
}

/** Devolve o dono e apaga o ticket; null se nao existe, ja foi usado ou expirou. */
function consumir(ticket) {
    if (typeof ticket !== 'string' || ticket.length > 64) return null;
    const v = tickets.get(ticket);
    if (!v) return null;
    tickets.delete(ticket);
    return v.ate > relogio() ? v.dono : null;
}

module.exports = {
    emitir, consumir, VALIDADE_MS,
    _definirRelogio: (fn) => { relogio = fn || (() => Date.now()); },
    _limparTudo: () => tickets.clear(),
};
