// services/iaWhatsapp/sessao.js
// =====================================================
// Sessao da IA por admin: `!bot` abre, `!sair` ou 15 min parado fecha.
//
// O estado de validade vive no Firestore (colecao `ia_sessoes`, doc = chave do
// numero) pra sobreviver a reinicio do container. O historico curto da conversa
// (so texto) fica em memoria: perder no reinicio so faz a IA esquecer o papo,
// nao reabre nem fecha sessao.
// =====================================================
'use strict';

const { chaveInterna } = require('../numerosInternos');

const COLECAO = 'ia_sessoes';
const TTL_MS = 15 * 60 * 1000;
const MAX_MENSAGENS_HISTORICO = 12;
const MAX_CHARS_MENSAGEM = 2000;
const ACAO_MOSTRADA_MS = 2 * 60 * 1000;   // o SIM tem que vir logo depois do resumo

function criarSessoes({ db, agora = () => Date.now() }) {
    const historicos = new Map();

    const chave = (numero) => chaveInterna(numero);
    const ref = (numero) => db.collection(COLECAO).doc(chave(numero));

    async function abrir(numero) {
        const t = agora();
        historicos.delete(chave(numero));
        await ref(numero).set({ numero: chave(numero), aberta_em: t, ultima_em: t, expira_em: t + TTL_MS });
        return { expira_em: t + TTL_MS };
    }

    /** Sessao valida agora? Sessao vencida e limpa aqui. */
    async function ativa(numero) {
        const snap = await ref(numero).get();
        const d = snap.exists ? snap.data() : null;
        if (d && Number(d.expira_em) > agora()) return true;
        historicos.delete(chave(numero));
        return false;
    }

    /** Cada mensagem renova: "15 min parada", nao "15 min desde o !bot". */
    async function renovar(numero) {
        const t = agora();
        await ref(numero).set({ ultima_em: t, expira_em: t + TTL_MS }, { merge: true });
    }

    async function fechar(numero) {
        historicos.delete(chave(numero));
        await ref(numero).delete();
    }

    /**
     * Acao mostrada na ULTIMA mensagem do bot (issue #20): o SIM so confirma ela.
     * Toda resposta do bot regrava (id ou null). Fica no Firestore com a sessao.
     */
    async function mostrarAcao(numero, acaoId) {
        await ref(numero).set({ acao_mostrada: acaoId || null, acao_mostrada_ms: acaoId ? agora() : null }, { merge: true });
    }

    /** A acao mostrada, se foi mostrada ha no maximo 2 min. */
    async function acaoMostrada(numero) {
        const snap = await ref(numero).get();
        const d = snap.exists ? snap.data() || {} : {};
        const v = d.acao_mostrada;
        if (typeof v !== 'string' || !v) return null;
        return Number(d.acao_mostrada_ms) > agora() - ACAO_MOSTRADA_MS ? v : null;
    }

    function historico(numero) {
        return [...(historicos.get(chave(numero)) || [])];
    }

    function guardarTurno(numero, pergunta, resposta) {
        const k = chave(numero);
        const lista = historicos.get(k) || [];
        lista.push({ role: 'user', content: String(pergunta).slice(0, MAX_CHARS_MENSAGEM) });
        lista.push({ role: 'assistant', content: String(resposta).slice(0, MAX_CHARS_MENSAGEM) });
        while (lista.length > MAX_MENSAGENS_HISTORICO) lista.splice(0, 2);
        historicos.set(k, lista);
    }

    return { abrir, ativa, renovar, fechar, historico, guardarTurno, mostrarAcao, acaoMostrada };
}

module.exports = { criarSessoes, TTL_MS, COLECAO, ACAO_MOSTRADA_MS };
