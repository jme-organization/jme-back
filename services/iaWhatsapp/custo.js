// services/iaWhatsapp/custo.js
// =====================================================
// Contador de gasto da IA e teto de custo.
//
// Cada resposta da API traz `usage` (tokens). Aqui vira dolar e soma no
// documento `config/ia_custo`. Ao chegar no teto (US$ 90 por padrao) a IA
// DESLIGA SOZINHA (`desligada: true`) e dispara um alerta pelo alertaService.
// O bot de cobranca nao depende disto e segue normal.
//
// Religar depois de revisar o gasto: no Firestore, `config/ia_custo`, zerar
// `gasto_usd` e pôr `desligada: false` (ou subir `teto_usd`).
// =====================================================
'use strict';

// Claude Sonnet 5.5 — US$ por milhao de tokens.
const PRECO = Object.freeze({
    entrada: 2.0,
    saida: 10.0,
    cache_leitura: 0.10,
    cache_escrita: 2.5,   // 1.25x a entrada
});

const TETO_PADRAO_USD = 90;
const COLECAO = 'config';
const DOC = 'ia_custo';

function tetoUsd(env = process.env) {
    const n = Number(env.IA_TETO_USD);
    return Number.isFinite(n) && n > 0 ? n : TETO_PADRAO_USD;
}

/** `usage` da Messages API -> dolares. Campo ausente conta zero. */
function calcularUsd(usage) {
    const u = usage || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const usd = (n(u.input_tokens) * PRECO.entrada
        + n(u.output_tokens) * PRECO.saida
        + n(u.cache_read_input_tokens) * PRECO.cache_leitura
        + n(u.cache_creation_input_tokens) * PRECO.cache_escrita) / 1e6;
    return usd;
}

function criarCusto({ db, alertar, env = process.env, agora = () => new Date().toISOString() } = {}) {
    const ref = () => db.collection(COLECAO).doc(DOC);

    /** A IA pode rodar? (nao esta desligada pelo teto). */
    async function liberada() {
        const snap = await ref().get();
        if (!snap.exists) return true;
        const d = snap.data() || {};
        return !d.desligada && !(Number(d.gasto_usd) >= (Number(d.teto_usd) || tetoUsd(env)));
    }

    /**
     * Soma o gasto de uma chamada. Devolve { gasto_usd, usd, desligou }.
     * `desligou` so e verdadeiro na chamada que CRUZA o teto — o alerta sai uma vez.
     */
    async function registrar(usage) {
        const usd = calcularUsd(usage);
        let resultado;
        await db.runTransaction(async (t) => {
            const snap = await t.get(ref());
            const d = snap.exists ? (snap.data() || {}) : {};
            const teto = Number(d.teto_usd) || tetoUsd(env);
            const gasto = (Number(d.gasto_usd) || 0) + usd;
            const jaDesligada = Boolean(d.desligada);
            const cruzou = !jaDesligada && gasto >= teto;
            t.set(ref(), {
                gasto_usd: gasto,
                teto_usd: teto,
                desligada: jaDesligada || cruzou,
                ...(cruzou ? { desligada_em: agora() } : {}),
                tokens_entrada: (Number(d.tokens_entrada) || 0) + (Number(usage?.input_tokens) || 0),
                tokens_saida: (Number(d.tokens_saida) || 0) + (Number(usage?.output_tokens) || 0),
                atualizado_em: agora(),
            }, { merge: true });
            resultado = { gasto_usd: gasto, teto_usd: teto, usd, desligou: cruzou };
        });
        if (resultado.desligou && alertar) {
            try {
                await alertar('ia_teto_custo',
                    `IA do WhatsApp DESLIGADA: gasto chegou a US$ ${resultado.gasto_usd.toFixed(2)} (teto US$ ${resultado.teto_usd}). `
                    + 'Para religar: zerar gasto_usd e desligada em config/ia_custo.');
            } catch (e) {
                console.error('⚠️ IA: falha ao enviar alerta de teto:', e?.message || e);
            }
        }
        return resultado;
    }

    return { liberada, registrar };
}

module.exports = { criarCusto, calcularUsd, tetoUsd, PRECO, TETO_PADRAO_USD };
