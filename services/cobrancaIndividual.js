// services/cobrancaIndividual.js
// =====================================================
// Monta (SEM enviar) a cobranca individual de um cliente: o texto exato que o
// botao "Cobrar agora" (POST /api/clientes/:clienteId/cobrar-individual) manda.
//
// Uma funcao so para os dois lados (issue #25): a rota monta e envia; a acao
// `cobrarAgora` da IA monta e mostra o texto no resumo, sem enviar. O hash do
// texto vai na acao assinada e a rota confere (`texto_hash`): se o texto mudou
// entre a proposta e o SIM (titulo do SGP atualizou), nada sai.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const { foraDoCiclo } = require('./statusService');
const { gerarMensagemPorOffset } = require('./mensagemService');

/** Offset que o botao do painel manda: o ultimo da config do cliente, ou 0 (ModalEditarCliente). */
function offsetPadrao(cliente) {
    const offs = cliente?.config_cobranca?.offsets;
    if (!Array.isArray(offs) || !offs.length) return 0;
    const ord = offs.filter((o) => Number.isInteger(o)).sort((a, b) => a - b);
    return ord.length ? ord[ord.length - 1] : 0;
}

/** Hash do destino + das mensagens que vao sair (a segunda, se houver, entra junto). */
const hashTexto = (telLimpo, mensagemCompleta, segundaMensagem) => crypto.createHash('sha256')
    .update(`${telLimpo}\u0000${mensagemCompleta}\u0000${segundaMensagem || ''}`).digest('hex');

/** '5581999990101' -> '(81) 9····-0101' (o resumo mostra o destino sem expor o numero inteiro). */
function telMascarado(telLimpo) {
    const d = String(telLimpo || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    if (d.length < 10) return '····';
    return `(${d.slice(0, 2)}) ${d.slice(2, 3)}····-${d.slice(-4)}`;
}

/**
 * @param {object} db  Firestore
 * @param {object} cliente  { id, ...documento de `clientes` }
 * @param {number} [offset]
 * @returns {Promise<{ erro: { status:number, corpo:object } } | {
 *   telLimpo:string, diaVenc:number, mensagemCompleta:string, segundaMensagem:string|null,
 *   temTitulo:boolean, tituloSgp:object|null, textoHash:string }>}
 */
async function montarCobrancaIndividual(db, cliente, offset = 0) {
    // Cancelado/bloqueado nunca e cobrado, nem pelo botao individual.
    if (foraDoCiclo(cliente)) return { erro: { status: 409, corpo: { erro: `Cliente ${cliente.status}: fora do ciclo de cobrança`, codigo: 'fora_do_ciclo' } } };

    const tel = Array.isArray(cliente.telefones) ? cliente.telefones[0] : cliente.telefone;
    if (!tel) return { erro: { status: 400, corpo: { erro: 'Cliente sem telefone' } } };
    let telLimpo = String(tel).replace(/\D/g, '');
    if (!telLimpo.startsWith('55')) telLimpo = '55' + telLimpo;

    const config = cliente.config_cobranca;
    const diaVenc = config?.dia_vencimento_customizado || parseInt(cliente.dia_vencimento) || 10;
    const isUltimo = config?.offsets?.length ? offset === Math.max(...config.offsets.filter((o) => o >= 0)) : false;
    const valor = cliente.plano?.valor || 79.90;
    const dataVenc = `dia ${diaVenc}`;

    // Mesmo caminho da cobranca automatica: titulo real vem do cache do
    // sync do SGP, e o codigo PIX vai numa segunda mensagem.
    const tituloSgp = await require('./sgpSyncService').tituloParaCobranca(db, cliente.id);
    const { mensagemCompleta, segundaMensagem, temTitulo } =
        gerarMensagemPorOffset(cliente.nome, offset, isUltimo, valor, dataVenc, tituloSgp);
    return {
        telLimpo, diaVenc, mensagemCompleta, segundaMensagem: segundaMensagem || null, temTitulo, tituloSgp,
        textoHash: hashTexto(telLimpo, mensagemCompleta, segundaMensagem),
    };
}

module.exports = { montarCobrancaIndividual, offsetPadrao, hashTexto, telMascarado };
