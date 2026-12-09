// services/efi/conciliacao.js
'use strict';

// =====================================================
// CONCILIACAO DOS CARNES EFI (plano carne-efi.md, fluxo 4)
//
// Sem rota publica nem webhook na v1: um timer pergunta a Efi
// (GET /v1/carnet/:id) quais parcelas foram pagas e da a baixa pela funcao
// comum (services/baixaService.js). Roda tambem antes de cada disparo de
// cobranca, pra ninguem ser cobrado no WhatsApp pelo que ja pagou na Efi.
//
// Garantias:
// - Cada parcela e aplicada numa TRANSACAO que rele o carne, pula se ja tem
//   `aplicada_em`, aplica a baixa e marca a parcela — tudo no mesmo commit.
//   Queda antes do commit: nada foi escrito, a proxima rodada aplica. Queda
//   depois: a parcela ja esta marcada, a proxima rodada pula. Duas rodadas ao
//   mesmo tempo: a transacao da segunda rele o carne e pula.
// - 'paid' (cliente pagou) e 'settled' (baixa manual nossa ecoando) sao
//   diferentes: 'settled' nunca sobrescreve a baixa manual que ja existe.
// - Parcela paga de carne 'substituido' vira alerta 'pago_em_dobro' (o carne
//   novo cobre a mesma competencia) — e a baixa e aplicada mesmo assim, pra o
//   cliente nao ser cobrado pelo que pagou.
// - Datas da Efi sao lidas como BRT explicitamente.
// - Chamadas a Efi em sequencia, com pausa entre elas (limite de requisicoes).
// =====================================================

const efiPadrao = require('./cliente');
const baixa = require('../baixaService');

const PAGINA = 200;
const PAUSA_MS = 400;
const ESPERA_LOCK_MS = 60000;
const STATUS_PAGO = new Set(['paid', 'settled']);
const STATUS_ENCERRADO = new Set(['canceled', 'refunded']);
const RE_COMPETENCIA = /^(\d{4})-(0[1-9]|1[0-2])$/;
const RE_CICLO = /^(0[1-9]|1[0-2])-(\d{4})$/;
const PARADA_SEM_RODADA_MS = 2 * 60 * 60 * 1000;
const PARADA_ATRASO_DIAS = 1;

let rodadaEmCurso = null;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Data/hora da Efi -> ISO. A Efi devolve hora local de Brasilia sem fuso
 * ('2026-12-10' ou '2026-12-10 14:33:00'): o fuso -03:00 e posto aqui, nunca
 * deixado pro `new Date` adivinhar (o container roda em UTC).
 */
function dataEfiParaISO(valor) {
    if (!valor) return null;
    const s = String(valor).trim();
    let m = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
    if (m) return new Date(`${m[1]}T12:00:00-03:00`).toISOString();
    m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(s);
    if (m) return new Date(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}-03:00`).toISOString();
    const d = new Date(s);   // ja traz fuso (Z ou +hh:mm)
    return /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
}

/** Ciclo 'MM-AAAA' da parcela: ciclo_id gravado, ou competencia 'AAAA-MM' convertida. */
function cicloDaParcela(p) {
    const doCiclo = RE_CICLO.test(String(p?.ciclo_id || '')) ? p.ciclo_id : null;
    const m = RE_COMPETENCIA.exec(String(p?.competencia || ''));
    const daCompetencia = m ? `${m[2]}-${m[1]}` : null;
    if (doCiclo && daCompetencia && doCiclo !== daCompetencia) return { erro: `ciclo_id ${doCiclo} != competencia ${p.competencia}` };
    const ciclo = doCiclo || daCompetencia;
    return ciclo ? { ciclo } : { erro: 'parcela sem ciclo_id/competencia' };
}

const chargeDe = (p) => (p?.chargeId ?? p?.charge_id ?? null);
const valorDe = (p) => (p?.valorCentavos ?? p?.valor_centavos ?? null);

function acharParcelaLocal(parcelas, remota) {
    const porCharge = parcelas.findIndex((p) => chargeDe(p) !== null && String(chargeDe(p)) === String(remota.chargeId));
    if (porCharge >= 0) return porCharge;
    // So cai pro numero da parcela quando a local nao tem charge gravado.
    return parcelas.findIndex((p) => chargeDe(p) === null && Number(p.parcela) === Number(remota.parcela));
}

/** Carne em que nada mais pode mudar: nao vale a chamada a Efi. */
function carneEncerrado(doc) {
    const parcelas = Array.isArray(doc.parcelas) ? doc.parcelas : [];
    if (!parcelas.length) return true;
    return parcelas.every((p) => p.aplicada_em || STATUS_ENCERRADO.has(p.status));
}

/** Status do carne: ausente conta como 'ativo' (o default do contrato). */
const statusCarne = (doc) => doc.status || 'ativo';

async function listarCarnes(db, cb) {
    let cursor = null;
    for (;;) {
        let q = db.collection('efi_carnes').orderBy('__name__').limit(PAGINA);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        for (const d of snap.docs) await cb(d.id, d.data());
        if (snap.size < PAGINA) break;
        cursor = snap.docs[snap.docs.length - 1].id;
    }
}

/**
 * Aplica UMA parcela paga, numa transacao. Devolve o resultado da baixa ou
 * { pulada } se outra rodada ja aplicou.
 */
async function aplicarParcela(db, carneId, remota, { agoraISO }) {
    const carneRef = db.collection('efi_carnes').doc(carneId);
    return db.runTransaction(async (tx) => {
        // Leituras de quem chama, ANTES das da baixa (a baixa escreve no fim).
        const snap = await tx.get(carneRef);
        if (!snap.exists) return { pulada: 'carne_sumiu' };
        const doc = snap.data();
        const parcelas = Array.isArray(doc.parcelas) ? doc.parcelas.map((p) => ({ ...p })) : [];
        const i = acharParcelaLocal(parcelas, remota);
        if (i < 0) return { erro: `parcela ${remota.parcela} (charge ${remota.chargeId}) nao existe no carne local` };
        const local = parcelas[i];
        if (local.aplicada_em) return { pulada: 'ja_aplicada' };

        const { ciclo, erro } = cicloDaParcela(local);
        if (erro) return { erro };

        const substituido = statusCarne(doc) === 'substituido';
        const alertaSubstRef = substituido
            ? db.collection('alertas_efi').doc(baixa.idAlertaDobro(doc.cliente_id, ciclo, 'efi_substituido', remota.chargeId))
            : null;
        const alertaSubstSnap = alertaSubstRef ? await tx.get(alertaSubstRef) : null;

        const settled = remota.status === 'settled';
        const valorCentavos = Number.isInteger(remota.valorPagoCentavos) ? remota.valorPagoCentavos
            : Number.isInteger(remota.valorCentavos) ? remota.valorCentavos
                : Number.isInteger(valorDe(local)) ? valorDe(local) : null;
        const pagoEm = dataEfiParaISO(remota.pagoEm) || agoraISO;

        const r = await baixa.aplicarPagamento(db, {
            clienteId: doc.cliente_id,
            cicloId: ciclo,
            origem: 'efi',
            forma: settled ? 'efi_baixa_manual' : 'efi_boleto',
            valorCentavos,
            pagoEm,
            referencia: String(remota.chargeId),
            liquidacaoPropria: settled,
            origemPagamento: settled ? 'efi_settled' : 'efi_paid',
            extrasHistorico: { efi_carnet_id: doc.carnet_id ?? null, efi_parcela: local.parcela ?? null },
            agoraISO,
        }, { tx });

        if (substituido && r.resultado !== 'dobro' && !alertaSubstSnap.exists) {
            tx.set(alertaSubstRef, {
                tipo: 'pago_em_dobro',
                cliente_id: doc.cliente_id,
                detalhe: {
                    motivo: 'parcela paga em carne substituido',
                    ciclo, carne: carneId, carnet_id: doc.carnet_id ?? null,
                    parcela: local.parcela ?? null, charge_id: remota.chargeId,
                    valor_centavos: valorCentavos, pago_em: pagoEm,
                },
                criado_em: agoraISO,
                resolvido: false,
            });
        }

        parcelas[i] = {
            ...local,
            status: remota.status,
            aplicada_em: agoraISO,
            pago_em: pagoEm,
            valor_pago_centavos: valorCentavos,
            origem_pagamento: settled ? 'efi_settled' : 'efi_paid',
            resultado_baixa: r.resultado,
        };
        tx.update(carneRef, { parcelas, conciliado_em: agoraISO });
        return { ...r, ciclo, substituido };
    });
}

/** Copia pro doc local o status que a Efi deu as parcelas ainda nao pagas. */
async function sincronizarStatus(db, carneId, remotas, agoraISO) {
    const carneRef = db.collection('efi_carnes').doc(carneId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(carneRef);
        if (!snap.exists) return;
        const parcelas = (snap.data().parcelas || []).map((p) => ({ ...p }));
        let mudou = false;
        for (const r of remotas) {
            if (STATUS_PAGO.has(r.status)) continue;      // pago so muda junto com a baixa
            const i = acharParcelaLocal(parcelas, r);
            if (i < 0 || parcelas[i].aplicada_em || parcelas[i].status === r.status) continue;
            // Cancelada por nos (cancelado_*) e a Efi ainda nao refletiu: so a Efi
            // dizendo 'canceled' substitui a marca (#55). Senao a parcela "reabre".
            if (String(parcelas[i].status || '').startsWith('cancelado') && r.status !== 'canceled') continue;
            parcelas[i].status = r.status;
            mudou = true;
        }
        if (mudou) tx.update(carneRef, { parcelas, conciliado_em: agoraISO });
    });
}

async function executar(db, deps) {
    const efi = deps.efi || efiPadrao;
    const pausa = deps.pausaMs ?? PAUSA_MS;
    const esperar = deps.dormir || dormir;
    const agoraISO = new Date(deps.agora ? deps.agora() : Date.now()).toISOString();

    const rel = { em: agoraISO, carnes: 0, consultados: 0, aplicadas: 0, ja_aplicadas: 0, dobro: 0, erros: 0, falhas: [] };
    let chamadas = 0;

    await listarCarnes(db, async (id, doc) => {
        // Todo status entra: parcela vencida de carne cancelado ainda e divida
        // que pode ser paga. O que ja nao pode mudar sai em carneEncerrado.
        if (statusCarne(doc) === 'ativo') rel.carnes++;
        if (carneEncerrado(doc) || !doc.carnet_id) return;

        if (chamadas++ > 0 && pausa > 0) await esperar(pausa);
        let remoto;
        try {
            remoto = await efi.consultarCarne(doc.carnet_id, deps.efiDeps);
            rel.consultados++;
        } catch (e) {
            rel.erros++;
            rel.falhas.push({ carne: id, erro: String(e?.codigo || e?.message || e).slice(0, 200) });
            return;
        }

        const remotas = Array.isArray(remoto?.parcelas) ? remoto.parcelas : [];
        for (const parcela of remotas) {
            if (!STATUS_PAGO.has(parcela.status)) continue;
            const local = (doc.parcelas || [])[acharParcelaLocal(doc.parcelas || [], parcela)];
            if (local?.aplicada_em) continue;
            try {
                const r = await aplicarParcela(db, id, parcela, { agoraISO });
                if (r.erro) { rel.erros++; rel.falhas.push({ carne: id, parcela: parcela.parcela, erro: r.erro }); continue; }
                if (r.pulada) continue;
                if (r.resultado === 'aplicado') rel.aplicadas++;
                else if (r.resultado === 'ja_aplicado') rel.ja_aplicadas++;
                else if (r.resultado === 'dobro') rel.dobro++;
                if (r.substituido && r.resultado !== 'dobro') rel.dobro++;
            } catch (e) {
                rel.erros++;
                rel.falhas.push({ carne: id, parcela: parcela.parcela, erro: String(e?.message || e).slice(0, 200) });
            }
        }
        await sincronizarStatus(db, id, remotas, agoraISO)
            .catch((e) => { rel.erros++; rel.falhas.push({ carne: id, erro: `status: ${e.message}`.slice(0, 200) }); });
    });

    // `ultima_em` so anda quando a Efi respondeu (ou nao havia o que perguntar):
    // rodada em que TODA consulta falhou nao conta como conferencia.
    const conferiu = rel.consultados > 0 || chamadas === 0;
    const registro = {
        tentativa_em: agoraISO,
        carnes: rel.carnes,
        consultados: rel.consultados,
        aplicadas: rel.aplicadas,
        dobro: rel.dobro,
        erros: rel.erros,
        falhas: rel.falhas.slice(0, 20),
    };
    if (conferiu) registro.ultima_em = agoraISO;
    await db.collection('config').doc('efi_conciliacao').set(registro, { merge: true })
        .catch((e) => console.error('⚠️ conciliacao Efi: nao gravei config/efi_conciliacao:', e.message));

    if (rel.aplicadas || rel.dobro || rel.erros) {
        console.log(`💳 Conciliacao Efi: ${rel.consultados}/${chamadas} carne(s) lidos, ${rel.aplicadas} baixa(s), ` +
            `${rel.dobro} pago(s) em dobro, ${rel.erros} erro(s)`);
    }
    return rel;
}

/**
 * A conciliacao pre-cobranca NAO confirmou o estado dos carnes? (falhou/lancou,
 * foi pulada, estourou a espera ou a rodada em curso deu erro). Nesse caso quem
 * tem carne Efi nao pode ser cobrado: pode ja ter pago. `r` e o retorno de
 * conciliar() ou `null` quando ela lancou excecao.
 */
function conciliacaoNaoConfirmou(r) {
    if (!r) return true;
    return Boolean(r.pulada || r.esperaEstourou || r.erroNaRodada);
}

/**
 * Roda a conciliacao uma vez. Efi desligada = nao faz nada. Rodada em curso:
 * espera por ela (ate 60 s) e devolve o resultado dela, como o sync do SGP.
 *
 * deps: { efi, env, efiDeps, pausaMs, dormir, agora }
 */
async function conciliar(db, deps = {}) {
    const efi = deps.efi || efiPadrao;
    const env = deps.env || process.env;
    if (!efi.habilitada(env)) return { pulada: 'efi_desligada' };
    if (efi.configCompleta && !efi.configCompleta(env)) return { pulada: 'efi_sem_configuracao' };

    if (rodadaEmCurso) {
        const espera = new Promise((r) => setTimeout(() => r({ esperaEstourou: true }), ESPERA_LOCK_MS).unref?.());
        const r = await Promise.race([rodadaEmCurso.catch(() => ({ erroNaRodada: true })), espera]);
        return r?.esperaEstourou ? { esperaEstourou: true } : { ...r, reaproveitado: true };
    }
    rodadaEmCurso = executar(db, deps);
    try {
        return await rodadaEmCurso;
    } finally {
        rodadaEmCurso = null;
    }
}

/**
 * Alerta 'conciliacao_parada': ha parcela vencida ha mais de 1 dia sem baixa e
 * a ultima conferencia com a Efi tem mais de 2 h. Um alerta aberto por vez.
 */
async function verificarParada(db, deps = {}) {
    const efi = deps.efi || efiPadrao;
    const env = deps.env || process.env;
    if (!efi.habilitada(env)) return { pulada: 'efi_desligada' };

    const agora = deps.agora ? deps.agora() : Date.now();
    const cfg = await db.collection('config').doc('efi_conciliacao').get();
    const ultima = cfg.exists ? new Date(cfg.data().ultima_em || 0).getTime() : 0;
    if (Number.isFinite(ultima) && agora - ultima <= PARADA_SEM_RODADA_MS) return { parada: false };

    const limite = baixa.hojeBRT(agora - PARADA_ATRASO_DIAS * 24 * 60 * 60 * 1000);
    let atrasada = null;
    await listarCarnes(db, async (id, doc) => {
        if (atrasada || statusCarne(doc) !== 'ativo') return;
        const p = (doc.parcelas || []).find((x) => !x.aplicada_em && !STATUS_PAGO.has(x.status)
            && !STATUS_ENCERRADO.has(x.status) && x.vencimento && String(x.vencimento) < limite);
        if (p) atrasada = { carne: id, cliente_id: doc.cliente_id ?? null, parcela: p.parcela ?? null, vencimento: p.vencimento };
    });
    if (!atrasada) return { parada: false };

    const aberto = await db.collection('alertas_efi')
        .where('tipo', '==', 'conciliacao_parada')
        .where('resolvido', '==', false)
        .limit(1).get();
    if (!aberto.empty) return { parada: true, alertaNovo: false };

    await db.collection('alertas_efi').add({
        tipo: 'conciliacao_parada',
        cliente_id: atrasada.cliente_id,
        detalhe: {
            ultima_em: cfg.exists ? (cfg.data().ultima_em || null) : null,
            exemplo: atrasada,
        },
        criado_em: new Date(agora).toISOString(),
        resolvido: false,
    });
    console.error('⚠️ Conciliacao Efi parada: parcela vencida sem conferencia ha mais de 2 h');
    return { parada: true, alertaNovo: true };
}

async function lerStatus(db) {
    const [cfg, abertos] = await Promise.all([
        db.collection('config').doc('efi_conciliacao').get(),
        db.collection('alertas_efi').where('resolvido', '==', false).limit(50).get(),
    ]);
    return {
        conciliacao: cfg.exists ? cfg.data() : null,
        alertas_abertos: abertos.size,
        alertas_abertos_teto: abertos.size >= 50,
    };
}

module.exports = {
    conciliacaoNaoConfirmou,
    conciliar, verificarParada, lerStatus,
    dataEfiParaISO, cicloDaParcela,
    estaRodando: () => Boolean(rodadaEmCurso),
};
