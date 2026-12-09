// services/cadastro/recalcularValores.js
// =====================================================
// Fatia A4, revisao do PR #81, item 2: desconto/acrescimo temporario e isencao
// mudam o valor do contrato de um mes para outro. A edicao grava em
// `cad_contratos.valores_recalcular_em` a proxima competencia em que o valor
// muda; este job (diario, 04:00 BRT, dia reservado no Firestore como o espelho)
// pega os contratos vencidos, recalcula `valorDoContrato` e leva o valor efetivo
// para a lista de cobranca — so no registro que segue o contrato, sem ligacao em
// revisao e sem carne Efi ativo (o carne e quem cobra; isso vira alerta). O
// marcador anda para a proxima mudanca. Nunca mexe no status nem no SGP.
// =====================================================
'use strict';

const M = require('./modelo');
const V = require('./valores');
const { getCicloCobranca, getCicloStatusParaCliente } = require('../statusService');

const LIMITE = 200;
const COL_CONFIG = 'config';
const DOC_RESERVA = 'cad_valores_rodada';
const HORA_BRT = { h: 4, m: 0 };

const diaBRT = (ms) => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);
const alertaPadrao = (evento, texto) => require('../alertaService').notificar(evento, texto);

function msAteProximaRodada(agoraMs = Date.now()) {
    const br = new Date(agoraMs - 3 * 3600000);
    const alvo = new Date(br);
    alvo.setUTCHours(HORA_BRT.h, HORA_BRT.m, 0, 0);
    if (alvo <= br) alvo.setUTCDate(alvo.getUTCDate() + 1);
    return alvo.getTime() - br.getTime();
}

/** Reserva o dia numa transacao: deploy/reinicio no mesmo dia nao roda de novo. */
async function reservarRodadaDoDia(db, agoraMs = Date.now()) {
    const hoje = diaBRT(agoraMs);
    const ref = db.collection(COL_CONFIG).doc(DOC_RESERVA);
    try {
        return await db.runTransaction(async (t) => {
            const d = await t.get(ref);
            if (d.exists && d.data()?.dia === hoje) return false;
            t.set(ref, { dia: hoje, reservado_em: new Date(agoraMs).toISOString() }, { merge: true });
            return true;
        });
    } catch (e) {
        console.error('⚠️ valores do cadastro: nao consegui reservar a rodada do dia —', e.message);
        return false;
    }
}

// Revisao 2 do PR #81, item 8: o mes-alvo sai do calendario de cobranca com
// antecedencia (o ciclo do LEMBRETE daqui a 2 dias), para a lista ja ter o valor
// do mes quando o lembrete sair.
const ANTECEDENCIA_MS = 2 * 86400000;
const COL_ALERTAS = 'alertas_cadastro';

const cobDoContrato = async (tx, db, k, contratoId) => {
    const cobId = k.cobranca_cliente_id && M.ID_SEGURO.test(String(k.cobranca_cliente_id)) ? String(k.cobranca_cliente_id) : null;
    if (!cobId) return { cobId: null };
    if (k.cobranca_ligacao_em_revisao) return { cobId, motivo: 'ligacao_cobranca_em_revisao' };
    const ref = db.collection(M.COLECOES.cobranca).doc(cobId);
    const d = await tx.get(ref);
    if (!d.exists) return { cobId, motivo: 'registro_nao_existe' };
    const cob = d.data() || {};
    if (cob.contrato_id && String(cob.contrato_id) !== String(contratoId)) return { cobId, motivo: 'cobranca_de_outro_contrato' };
    return { cobId, ref, cob };
};

/**
 * Revisao 2 do PR #81, item 9: o alerta de contrato pulado fica gravado (um doc
 * por contrato + mes + motivo) na MESMA transacao que anda o marcador. Le antes;
 * devolve a funcao que grava e se o alerta e novo.
 */
async function prepararAlerta(tx, db, { tipo, contratoId, comp, motivo, extra, iso }) {
    const ref = db.collection(COL_ALERTAS).doc(`${tipo}-${contratoId}-${comp}`.replace(/[^A-Za-z0-9_-]/g, '_'));
    const ja = await tx.get(ref);
    return {
        novo: !ja.exists,
        gravar: () => tx.set(ref, { tipo, contrato_id: String(contratoId), competencia: comp, motivo, ...extra, ...(ja.exists ? { visto_de_novo_em: iso } : { criado_em: iso, resolvido: false }) }, { merge: true }),
    };
}

/** Uma rodada: valores (lista de cobranca) e status das isencoes totais. */
async function rodar(db, { agora = () => Date.now(), alertar = alertaPadrao } = {}) {
    const ms = agora();
    const iso = new Date(ms).toISOString();
    const rel = { lidos: 0, atualizados: [], sem_mudanca: 0, ainda_nao: 0, alertas: [], status: [], erros: 0 };
    const novos = [];

    // 1. Valor do mes na lista.
    const tetoValor = diaBRT(ms + ANTECEDENCIA_MS).slice(0, 7);
    const snapV = await db.collection(M.COLECOES.contratos).where('valores_recalcular_em', '<=', tetoValor).limit(LIMITE).get();
    rel.lidos += snapV.docs.length;
    for (const doc of snapV.docs) {
        const ref = db.collection(M.COLECOES.contratos).doc(doc.id);
        try {
            const r = await db.runTransaction(async (tx) => {
                const kd = await tx.get(ref);
                if (!kd.exists) return { pulado: 'sumiu' };
                const k = kd.data() || {};
                const c = k.status === 'cancelado' ? { cobId: null } : await cobDoContrato(tx, db, k, doc.id);
                const dia = parseInt(c.cob?.dia_vencimento ?? k.vencimento_dia, 10) || 10;
                const comp = V.competenciaDoCiclo(getCicloCobranca(dia, 'lembrete', new Date(ms + ANTECEDENCIA_MS)).docId);
                if (!k.valores_recalcular_em || k.valores_recalcular_em > comp) return { pulado: 'ainda_nao' };
                const efetivo = V.valorDoContrato(k, comp).efetivo_centavos;
                let motivo = c.motivo || null;
                if (c.ref) {
                    const carnes = await tx.get(db.collection('efi_carnes').where('cliente_id', '==', c.cobId).where('status', '==', 'ativo').limit(1));
                    if (!carnes.empty) motivo = 'carne_ativo';
                }
                const alerta = motivo ? await prepararAlerta(tx, db, { tipo: 'valores', contratoId: doc.id, comp, motivo, extra: { cliente_id: c.cobId, valor_centavos: efetivo }, iso }) : null;
                tx.update(ref, { valores_recalcular_em: V.proximaMudanca(k, comp), valores_recalculado_em: iso });
                const muda = !motivo && c.ref && Number.isInteger(efetivo) && c.cob.valor_centavos !== efetivo;
                if (muda) tx.update(c.ref, { valor_centavos: efetivo, atualizado_em: iso });
                if (alerta) alerta.gravar();
                return { comp, efetivo, motivo, novo: alerta?.novo, cobranca_cliente_id: c.cobId, mudou: Boolean(muda) };
            });
            if (r.pulado === 'ainda_nao') { rel.ainda_nao += 1; continue; }
            if (r.pulado) continue;
            if (r.mudou) rel.atualizados.push({ contrato_id: doc.id, cliente_id: r.cobranca_cliente_id, valor_centavos: r.efetivo, competencia: r.comp });
            else rel.sem_mudanca += 1;
            if (r.motivo) {
                const a = { contrato_id: doc.id, cliente_id: r.cobranca_cliente_id, motivo: r.motivo, valor_centavos: r.efetivo, competencia: r.comp };
                rel.alertas.push(a);
                if (r.novo) novos.push(`contrato ${a.contrato_id}: ${a.motivo} (valor de ${a.competencia}: ${V.reais(a.valor_centavos)})`);
            }
        } catch (e) {
            rel.erros += 1;
            console.error(`⚠️ valores do cadastro: contrato ${doc.id} nao recalculado —`, e.message);
        }
    }

    // 2. Revisao 2 do PR #81, item 4: status do ciclo ATUAL (de status) da lista
    // segue as marcas da isencao total (status + historico juntos).
    const tetoStatus = diaBRT(ms).slice(0, 7);
    const snapS = await db.collection(M.COLECOES.contratos).where('isencao_status_em', '<=', tetoStatus).limit(LIMITE).get();
    rel.lidos += snapS.docs.length;
    for (const doc of snapS.docs) {
        const ref = db.collection(M.COLECOES.contratos).doc(doc.id);
        try {
            const r = await db.runTransaction(async (tx) => {
                const kd = await tx.get(ref);
                if (!kd.exists) return { pulado: 'sumiu' };
                const k = kd.data() || {};
                const c = await cobDoContrato(tx, db, k, doc.id);
                if (!c.ref) {
                    if (!c.motivo) { tx.update(ref, { isencao_status_em: null }); return { pulado: 'sem_lista' }; }
                    // Sem poder mexer: alerta gravado; o marcador fica (tenta de novo amanha).
                    const alerta = await prepararAlerta(tx, db, { tipo: 'isencao_status', contratoId: doc.id, comp: k.isencao_status_em, motivo: c.motivo, extra: { cliente_id: c.cobId }, iso });
                    alerta.gravar();
                    return { motivo: c.motivo, novo: alerta.novo, comp: k.isencao_status_em, cobranca_cliente_id: c.cobId };
                }
                const comp = V.competenciaDoCiclo(getCicloStatusParaCliente(c.cob, new Date(ms)).docId);
                if (k.isencao_status_em > comp) return { pulado: 'ainda_nao' };
                const h = await tx.get(c.ref.collection('historico_pagamentos').doc(V.docIdDaCompetencia(comp)));
                const reg = h.exists ? h.data() || {} : null;
                const nossa = reg && reg.status === 'isento' && reg.origem === 'isencao_contrato' && String(reg.contrato_id) === doc.id;
                const st = c.cob.status;
                let novo = null;
                if (nossa && ['pendente', 'promessa'].includes(st)) novo = 'isento';
                else if (st === 'isento' && !(reg && ['pago', 'isento'].includes(reg.status))) novo = 'pendente';
                else if (st === 'isento' && reg?.status === 'pago') novo = 'pago';
                tx.update(ref, { isencao_status_em: V.proximoMarcoIsencao(k.isencao, comp), isencao_status_conferido_em: iso });
                if (novo) tx.update(c.ref, { status: novo, atualizado_em: iso });
                return { status: novo, de: st, comp, cobranca_cliente_id: c.cobId };
            });
            if (r.pulado === 'ainda_nao') { rel.ainda_nao += 1; continue; }
            if (r.pulado) continue;
            if (r.status) rel.status.push({ contrato_id: doc.id, cliente_id: r.cobranca_cliente_id, de: r.de, para: r.status, competencia: r.comp });
            if (r.motivo) {
                rel.alertas.push({ contrato_id: doc.id, cliente_id: r.cobranca_cliente_id, motivo: r.motivo, competencia: r.comp, tipo: 'isencao_status' });
                if (r.novo) novos.push(`contrato ${doc.id}: status da isencao nao acertado (${r.motivo})`);
            }
        } catch (e) {
            rel.erros += 1;
            console.error(`⚠️ isencao do cadastro: contrato ${doc.id} nao conferido —`, e.message);
        }
    }

    if (novos.length) {
        try { await alertar('valores_contrato', `Valor/isencao do contrato mudou no mes e a lista de cobranca NAO foi atualizada:\n${novos.slice(0, 20).join('\n')}`); } catch (e) { console.error('⚠️ valores do cadastro: alerta nao enviado —', e.message); }
    }
    rel.concluida_em = new Date(agora()).toISOString();
    try { await db.collection(COL_CONFIG).doc(DOC_RESERVA).set({ ultima: rel }, { merge: true }); } catch (_) { /* relatorio nunca derruba */ }
    console.log(`💲 Valores do cadastro: ${rel.atualizados.length} valor(es), ${rel.status.length} status, ${rel.alertas.length} alerta(s), ${rel.erros} erro(s)`);
    return rel;
}

/** O que o timer chama: so com o cadastro proprio ligado; reserva o dia e roda. */
async function rodarDoTimer(db, opcoes = {}) {
    if (!M.cadastroLigado()) return { pulada: 'cadastro_desligado' };
    if (!await reservarRodadaDoDia(db, opcoes.agora ? opcoes.agora() : Date.now())) return { pulada: 'ja_reservada' };
    return rodar(db, opcoes);
}

module.exports = { rodar, rodarDoTimer, reservarRodadaDoDia, msAteProximaRodada, LIMITE, COL_ALERTAS };
