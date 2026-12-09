// services/popRede.js
// POP de um alvo de rede, derivado NO SERVIDOR a partir da copia do SGP
// (`sgp_onus`, `sgp_contratos`, `sgp_pops`). Nunca a partir de id de contrato
// que o navegador manda: o handler age sobre a ONU (onuId) ou sobre a PON
// (slot/pon), entao o escopo sai do MESMO dado em que a acao acontece.
//
// Regras (revisao de seguranca da fase C, item 1 e rodada 2, itens 3-8):
//   - ONU existente: sgp_onus/<onuId> -> o serial da copia TEM que existir e
//     bater com o da tela -> login -> contrato(s) -> pop_id. Login em dois POPs
//     = ambiguo (null). Sem login/contrato: cai na PON da ONU.
//   - PON: as ONUs da copia em slot == X e pon in [Y] -> logins -> contratos.
//     So vale se der UM POP so. PON sem ONU com login: mapa opcional
//     `config/pon_pop` ({ mapa: { '<slot>/<pon>': <pop_id> } }); sem ele, null.
//   - Nunca trunca: toda consulta pede limite+1; se o +1 vier, o resultado e
//     incompleto e a resposta e null (ambiguo).
//   - null = "so quem tem todos os POPs" (404 / fora da lista para os outros).
'use strict';

const LOTE_IN = 30;
const POR_LOGIN = 3;
const MAX_ONUS_PON = 500;
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,64}$/;
const NUM_PON = /^\d{1,3}$/;
const CACHE_CONFIG_MS = 10 * 60 * 1000;
const CHECA_RODADA_MS = 60 * 1000;

const variantes = (v) => {
    const s = String(v ?? '').trim();
    return /^\d+$/.test(s) ? [Number(s), s] : [s];
};
const serialDe = (v) => String(v ?? '').trim().toUpperCase();
const AMBIGUO = Symbol('ambiguo');

/** { id, docId, nome } do POP, ou null. */
async function popPorId(db, popId) {
    if (popId === null || popId === undefined || !ID_SEGURO.test(String(popId))) return null;
    const p = await db.collection('sgp_pops').doc(String(popId)).get();
    const dados = p.exists ? p.data() || {} : {};
    return { id: String(popId), docId: String(popId), nome: dados.pop ?? dados.nome ?? null };
}

/** pop_id do contrato (ou do 1o contrato embutido no cliente do SGP), ou null. */
async function popIdDoContrato(db, id) {
    const chave = String(id ?? '').trim();
    if (!chave || !ID_SEGURO.test(chave)) return null;
    const c = await db.collection('sgp_contratos').doc(chave).get();
    if (c.exists) return c.data()?.pop_id ?? null;
    const cli = await db.collection('sgp_clientes').doc(chave).get();
    if (cli.exists) return (cli.data()?.contratos || [])[0]?.pop_id ?? null;
    return null;
}

async function popDoContrato(db, id) {
    const popId = await popIdDoContrato(db, id);
    return popId === null || popId === undefined ? null : popPorId(db, popId);
}

/**
 * pop_id dos contratos destes logins PPPoE (login central). Devolve um Set, ou
 * AMBIGUO se alguma consulta bateu no limite (resultado incompleto).
 */
async function popIdsDosLogins(db, logins) {
    const unicos = [...new Set((logins || [])
        .filter((l) => typeof l === 'string' && l.trim())
        .flatMap((l) => [l.trim(), l.trim().toLowerCase()]))];
    const ids = new Set();
    for (let i = 0; i < unicos.length; i += LOTE_IN) {
        const bloco = unicos.slice(i, i + LOTE_IN);
        const teto = bloco.length * POR_LOGIN;
        const snap = await db.collection('sgp_contratos').where('contratoCentralLogin', 'in', bloco).limit(teto + 1).get();
        if (snap.size > teto) return AMBIGUO;
        for (const d of snap.docs) {
            const popId = d.data()?.pop_id;
            if (popId !== null && popId !== undefined) ids.add(String(popId));
        }
    }
    return ids;
}

const unico = async (db, ids) => (ids !== AMBIGUO && ids.size === 1 ? popPorId(db, [...ids][0]) : null);

async function popDoLogin(db, login) {
    return unico(db, await popIdsDosLogins(db, [login]));
}

// Mapa opcional PON -> POP (config/pon_pop), para PON sem ONU com login.
let cacheMapa = { ate: 0, mapa: null };
async function mapaPonPop(db) {
    if (cacheMapa.ate > Date.now()) return cacheMapa.mapa;
    let mapa = null;
    try {
        const d = await db.collection('config').doc('pon_pop').get();
        const m = d.exists ? d.data()?.mapa : null;
        mapa = m && typeof m === 'object' ? m : null;
    } catch (_) { mapa = null; }
    cacheMapa = { ate: Date.now() + CACHE_CONFIG_MS, mapa };
    return mapa;
}

/** POP de uma PON da copia (slot/pon, e o nome da OLT quando conhecido). */
async function popDaPon(db, slot, pon, { olt = null } = {}) {
    const s = String(slot ?? '').trim();
    const p = String(pon ?? '').trim();
    if (!NUM_PON.test(s) || !NUM_PON.test(p)) return null;
    const logins = [];
    for (const vs of variantes(s)) {
        const snap = await db.collection('sgp_onus').where('slot', '==', vs).where('pon', 'in', variantes(p))
            .limit(MAX_ONUS_PON + 1).get();
        if (snap.size > MAX_ONUS_PON) return null;      // nao cabe: ambiguo
        for (const d of snap.docs) {
            const o = d.data() || {};
            if (olt && o.olt_name && String(o.olt_name) !== String(olt)) continue;
            if (typeof o.login === 'string' && o.login.trim()) logins.push(o.login);
        }
    }
    if (logins.length) return unico(db, await popIdsDosLogins(db, logins));
    const mapa = await mapaPonPop(db);
    const popId = mapa ? mapa[`${Number(s)}/${Number(p)}`] : undefined;
    return popId === undefined || popId === null ? null : popPorId(db, popId);
}

/**
 * POP de uma ONU que ja existe. A copia precisa ter o serial e ele tem que bater
 * com o `phyAddr` que a tela viu (id reciclado, ou copia sem serial = null).
 */
async function popDaOnu(db, onuId, phyAddr) {
    const chave = String(onuId ?? '').trim();
    if (!chave || !ID_SEGURO.test(chave)) return null;
    const doc = await db.collection('sgp_onus').doc(chave).get();
    if (!doc.exists) return null;
    const o = doc.data() || {};
    if (!o.phy_addr || serialDe(o.phy_addr) !== serialDe(phyAddr)) return null;
    if (typeof o.login === 'string' && o.login.trim()) {
        const ids = await popIdsDosLogins(db, [o.login]);
        if (ids === AMBIGUO || ids.size > 1) return null;
        if (ids.size === 1) return popPorId(db, [...ids][0]);
    }
    return popDaPon(db, o.slot, o.pon, { olt: o.olt_name || null });
}

/** POP da ONU da copia com este serial (16 hex), ou null. */
async function popDoSerial(db, serial) {
    const s = serialDe(serial);
    if (!/^[0-9A-F]{16}$/.test(s)) return null;
    const snap = await db.collection('sgp_onus').where('phy_addr', 'in', [s, s.toLowerCase()]).limit(2).get();
    if (snap.size !== 1) return null;
    return popDaOnu(db, snap.docs[0].id, s);
}

/**
 * Resolvedor com memoria, para filtrar uma lista inteira (ONUs da OLT, ONUs nao
 * autorizadas) sem repetir consulta. Cada metodo devolve o POP ou null. Mesmas
 * regras da escrita: login em dois POPs = null (a ONU some da lista).
 */
function criarResolvedor(db) {
    const memo = new Map();
    const lembrar = (k, fn) => {
        if (!memo.has(k)) memo.set(k, fn().catch(() => null));
        return memo.get(k);
    };
    return {
        contrato: (id) => lembrar(`c:${id}`, () => popDoContrato(db, id)),
        login: (l) => lembrar(`l:${String(l).toLowerCase()}`, async () => {
            const ids = await popIdsDosLogins(db, [l]);
            if (ids === AMBIGUO || ids.size > 1) return AMBIGUO;
            return ids.size === 1 ? popPorId(db, [...ids][0]) : null;
        }),
        pon: (slot, pon, olt) => lembrar(`p:${slot}/${pon}/${olt || ''}`, () => popDaPon(db, slot, pon, { olt })),
        /** ONU da lista ao vivo (com `_cliente` anexado quando houver). */
        async onuDaLista(onu) {
            const contrato = onu?._cliente?.estado === 'casado' ? onu._cliente.contratoId : null;
            if (contrato !== null && contrato !== undefined) return this.contrato(contrato);
            if (typeof onu?.login === 'string' && onu.login.trim()) {
                const p = await this.login(onu.login);
                if (p === AMBIGUO) return null;
                if (p) return p;
            }
            return this.pon(onu?.slot, onu?.pon, null);
        },
    };
}

/**
 * Resolvedor compartilhado entre requisicoes: a copia so muda quando o espelho
 * do SGP roda, entao a memoria vale ate a proxima rodada (`sgp_espelho/
 * ultima_rodada`), conferida no maximo 1 vez por minuto.
 */
let compartilhado = { db: null, chave: undefined, resolvedor: null, conferidoEm: 0 };
async function resolvedorCompartilhado(db) {
    const agora = Date.now();
    if (compartilhado.db === db && compartilhado.resolvedor && agora - compartilhado.conferidoEm < CHECA_RODADA_MS) {
        return compartilhado.resolvedor;
    }
    let chave = null;
    try {
        const d = await db.collection('sgp_espelho').doc('ultima_rodada').get();
        const r = d.exists ? d.data() || {} : {};
        chave = String(r.concluida_em ?? r.em ?? r.inicio ?? '');
    } catch (_) { chave = `erro:${agora}`; }
    if (compartilhado.db !== db || compartilhado.chave !== chave || !compartilhado.resolvedor) {
        compartilhado = { db, chave, resolvedor: criarResolvedor(db), conferidoEm: agora };
    } else {
        compartilhado.conferidoEm = agora;
    }
    return compartilhado.resolvedor;
}

function _limparCaches() {
    compartilhado = { db: null, chave: undefined, resolvedor: null, conferidoEm: 0 };
    cacheMapa = { ate: 0, mapa: null };
}

module.exports = {
    popPorId, popDoContrato, popIdsDosLogins, popDoLogin, popDaPon, popDaOnu, popDoSerial,
    criarResolvedor, resolvedorCompartilhado, AMBIGUO, _limparCaches,
};
