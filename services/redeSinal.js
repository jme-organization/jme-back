// services/redeSinal.js
// =====================================================
// Sinal das ONUs 2x por dia (11:00 e 23:00 BRT). SO LEITURA.
//
// Fonte: `/api/fttx/onu/list/` do SGP (`fttxService.listarOnus({ fresco:true })`),
// que ja traz `info_rx`, `info_tx`, `info_olt_rx` das ~414 ONUs numa chamada.
// NAO depende de `OLT_ENABLED`: a leitura direta da OLT, quando ligada, vira
// fonte alternativa do mesmo documento (`fonte:'olt'`), sem mudar o formato.
//
// Reserva do turno por transacao (`config/rede_sinal_turno`), mesmo desenho do
// `reservarRodadaDoDia` do espelho: dois timers ou um deploy nao geram 2 coletas.
//
// Classificacao (GPON classe B+): critico rx < -27 ou rx > -8 dBm; atencao
// -27 <= rx < -25; degradou se caiu >= 3 dB contra a mediana das ultimas 7
// coletas. Sem `info_rx` conta em `sem_sinal`, nunca em critico.
// =====================================================
'use strict';

const { diaBRT } = require('./sgpEspelho');

const LIMITES = { critico_min: -27, critico_max: -8, atencao_min: -25, degradou_db: 3 };
const TURNOS = [11, 23];
const HISTORICO_MEDIANA = 7;
const COL_HIST = 'onu_sinal_hist';
const DOC_TURNO = 'rede_sinal_turno';
const HORA = 60 * 60 * 1000;

function numeroDbm(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** 'critico' | 'degradou' | 'atencao' | 'ok' | 'sem_sinal' (do pior pro melhor). */
function classificar(rx, mediana = null) {
    if (rx === null || rx === undefined) return 'sem_sinal';
    if (rx < LIMITES.critico_min || rx > LIMITES.critico_max) return 'critico';
    if (mediana !== null && mediana !== undefined && mediana - rx >= LIMITES.degradou_db) return 'degradou';
    if (rx < LIMITES.atencao_min) return 'atencao';
    return 'ok';
}

function mediana(valores) {
    const v = valores.filter((x) => typeof x === 'number').sort((a, b) => a - b);
    if (!v.length) return null;
    const m = Math.floor(v.length / 2);
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// ─────────────────────────────────────────────────────
// Turnos (BRT)
// ─────────────────────────────────────────────────────

const idTurno = (dia, h) => `${dia}_${h}`;

function diaAnterior(dia) {
    const d = new Date(`${dia}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().split('T')[0];
}

/** O turno mais recente que ja comecou em `agoraMs`. */
function turnoAtual(agoraMs = Date.now()) {
    const dia = diaBRT(agoraMs);
    const h = new Date(agoraMs - 3 * HORA).getUTCHours();
    if (h >= 23) return idTurno(dia, 23);
    if (h >= 11) return idTurno(dia, 11);
    return idTurno(diaAnterior(dia), 23);
}

/** Os `n` turnos anteriores a `id` (mais recente primeiro). */
function turnosAnteriores(id, n) {
    const saida = [];
    let [dia, h] = id.split('_');
    for (let i = 0; i < n; i++) {
        if (h === '23') h = '11';
        else { dia = diaAnterior(dia); h = '23'; }
        saida.push(idTurno(dia, h));
    }
    return saida;
}

function msAteProximoTurno(agoraMs = Date.now()) {
    const agoraBR = new Date(agoraMs - 3 * HORA);
    for (const h of TURNOS) {
        const alvo = new Date(agoraBR);
        alvo.setUTCHours(h, 0, 0, 0);
        if (alvo > agoraBR) return alvo.getTime() - agoraBR.getTime();
    }
    const alvo = new Date(agoraBR);
    alvo.setUTCDate(alvo.getUTCDate() + 1);
    alvo.setUTCHours(TURNOS[0], 0, 0, 0);
    return alvo.getTime() - agoraBR.getTime();
}

// ─────────────────────────────────────────────────────
// Reserva e coleta
// ─────────────────────────────────────────────────────

async function reservarTurno(db, id, agoraMs) {
    const ref = db.collection('config').doc(DOC_TURNO);
    try {
        return await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            if (doc.exists && doc.data().turno === id) return false;
            t.set(ref, { turno: id, reservado_em: new Date(agoraMs).toISOString() }, { merge: true });
            return true;
        });
    } catch (e) {
        console.error('⚠️ sinal ONU: nao consegui reservar o turno —', e.message);
        return false;
    }
}

const chaveSerial = (o) => {
    const s = String(o?.phy_addr ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (s) return s;
    const id = String(o?.id ?? '').trim().replace(/[^A-Za-z0-9]/g, '');
    return id ? `id_${id}` : null;
};

/**
 * Uma coleta. deps: listarOnus (padrao fttxService), obterMapa (login -> { pop }),
 * agora (ms), fonte ('sgp'|'olt'). Devolve o resumo ou { pulada } / { erro }.
 */
async function coletarSinal(db, deps = {}) {
    const agoraMs = deps.agora ?? Date.now();
    const listarOnus = deps.listarOnus || ((o) => require('./fttxService').listarOnus(o));
    const id = turnoAtual(agoraMs);

    if (!await reservarTurno(db, id, agoraMs)) return { pulada: 'ja_reservada', turno: id };

    let lista = null;
    try {
        const r = await listarOnus({ fresco: true });
        lista = Array.isArray(r?.onus) ? r.onus : null;
    } catch (_) { lista = null; }
    if (!lista) {
        console.error('⚠️ sinal ONU: SGP nao devolveu a lista de ONUs — turno sem coleta');
        return { erro: 'sgp_indisponivel', turno: id };
    }

    let mapa = null;
    try { mapa = deps.obterMapa ? await deps.obterMapa() : null; } catch (_) { mapa = null; }

    // Historico pra mediana: as 7 coletas anteriores, por id (7 leituras).
    const anteriores = [];
    for (const t of turnosAnteriores(id, HISTORICO_MEDIANA)) {
        try {
            const d = await db.collection(COL_HIST).doc(t).get();
            if (d.exists) anteriores.push(d.data()?.onus || {});
        } catch (_) {}
    }

    const onus = {};
    const resumo = { criticas: 0, atencao: 0, degradadas: 0, sem_sinal: 0, criticas_por_pop: {} };
    const degradou = [];
    for (const o of lista) {
        const serial = chaveSerial(o);
        if (!serial || onus[serial]) continue;
        const rx = numeroDbm(o.info_rx);
        const login = typeof o.login === 'string' && o.login.trim() ? o.login.trim().toLowerCase() : null;
        const partes = [o.olt_name, o.slot, o.pon].filter((v) => v !== null && v !== undefined && v !== '');
        const pon = partes.length ? partes.join('/') : null;
        const pop = (login && mapa?.get(login)?.pop) || null;
        onus[serial] = [rx, numeroDbm(o.info_tx), numeroDbm(o.info_olt_rx), login, pon, pop];

        const med = mediana(anteriores.map((h) => (Array.isArray(h[serial]) ? h[serial][0] : null)));
        const nivel = classificar(rx, med);
        if (nivel === 'sem_sinal') resumo.sem_sinal++;
        else if (nivel === 'critico') {
            resumo.criticas++;
            const p = pop || 'nao_identificado';
            resumo.criticas_por_pop[p] = (resumo.criticas_por_pop[p] || 0) + 1;
        } else if (nivel === 'degradou') { resumo.degradadas++; degradou.push(serial); }
        else if (nivel === 'atencao') resumo.atencao++;
    }

    const coletadoEm = new Date(agoraMs).toISOString();
    const [dia, turno] = id.split('_');
    await db.collection(COL_HIST).doc(id).set({
        dia, turno: Number(turno), coletado_em: coletadoEm, fonte: deps.fonte || 'sgp',
        onus, total: Object.keys(onus).length,
        criticas: resumo.criticas, atencao: resumo.atencao, degradadas: resumo.degradadas,
        sem_sinal: resumo.sem_sinal, degradou,
    });
    await db.collection('config').doc(DOC_TURNO).set({
        ultimo: id, coletado_em: coletadoEm, criticas: resumo.criticas,
        criticas_por_pop: resumo.criticas_por_pop, sem_sinal: resumo.sem_sinal,
    }, { merge: true });
    console.log(`📡 Sinal ONU (${id}): ${Object.keys(onus).length} ONUs, ${resumo.criticas} critica(s), ${resumo.sem_sinal} sem sinal`);
    return { turno: id, total: Object.keys(onus).length, ...resumo };
}

module.exports = {
    LIMITES,
    TURNOS,
    COL_HIST,
    DOC_TURNO,
    classificar,
    mediana,
    numeroDbm,
    turnoAtual,
    turnosAnteriores,
    msAteProximoTurno,
    reservarTurno,
    coletarSinal,
};
