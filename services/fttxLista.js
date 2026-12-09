// services/fttxLista.js — filtro, ordem e pagina da lista de ONUs (/api/fttx/onus).
//
// A OLT tem ~430 ONUs e a tela jogava todas de uma vez, sem filtro nem ordem
// (pedido do dono, 07/12/2026: "ultimas cadastradas", paginacao, filtro).
// Tudo aqui e puro: recebe a lista ja com `_cliente` e devolve a pagina.
'use strict';

const POR_PAGINA_PADRAO = 50;
const POR_PAGINA_MAX = 200;
// Mesmas faixas das ONUs criticas (services/redeSinal.js): critico abaixo de
// -27 dBm, padrao da casa desde 08/12/2026 (era -28).
const SINAL_OK = -25;
const SINAL_CRITICO = -27;
// Acima de -8 dBm o receptor satura: tambem e critico (mesma regra das ONUs
// criticas do Cockpit, docs/API.md).
const SINAL_SATURADO = -8;

function numero(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function faixaSinal(rx) {
    const n = numero(rx);
    if (n === null) return 'sem';
    if (n > SINAL_SATURADO) return 'critico';
    if (n >= SINAL_OK) return 'ok';
    if (n >= SINAL_CRITICO) return 'atencao';
    return 'critico';
}

const ponDe = (o) => `${o.slot}/${o.pon}`;

// O SGP guarda o serial em hex (4442313946629D62); na etiqueta da ONU os 4
// primeiros bytes viram letras (DB1946629D62). O tecnico busca pelo que le.
function serialEtiqueta(hex) {
    const s = String(hex || '').trim().toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(s)) return '';
    let fab = '';
    for (let i = 0; i < 8; i += 2) {
        const c = parseInt(s.slice(i, i + 2), 16);
        if (!(c >= 48 && c <= 57) && !(c >= 65 && c <= 90)) return '';
        fab += String.fromCharCode(c);
    }
    return fab + s.slice(8);
}

function casaBusca(o, termo) {
    if (!termo) return true;
    return [o.login, o.phy_addr, serialEtiqueta(o.phy_addr), o.description, o.ident, o._cliente?.nome, `pon ${ponDe(o)}`]
        .filter(Boolean).join(' ').toLowerCase().includes(termo);
}

// "2025-04-24 12:38:54" (hora do SGP) -> ms; sem data vai pro fim.
const quando = (o) => {
    const t = Date.parse(String(o.date_created || '').replace(' ', 'T'));
    return Number.isFinite(t) ? t : -Infinity;
};

const ORDENS = {
    recentes: (a, b) => quando(b) - quando(a),
    // Pior sinal primeiro; sem leitura no fim.
    sinal: (a, b) => (numero(a.info_rx) ?? Infinity) - (numero(b.info_rx) ?? Infinity),
    pon: (a, b) => (a.slot - b.slot) || (a.pon - b.pon) || ((a.onuid ?? 0) - (b.onuid ?? 0)),
};

/**
 * Le os filtros da query. Sem `pagina`, devolve `paginar: false` e a rota
 * responde a lista inteira, como antes (quem chama sem parametro nao quebra).
 */
function lerFiltros(q = {}) {
    const pagina = Number.parseInt(q.pagina, 10);
    const por = Number.parseInt(q.por_pagina, 10);
    return {
        paginar: Number.isFinite(pagina),
        pagina: Number.isFinite(pagina) && pagina > 0 ? pagina : 1,
        porPagina: Math.min(POR_PAGINA_MAX, Number.isFinite(por) && por > 0 ? por : POR_PAGINA_PADRAO),
        busca: String(q.busca || '').trim().toLowerCase().slice(0, 80),
        pon: /^\d+\/\d+$/.test(String(q.pon || '')) ? String(q.pon) : '',
        sinal: ['ok', 'atencao', 'critico', 'sem'].includes(q.sinal) ? q.sinal : '',
        cliente: ['com', 'sem'].includes(q.cliente) ? q.cliente : '',
        ordem: ORDENS[q.ordem] ? q.ordem : 'recentes',
        // Aplicados na rota, ANTES do resumo e da pagina (precisam do POP e da
        // coleta de rede): `pop` = nome/id do POP; `fora` = so queda aberta agora.
        pop: String(q.pop || '').trim().slice(0, 60),
        fora: q.fora === '1' || q.fora === 'true',
    };
}

const semAcento = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/**
 * O POP resolvido da ONU ({ id, docId, nome } ou null) casa com o `?pop=`?
 * Aceita nome completo ("OURO-PE"), nome curto (antes do "-") ou id, sem caixa
 * nem acento. ONU sem POP conhecido nunca casa: so aparece sem o filtro.
 */
function casaPop(pop, alvo) {
    if (!alvo) return true;
    if (!pop) return false;
    const a = semAcento(alvo);
    const nome = pop.nome ? semAcento(pop.nome) : '';
    return [nome, nome.split('-')[0], semAcento(pop.id), semAcento(pop.docId)].some((c) => c && c === a);
}

/** ONU com login numa queda aberta agora (`caidos`: Set de logins em minusculo). */
const casaFora = (o, caidos) => Boolean(o.login && caidos.has(String(o.login).trim().toLowerCase()));

function filtrarOnus(onus, f) {
    return onus.filter((o) => casaBusca(o, f.busca)
        && (!f.pon || ponDe(o) === f.pon)
        && (!f.sinal || faixaSinal(o.info_rx) === f.sinal)
        && (!f.cliente || (f.cliente === 'com') === (o._cliente?.estado === 'casado')));
}

function paginarOnus(onus, f) {
    const filtradas = filtrarOnus(onus, f).sort(ORDENS[f.ordem]);
    const paginas = Math.max(1, Math.ceil(filtradas.length / f.porPagina));
    const pagina = Math.min(f.pagina, paginas);
    const inicio = (pagina - 1) * f.porPagina;
    const pons = [...new Set(onus.map(ponDe))].sort((a, b) => {
        const [sa, pa] = a.split('/').map(Number);
        const [sb, pb] = b.split('/').map(Number);
        return sa - sb || pa - pb;
    });
    return {
        onus: filtradas.slice(inicio, inicio + f.porPagina),
        total: filtradas.length,
        total_geral: onus.length,
        pagina,
        paginas,
        por_pagina: f.porPagina,
        pons,
    };
}

module.exports = { lerFiltros, filtrarOnus, paginarOnus, faixaSinal, serialEtiqueta, casaPop, casaFora, POR_PAGINA_MAX, SINAL_OK, SINAL_CRITICO, SINAL_SATURADO };
