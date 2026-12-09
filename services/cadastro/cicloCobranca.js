// services/cadastro/cicloCobranca.js
// =====================================================
// Trocar o dia de vencimento de um registro da lista de cobranca pode mudar o
// CICLO atual (getCicloAtual). O status do registro (pago/isento/promessa/
// pendente) vale para um ciclo, entao ele passa a ser o do historico do ciclo
// NOVO (regra da casa: status + historico juntos). Usado pela edicao do contrato
// (fatia A3) e pela substituicao do carne Efi que muda o dia.
//
// Revisao 2 do PR #79, itens 2 e 6:
//   - o historico do ciclo novo e SEMPRE lido quando o ciclo muda (tambem com
//     status 'pendente': pode haver pagamento registrado no ciclo novo);
//   - PROMOVER (pendente -> pago/isento, promessa -> pago) e automatico;
//   - REBAIXAR (pago -> pendente, ...) pede confirmacao na edicao.
//   - 'bloqueado'/'cancelado' nao dependem do ciclo: nada muda.
// =====================================================
'use strict';

const { getCicloAtual, foraDoCiclo } = require('../statusService');

const PESO = { pendente: 0, promessa: 1, pago: 2, isento: 2 };

/** Status no ciclo novo: o registro do historico manda; promessa/isento ficam; senao pendente. */
function statusNoCiclo(atual, doHistorico) {
    if (doHistorico === 'pago' || doHistorico === 'isento') return doHistorico;
    if (atual === 'promessa' || atual === 'isento') return atual;
    return 'pendente';
}

/**
 * O que acontece com o status ao trocar o dia. `ler(ref)` = leitura (da
 * transacao, quando houver). `cobRef` = ref do doc de `clientes`.
 * Devolve { de, para, status_atual, novo, acao: 'nada'|'promover'|'confirmar' }.
 */
async function cicloAoTrocarDia(ler, cobRef, cob, diaNovo, agoraMs = Date.now()) {
    const quando = new Date(agoraMs);
    const antes = getCicloAtual(parseInt(cob?.dia_vencimento, 10) || 10, quando);
    const depois = getCicloAtual(parseInt(diaNovo, 10) || 10, quando);
    const st = cob?.status || 'pendente';
    const base = { de: antes.docId, para: depois.docId, status_atual: st };
    // Status fora da lista do ciclo (bloqueado/cancelado, ou desconhecido) nao e mexido.
    if (antes.docId === depois.docId || foraDoCiclo(st) || !(st in PESO)) return { ...base, novo: st, acao: 'nada' };
    const reg = await ler(cobRef.collection('historico_pagamentos').doc(depois.docId));
    const novo = statusNoCiclo(st, reg.exists ? reg.data()?.status : null);
    if (novo === st) return { ...base, novo, acao: 'nada' };
    return { ...base, novo, acao: (PESO[novo] ?? 0) > (PESO[st] ?? 0) ? 'promover' : 'confirmar' };
}

module.exports = { cicloAoTrocarDia, statusNoCiclo };
