// services/baixaService.js
'use strict';

// =====================================================
// BAIXA COMUM — uma funcao so para toda origem de pagamento (SGP, Efi, manual)
//
// Antes a regra de "pagou -> historico + status" vivia dentro do sync do SGP
// (`aplicarBaixa`). Com o carne da Efi chegando, uma segunda copia dessa regra
// seria o caminho certo para as duas divergirem. Aqui fica a regra, uma vez:
//
// - historico_pagamentos/{MM-AAAA} e `clientes.status` mudam JUNTOS, na mesma
//   transacao (regra de ouro do CLAUDE.md).
// - `clientes.status` so vira 'pago' quando o ciclo pago e o ciclo de STATUS do
//   cliente (getCicloStatusParaCliente) e o cliente nao esta foraDoCiclo
//   (bloqueado/cancelado nunca viram pago). Pagamento adiantado (ciclo seguinte)
//   e atrasado (ciclo anterior) entram so no historico.
// - Idempotente por (cliente, ciclo): a mesma referencia de novo nao escreve
//   nada; uma referencia DIFERENTE num ciclo ja pago nao sobrescreve — vira
//   alerta 'pago_em_dobro' (devolucao e manual, o sistema so avisa).
// - A Efi devolvendo a baixa manual NOSSA (`settled`) nunca sobrescreve forma de
//   pagamento/pago_em de uma baixa que ja existe.
//
// Pode rodar dentro da transacao de quem chama (`{ tx }`) — e o que a
// conciliacao da Efi usa para marcar a parcela aplicada no MESMO commit.
// Firestore exige todas as leituras antes de qualquer escrita na transacao:
// esta funcao le tudo primeiro e escreve no fim; quem chama le o que precisa
// ANTES de chamar e escreve DEPOIS.
//
// Diferencas por origem que existem de proposito (comportamento do SGP mantido
// igual ao de antes da extracao):
// - 'sgp' acumula titulos do mesmo ciclo (reemissao/acordo) e sobrescreve a
//   baixa manual do painel quando o titulo aparece pago la (e o eco esperado de
//   liquidarNoSgp, nao pagamento em dobro). So acusa dobro contra a Efi.
// - 'sgp' nao grava pagamentos_hoje nem fecha promessa (nunca fez; mudar isso e
//   decisao a parte). As demais origens gravam o caixa e fecham a promessa.
// =====================================================

const { getCicloStatusParaCliente, foraDoCiclo, estaCancelado } = require('./statusService');
const cacheLeituras = require('./cacheLeituras');

const ORIGENS = new Set(['sgp', 'efi', 'manual']);
const STATUS_QUITADO = new Set(['pago', 'isento']);

const RE_CICLO = /^(0[1-9]|1[0-2])-(\d{4})$/;

function hojeBRT(ms = Date.now()) {
    return new Date(ms - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
}

/** 'MM-AAAA' -> numero comparavel (AAAA*12 + MM). null se invalido. */
function ordemCiclo(cicloId) {
    const m = RE_CICLO.exec(String(cicloId || ''));
    return m ? Number(m[2]) * 12 + Number(m[1]) : null;
}

function idSeguro(s) {
    return String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);
}

function idAlertaDobro(clienteId, cicloId, origem, referencia) {
    return idSeguro(`pago_em_dobro_${clienteId}_${cicloId}_${origem}_${referencia}`);
}

function validar(p) {
    if (!p || typeof p !== 'object') throw new Error('aplicarPagamento: parametros obrigatorios');
    if (!p.clienteId) throw new Error('aplicarPagamento: clienteId obrigatorio');
    if (ordemCiclo(p.cicloId) === null) throw new Error(`aplicarPagamento: cicloId invalido (${p.cicloId}), esperado MM-AAAA`);
    if (!ORIGENS.has(p.origem)) throw new Error(`aplicarPagamento: origem invalida (${p.origem})`);
    if (p.valorCentavos !== undefined && p.valorCentavos !== null
        && !(Number.isInteger(p.valorCentavos) && p.valorCentavos >= 0)) {
        throw new Error('aplicarPagamento: valorCentavos deve ser inteiro >= 0');
    }
    if (p.pagoEm && Number.isNaN(new Date(p.pagoEm).getTime())) {
        throw new Error(`aplicarPagamento: pagoEm invalido (${p.pagoEm})`);
    }
}

/**
 * Aplica um pagamento recebido a um ciclo do cliente.
 *
 * @param {object} db  Firestore (admin)
 * @param {object} p
 *   clienteId, cicloId ('MM-AAAA'), origem ('sgp'|'efi'|'manual'), forma,
 *   valorCentavos (inteiro), pagoEm (ISO com fuso), referencia (id do pagamento
 *   na origem: chargeId, id do titulo...), liquidacaoPropria (true = eco da
 *   nossa baixa manual, ex.: Efi 'settled'), origemPagamento (rotulo livre,
 *   ex.: 'efi_paid'), extrasHistorico / extrasCliente (campos a mais da origem),
 *   ehCicloStatus (so o SGP passa: o sync ja calculou com o snapshot dele),
 *   alertarDobro (padrao true; 'so_contra_efi' = so quando o registro existente e da Efi), agoraISO,
 *   forcarStatus (padrao false: so a baixa manual do painel passa true — ato do
 *   dono que devolve bloqueado/isento ao 'pago'; sgp/efi mantem o guarda;
 *   cancelado NUNCA sai de 'cancelado' por baixa: o pagamento fica registrado e
 *   reativar e pela ficha ou pelo "desistiu" do pedido — decisao de 08/12/2026),
 *   gravarCaixa / fecharPromessas (padrao true; `false` na baixa retroativa em
 *   lote, que e correcao de historico e nao dinheiro de hoje).
 * @param {object} [opcoes] { tx } — transacao de quem chama
 * @returns {Promise<{resultado:'aplicado'|'ja_aplicado'|'dobro', statusAtualizado:boolean,
 *   promessasFechadas:number, caixaGravado:boolean, motivo?:string}>}
 */
async function aplicarPagamento(db, p, opcoes = {}) {
    validar(p);
    // Com tx de quem chama, o commit e dele: quem chama (rota) invalida depois
    // do commit pelo middleware de escrita em routes/index.js.
    if (opcoes.tx) return aplicarNaTransacao(db, opcoes.tx, p);
    const r = await db.runTransaction((tx) => aplicarNaTransacao(db, tx, p));
    // Status/historico mudaram: resumo da planilha, alertas e contagens em cache
    // ficam velhos. Nunca lanca.
    cacheLeituras.invalidar();
    return r;
}

async function aplicarNaTransacao(db, tx, p) {
    const agoraISO = p.agoraISO || new Date().toISOString();
    const { clienteId, cicloId, origem } = p;
    const referencia = p.referencia === undefined || p.referencia === null ? null : String(p.referencia);

    const clienteRef = db.collection('clientes').doc(clienteId);
    const histRef = clienteRef.collection('historico_pagamentos').doc(cicloId);

    // ---------- leituras (todas antes de qualquer escrita) ----------
    const clienteSnap = await tx.get(clienteRef);
    const histSnap = await tx.get(histRef);
    const cliente = clienteSnap.exists ? { id: clienteId, ...clienteSnap.data() } : null;
    const registro = histSnap.exists ? histSnap.data() : null;
    const quitado = Boolean(registro && STATUS_QUITADO.has(registro.status));
    // Fatia A4, revisao 2 do PR #81, item 7: mes marcado isento pela isencao do
    // contrato nao e pagamento: o pagamento de verdade (Efi/manual/SGP) sobrescreve
    // a marca, entra no caixa e vira o alerta proprio 'pago_em_mes_isento'.
    const isencaoContrato = Boolean(registro && registro.status === 'isento' && registro.origem === 'isencao_contrato');
    let alertaIsento = null;
    if (isencaoContrato) {
        const ref = db.collection('alertas_efi').doc(idSeguro(`pago_em_mes_isento_${clienteId}_${cicloId}_${origem}_${referencia}`));
        alertaIsento = (await tx.get(ref)).exists ? null : ref;
    }

    // Ja aplicado / dobro
    if (quitado && !isencaoContrato) {
        const mesmaReferencia = registro.origem === origem && referencia !== null
            && String(registro.pagamento_ref ?? '') === referencia;
        if (mesmaReferencia) return { resultado: 'ja_aplicado', statusAtualizado: false, promessasFechadas: 0, caixaGravado: false };

        // Eco da nossa propria baixa manual (Efi 'settled'): a baixa que existe
        // e a verdade (forma, data). Nunca sobrescrever.
        if (p.liquidacaoPropria) {
            return { resultado: 'ja_aplicado', motivo: 'liquidacao_propria', statusAtualizado: false, promessasFechadas: 0, caixaGravado: false };
        }

        // SGP: acumula titulos do mesmo ciclo e reflete a baixa manual (eco do
        // liquidarNoSgp) como sempre fez. So a Efi e pagamento de outra fonte.
        const ehDobro = origem === 'sgp' ? registro.origem === 'efi' : true;
        if (ehDobro) {
            // alertarDobro: true (padrao) | false | 'so_contra_efi' (so acusa quando o
            // registro que ja existe veio da Efi — baixa manual em cima de baixa manual
            // ou do SGP e correcao do dono, nao dinheiro em dobro).
            const alertar = p.alertarDobro === 'so_contra_efi'
                ? registro.origem === 'efi'
                : p.alertarDobro !== false;
            if (alertar) {
                const alertaRef = db.collection('alertas_efi')
                    .doc(idAlertaDobro(clienteId, cicloId, origem, referencia));
                const alertaSnap = await tx.get(alertaRef);
                if (!alertaSnap.exists) {
                    tx.set(alertaRef, {
                        tipo: 'pago_em_dobro',
                        cliente_id: clienteId,
                        detalhe: {
                            ciclo: cicloId,
                            ja_pago_por: registro.origem || 'painel',
                            ja_pago_ref: registro.pagamento_ref ?? null,
                            ja_pago_forma: registro.forma_pagamento ?? null,
                            novo_por: origem,
                            novo_ref: referencia,
                            novo_forma: p.forma ?? null,
                            novo_valor_centavos: p.valorCentavos ?? null,
                            novo_pago_em: p.pagoEm ?? null,
                        },
                        criado_em: agoraISO,
                        resolvido: false,
                    });
                }
            }
            return { resultado: 'dobro', statusAtualizado: false, promessasFechadas: 0, caixaGravado: false };
        }
    }

    // Ciclo de STATUS: a origem pode informar (SGP), senao calcula com o
    // documento lido agora.
    const ehCicloStatus = typeof p.ehCicloStatus === 'boolean'
        ? p.ehCicloStatus
        : Boolean(cliente) && getCicloStatusParaCliente(cliente).docId === cicloId;
    const mudaStatus = Boolean(cliente) && ehCicloStatus && !estaCancelado(cliente) && (p.forcarStatus === true || !foraDoCiclo(cliente)) && cliente.status !== 'pago';

    // Promessa pendente: fecha quando o pagamento nao e adiantado (a promessa e
    // sobre a divida de hoje, nao sobre o mes que vem).
    let promessas = [];
    let fechaPromessa = false;
    if (origem !== 'sgp' && p.fecharPromessas !== false && cliente) {
        const corrente = ordemCiclo(getCicloStatusParaCliente(cliente).docId);
        fechaPromessa = corrente !== null && ordemCiclo(cicloId) <= corrente;
    }
    if (fechaPromessa) {
        const snap = await tx.get(db.collection('promessas')
            .where('cliente_id', '==', clienteId)
            .where('status', '==', 'pendente')
            .limit(5));
        promessas = snap.docs;
    }

    // ---------- escritas ----------
    const pagoEmISO = p.pagoEm ? new Date(p.pagoEm).toISOString() : agoraISO;
    const valorReais = Number.isInteger(p.valorCentavos) ? p.valorCentavos / 100 : null;
    const diaVenc = parseInt(cliente?.dia_vencimento) || 10;

    const hist = origem === 'sgp'
        ? {
            // Formato historico do sync do SGP, campo a campo.
            status: 'pago',
            referencia: cicloId.replace('-', '/'),
            data_vencimento: diaVenc,
            pago_em: pagoEmISO,
            forma_pagamento: p.forma,
            valor_pago: p.valorPago ?? null,
            origem: 'sgp',
        }
        : {
            status: 'pago',
            referencia: cicloId.replace('-', '/'),
            data_vencimento: diaVenc,
            pago_em: pagoEmISO,
            forma_pagamento: p.forma ?? origem,
            valor_pago: valorReais,
            valor_pago_centavos: Number.isInteger(p.valorCentavos) ? p.valorCentavos : null,
            origem,
            origem_pagamento: p.origemPagamento ?? null,
            pagamento_ref: referencia,
            sincronizado_em: agoraISO,
        };
    tx.set(histRef, {
        ...hist, ...(p.extrasHistorico || {}),
        ...(isencaoContrato ? { isencao_sobrescrita: { contrato_id: registro.contrato_id ?? null, em: agoraISO } } : {}),
    }, { merge: true });
    if (alertaIsento) {
        tx.set(alertaIsento, {
            tipo: 'pago_em_mes_isento', cliente_id: clienteId,
            detalhe: { ciclo: cicloId, contrato_id: registro.contrato_id ?? null, novo_por: origem, novo_ref: referencia, novo_valor_centavos: p.valorCentavos ?? null, novo_pago_em: p.pagoEm ?? null },
            mensagem: 'O cliente pagou um mes que estava isento pelo contrato: confira (devolver ou abater e manual).',
            criado_em: agoraISO, resolvido: false,
        });
    }

    if (mudaStatus) {
        tx.update(clienteRef, { status: 'pago', atualizado_em: agoraISO, ...(p.extrasCliente || {}) });
    }

    for (const d of promessas) {
        tx.update(d.ref, {
            status: 'pago', pago_em: pagoEmISO, cobranca_em_voo_em: null,
            pago_por: origem, pago_ref: referencia,
        });
    }

    // Caixa do dia: mesmo esquema de id da baixa manual (routes/clientes.js),
    // com o valor PAGO de verdade em `valor_plano` (o campo que o painel soma).
    // A data e a do pagamento em BRT: pagamento de ontem descoberto hoje entra
    // no caixa de ontem.
    let caixaGravado = false;
    if (origem !== 'sgp' && p.gravarCaixa !== false) {
        const dia = hojeBRT(new Date(pagoEmISO).getTime());
        tx.set(db.collection('pagamentos_hoje').doc(`${clienteId}_${dia}_${cicloId}`), {
            data: dia,
            cliente_id: clienteId,
            nome: cliente?.nome || '—',
            plano: cliente?.plano ?? null,
            referencia: cicloId.replace('-', '/'),
            forma_pagamento: cliente?.forma_pagamento ?? null,
            forma_baixa: p.forma ?? origem,
            pago_em: pagoEmISO,
            valor_plano: valorReais,
            valor_pago_centavos: Number.isInteger(p.valorCentavos) ? p.valorCentavos : null,
            origem,
            pagamento_ref: referencia,
        });
        caixaGravado = true;
    }

    return { resultado: 'aplicado', statusAtualizado: mudaStatus, promessasFechadas: promessas.length, caixaGravado };
}

module.exports = { aplicarPagamento, hojeBRT, ordemCiclo, idAlertaDobro };
