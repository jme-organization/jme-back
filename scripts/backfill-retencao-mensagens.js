// scripts/backfill-retencao-mensagens.js
//
// Preenche `retencao_em` nas mensagens gravadas ANTES da retenção existir
// (06/09/2026 e antes). Sem esse campo, a limpeza das 3h nunca as enxerga —
// `collectionGroup('mensagens').where('retencao_em','<',corte)` só retorna
// documento que TEM o campo. Ou seja: a conversa antiga ficaria guardada pra
// sempre, em silêncio, enquanto o dono acredita que existe TTL.
//
// O prazo é contado a partir de quando a mensagem nasceu, não de hoje: uma
// mensagem de agosto tem que vencer 180 dias depois de agosto. `ingerido_em`
// (relógio do servidor) manda; sem ele, `criado_em` — que vem do WhatsApp e é
// o que existe no legado.
//
// PADRÃO É SIMULAÇÃO, como o resto do projeto. Para escrever de verdade:
//
//   node scripts/backfill-retencao-mensagens.js --executar
//
// Idempotente: mensagem que já tem `retencao_em` nunca é tocada, então rodar
// duas vezes não muda nada.

'use strict';

const { db } = require('../config/firebase');
const { RETENCAO_DIAS } = require('../services/atendimentoService');

const EXECUTAR = process.argv.includes('--executar');
const PAGINA_CONVERSAS = 100;
const PAGINA_MENSAGENS = 400;
const LOTE = 400;   // teto do batch do Firestore é 500

const prazo = (base) => {
    const t = Date.parse(base || '');
    const inicio = Number.isFinite(t) ? t : Date.now();
    return new Date(inicio + RETENCAO_DIAS * 24 * 60 * 60 * 1000).toISOString();
};

(async () => {
    let conversas = 0;
    let mensagens = 0;
    let semCampo = 0;
    let gravados = 0;
    let ultimaConversa = null;

    console.log(EXECUTAR ? '⚠️  MODO ESCRITA' : '🔎 simulação (use --executar para gravar)');

    for (;;) {
        let q = db.collection('conversas').orderBy('__name__').limit(PAGINA_CONVERSAS);
        if (ultimaConversa) q = q.startAfter(ultimaConversa);
        const snap = await q.get();
        if (snap.empty) break;
        ultimaConversa = snap.docs[snap.docs.length - 1];
        conversas += snap.size;

        for (const conversa of snap.docs) {
            let ultimaMensagem = null;
            for (;;) {
                let qm = conversa.ref.collection('mensagens').orderBy('__name__').limit(PAGINA_MENSAGENS);
                if (ultimaMensagem) qm = qm.startAfter(ultimaMensagem);
                const msgs = await qm.get();
                if (msgs.empty) break;
                ultimaMensagem = msgs.docs[msgs.docs.length - 1];
                mensagens += msgs.size;

                const pendentes = msgs.docs.filter(d => !d.data().retencao_em);
                semCampo += pendentes.length;

                if (EXECUTAR) {
                    for (let i = 0; i < pendentes.length; i += LOTE) {
                        const batch = db.batch();
                        for (const doc of pendentes.slice(i, i + LOTE)) {
                            const d = doc.data();
                            batch.set(doc.ref, { retencao_em: prazo(d.ingerido_em || d.criado_em) }, { merge: true });
                        }
                        await batch.commit();
                        gravados += Math.min(LOTE, pendentes.length - i);
                    }
                }

                if (msgs.size < PAGINA_MENSAGENS) break;
            }
        }

        if (snap.size < PAGINA_CONVERSAS) break;
    }

    console.log(`conversas: ${conversas} | mensagens: ${mensagens} | sem retencao_em: ${semCampo} | gravadas: ${gravados}`);
    process.exit(0);
})().catch((e) => {
    console.error('❌ backfill falhou:', e.message);
    process.exit(1);
});
