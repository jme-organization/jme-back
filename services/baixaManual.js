// services/baixaManual.js
'use strict';

// =====================================================
// BAIXA MANUAL (painel) + LIQUIDACAO DA PARCELA NA EFI (issue #47)
//
// As tres rotas de baixa manual (pagar, promessa paga, retroativa) escrevem o
// pagamento pela MESMA funcao das outras origens (baixaService.aplicarPagamento,
// origem 'manual'). Este modulo guarda o que e comum a elas e a parte da Efi:
//
// - A Efi so entra quando o painel manda `efi_parcela: { carne_id, parcela }`.
//   A parcela NUNCA e deduzida do mes: baixa sem `efi_parcela` nao chama a Efi.
// - A baixa do painel vem primeiro e nunca e desfeita por falha da Efi: o
//   dinheiro entrou. Falha vira alerta ('baixa_pendente_efi' / 'pago_em_dobro').
// - So parcela liquidada na Efi com sucesso e marcada `aplicada_em`: o eco
//   'settled' da conciliacao passa por cima dela. Parcela NAO liquidada fica
//   aberta de proposito — se o cliente pagar o boleto depois, a conciliacao
//   enxerga 'paid' e acusa o pagamento em dobro, em vez de engolir calada.
// =====================================================

const baixa = require('./baixaService');
const { cicloDaParcela } = require('./efi/conciliacao');
const { estaCancelado } = require('./statusService');

const RE_CICLO = /^(0[1-9]|1[0-2])-(\d{4})$/;
const STATUS_PARCELA_FECHADA = new Set(['paid', 'settled', 'canceled', 'refunded']);

class ErroBaixaManual extends Error {
    constructor(status, corpo) {
        super(corpo.erro);
        this.name = 'ErroBaixaManual';
        this.status = status;
        this.corpo = corpo;
    }
}

const idSeguro = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);

/**
 * Valor do plano em reais pelo texto do plano (o heuristico que a baixa manual
 * sempre usou pro caixa do dia). null se nao der pra saber.
 */
function valorPlanoReais(cliente) {
    const planoTxt = cliente?.plano || '';
    const lower = planoTxt.toLowerCase();
    const casa = planoTxt.match(/R\$\s*(\d+)/i);
    let valor = casa ? parseInt(casa[1], 10) : null;
    if (valor === null) {
        if (lower.includes('iptv') || lower.includes('70')) valor = 70;
        else if (lower.includes('200') || lower.includes('fibra')) valor = 60;
        else if (lower.includes('50') || lower.includes('cabo')) valor = 50;
    }
    return valor;
}

/** Parcela aberta (ainda nao paga/cancelada/aplicada) de um doc de carne. */
function parcelaAberta(p) {
    // cancelado_* = cancelada por nos (troca/cancelamento), fechada mesmo antes da Efi refletir.
    return !p.aplicada_em && !STATUS_PARCELA_FECHADA.has(p.status) && !String(p.status || '').startsWith('cancelado');
}

/**
 * Confere o `efi_parcela` do corpo: o carne e deste cliente e a parcela e do
 * ciclo que esta sendo pago. Lanca ErroBaixaManual (400/409) se nao confere.
 * Nao escreve nada.
 */
async function conferirParcela(db, { clienteId, cicloId, efiParcela }) {
    const carneId = efiParcela && typeof efiParcela.carne_id === 'string' ? efiParcela.carne_id.trim() : '';
    const numero = Number(efiParcela?.parcela);
    if (!carneId || carneId.includes('/') || !Number.isInteger(numero) || numero < 1) {
        throw new ErroBaixaManual(400, { erro: 'efi_parcela invalido: esperado { carne_id, parcela }' });
    }
    const naoConfere = (motivo) => new ErroBaixaManual(409, {
        erro: 'parcela_nao_confere',
        mensagem: `A parcela informada nao confere com o pagamento: ${motivo}`,
    });
    if (!clienteId) throw naoConfere('cliente nao identificado');

    const snap = await db.collection('efi_carnes').doc(carneId).get();
    if (!snap.exists) throw naoConfere('carne nao encontrado');
    const carne = snap.data();
    if (carne.cliente_id !== clienteId) throw naoConfere('o carne e de outro cliente');

    const parcelas = Array.isArray(carne.parcelas) ? carne.parcelas : [];
    const local = parcelas.find((p) => Number(p.parcela) === numero);
    if (!local) throw naoConfere(`o carne nao tem a parcela ${numero}`);
    const { ciclo } = cicloDaParcela(local);
    if (ciclo !== cicloId) throw naoConfere(`a parcela ${numero} e do ciclo ${ciclo || 'desconhecido'}, nao de ${cicloId}`);
    if (local.status === 'canceled' || local.status === 'refunded') throw naoConfere(`a parcela ${numero} esta ${local.status}`);

    return {
        carneId,
        carnetId: carne.carnet_id ?? null,
        parcela: numero,
        chargeId: local.charge_id ?? local.chargeId ?? null,
        valorCentavos: Number.isInteger(local.valor_centavos) ? local.valor_centavos : null,
        jaLiquidada: Boolean(local.liquidada_na_efi_em),
    };
}

/** Aplica a baixa do painel pela funcao comum. */
function aplicar(db, p) {
    if (!RE_CICLO.test(String(p.cicloId))) throw new ErroBaixaManual(400, { erro: 'ciclo invalido, esperado MM-AAAA' });
    return baixa.aplicarPagamento(db, {
        clienteId: p.clienteId,
        cicloId: p.cicloId,
        origem: 'manual',
        forma: p.forma,
        valorCentavos: p.valorCentavos ?? null,
        pagoEm: p.pagoEm || new Date().toISOString(),
        referencia: p.referencia,
        ehCicloStatus: p.ehCicloStatus,
        forcarStatus: p.forcarStatus,
        gravarCaixa: p.gravarCaixa,
        fecharPromessas: p.fecharPromessas,
        alertarDobro: p.alertarDobro,
    });
}

/**
 * Promessa paga sobre um ciclo que ja estava quitado (pago/isento): o historico
 * ja diz quitado, entao so o status do cliente sai de 'promessa' para 'pago' —
 * na mesma transacao que confere o historico (status + historico juntos).
 * O registro existente nao e sobrescrito (forma/data do pagamento real ficam).
 * @returns {Promise<boolean>} true se mudou o status
 */
function tirarDePromessaSeQuitado(db, { clienteId, cicloId, agoraISO = new Date().toISOString() }) {
    return marcarPagoSeQuitado(db, { clienteId, cicloId, agoraISO, soDe: 'promessa' });
}

/**
 * Status 'pago' quando o historico do ciclo ja esta quitado e o cliente nao esta
 * 'pago' (`soDe`: so a partir deste status). Mesma transacao confere o historico;
 * o registro existente nunca e sobrescrito.
 */
function marcarPagoSeQuitado(db, { clienteId, cicloId, agoraISO = new Date().toISOString(), soDe = null }) {
    const clienteRef = db.collection('clientes').doc(clienteId);
    const histRef = clienteRef.collection('historico_pagamentos').doc(cicloId);
    return db.runTransaction(async (tx) => {
        const cSnap = await tx.get(clienteRef);
        const hSnap = await tx.get(histRef);
        if (!cSnap.exists) return false;
        const st = cSnap.data().status;
        // Cancelado nao sai de 'cancelado' por baixa (decisao de 08/12/2026).
        if (st === 'pago' || estaCancelado(st) || (soDe && st !== soDe)) return false;
        const h = hSnap.exists ? hSnap.data() : null;
        if (!h || !['pago', 'isento'].includes(h.status)) return false;
        tx.update(clienteRef, { status: 'pago', atualizado_em: agoraISO });
        return true;
    });
}

/**
 * Liquida a parcela na Efi e marca o doc local. Nunca lanca: qualquer falha da
 * Efi vira alerta e `{ liquidada:false, motivo }`; a baixa do painel fica.
 */
async function liquidarParcelaNaEfi(db, efi, { clienteId, cicloId, conf, agoraISO = new Date().toISOString() }) {
    if (conf.jaLiquidada) return { liquidada: true, ja_liquidada: true };

    try {
        await efi.liquidarParcela(conf.carnetId, conf.parcela);
    } catch (e) {
        const motivo = String(e?.codigo || 'erro_efi').slice(0, 80);
        try {
            if (e?.codigo === 'ja_pago') {
                // Mesmo id que a conciliacao usaria pra esta cobranca: um alerta so.
                await db.collection('alertas_efi')
                    .doc(baixa.idAlertaDobro(clienteId, cicloId, 'efi', conf.chargeId ?? `${conf.carneId}_${conf.parcela}`))
                    .set({
                        tipo: 'pago_em_dobro',
                        cliente_id: clienteId,
                        detalhe: {
                            motivo: 'baixa manual no painel de parcela que a Efi ja tinha como paga',
                            ciclo: cicloId, carne_id: conf.carneId, parcela: conf.parcela,
                            charge_id: conf.chargeId, novo_por: 'manual',
                        },
                        criado_em: agoraISO,
                        resolvido: false,
                    });
            } else {
                await db.collection('alertas_efi')
                    .doc(idSeguro(`baixa_pendente_efi_${conf.carneId}_${conf.parcela}`))
                    .set({
                        tipo: 'baixa_pendente_efi',
                        cliente_id: clienteId,
                        carne_id: conf.carneId,
                        parcela: conf.parcela,
                        detalhe: { ciclo: cicloId, motivo, mensagem: String(e?.message || '').slice(0, 200) },
                        criado_em: agoraISO,
                        resolvido: false,
                    });
            }
        } catch (ea) {
            console.error('⚠️ baixa manual: alerta Efi nao gravado:', ea.message);
        }
        return { liquidada: false, motivo };
    }

    // Efi aceitou. Marca a parcela (conciliacao pula por `aplicada_em`) e o
    // historico (reverter consulta `liquidada_na_efi_em`). Se o commit cair, o
    // eco 'settled' ainda vira ja_aplicado (liquidacaoPropria): nao e perda.
    try {
        const carneRef = db.collection('efi_carnes').doc(conf.carneId);
        await db.runTransaction(async (tx) => {
            const snap = await tx.get(carneRef);
            if (!snap.exists) return;
            const parcelas = (snap.data().parcelas || []).map((p) => ({ ...p }));
            const i = parcelas.findIndex((p) => Number(p.parcela) === conf.parcela);
            if (i < 0) return;
            parcelas[i] = {
                ...parcelas[i],
                status: 'settled',
                aplicada_em: parcelas[i].aplicada_em || agoraISO,
                origem_pagamento: 'manual',
                liquidada_na_efi_em: agoraISO,
            };
            tx.update(carneRef, { parcelas });
        });
        await db.collection('clientes').doc(clienteId).collection('historico_pagamentos').doc(cicloId)
            .set({ liquidada_na_efi_em: agoraISO, efi_carnet_id: conf.carnetId, efi_parcela: conf.parcela }, { merge: true });
    } catch (e) {
        console.error('⚠️ baixa manual: parcela liquidada na Efi mas nao marcada localmente:', e.message);
        return { liquidada: true, marcada: false };
    }
    return { liquidada: true };
}

module.exports = {
    ErroBaixaManual, valorPlanoReais, parcelaAberta, conferirParcela, aplicar, liquidarParcelaNaEfi, tirarDePromessaSeQuitado, marcarPagoSeQuitado, RE_CICLO,
};
