// scripts/limpar-conversas-internas.js
// =====================================================
// Apaga da caixa de entrada as conversas de numero da casa (ADMIN_PHONE +
// EQUIPE_PHONE). Serve pro passado: o filtro em atendimentoService impede que
// entrem novas, mas o que ja estava gravado continua na tela — no dia do
// pedido, o teste de midia do proprio dono.
//
// Simulacao por padrao. Pra apagar de verdade:
//   docker exec jme-bot node scripts/limpar-conversas-internas.js --executar
//
// Idempotente: rodar duas vezes nao quebra, a segunda nao acha nada.
// Le a colecao 'conversas' com teto e filtra em memoria — a lista de internos
// tem meia duzia de numeros, nao vale um indice.
// =====================================================
'use strict';

require('dotenv').config();
const { db } = require('../config/firebase');
const { ehNumeroInterno, CHAVES } = require('../services/numerosInternos');

const EXECUTAR = process.argv.includes('--executar');
const TETO = 500;
const LOTE = 300;   // limite do batch do Firestore e 500; folga de proposito

async function apagarSubcolecao(refConversa) {
    let apagadas = 0;
    for (;;) {
        const snap = await refConversa.collection('mensagens').limit(LOTE).get();
        if (snap.empty) break;
        if (EXECUTAR) {
            const batch = db.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
        }
        apagadas += snap.size;
        if (snap.size < LOTE) break;
        if (!EXECUTAR) break;   // sem apagar, o proximo get devolveria os mesmos
    }
    return apagadas;
}

(async () => {
    if (!CHAVES.size) {
        console.error('❌ ADMIN_PHONE e EQUIPE_PHONE vazios — nada a fazer, e apagar tudo seria pior.');
        process.exit(1);
    }
    console.log(`${EXECUTAR ? '🔥 EXECUTANDO' : '🔍 SIMULACAO'} — ${CHAVES.size} numero(s) interno(s)`);

    const snap = await db.collection('conversas').limit(TETO).get();
    const internas = snap.docs.filter(d => ehNumeroInterno(d.id));
    console.log(`conversas lidas: ${snap.size} | internas: ${internas.length}`);

    let msgs = 0;
    for (const doc of internas) {
        const n = await apagarSubcolecao(doc.ref);
        msgs += n;
        const dados = doc.data() || {};
        console.log(`  ${doc.id.padEnd(14)} ${(dados.nome || 'sem nome').slice(0, 24).padEnd(25)} ${n} mensagem(ns)`);
        if (EXECUTAR) await doc.ref.delete();
    }

    console.log(`\n${EXECUTAR ? 'apagadas' : 'seriam apagadas'}: ${internas.length} conversa(s), ${msgs} mensagem(ns)`);
    if (!EXECUTAR) console.log('nada foi escrito — rode com --executar pra valer');
    process.exit(0);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
