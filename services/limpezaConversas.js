// services/limpezaConversas.js
//
// =====================================================
// RETENCAO DAS CONVERSAS (180 dias) E RECONCILIACAO DO DISCO
//
// A subcolecao `mensagens` crescia sem TTL nenhum, enquanto a rotina das 3h da
// manha limpava a colecao MORTA `historico_conversa` (0 documentos). Aqui a
// limpeza passa a mirar o que existe de verdade.
//
// Duas regras estruturais:
//
//   1. A varredura NAO itera `conversas`. Usa collectionGroup('mensagens') com
//      `where('retencao_em','<',corte)` + `orderBy` + `limit` e paginacao —
//      a regra do projeto proibe scan sem where + limit, e iterar conversa por
//      conversa seria N+1 por definicao.
//   2. Disco e Firestore NAO tem transacao conjunta. Por isso a exclusao e em
//      duas fases: marca `excluindo_em` no documento, apaga o arquivo, apaga o
//      documento. Caindo no meio, a marca sobra e a rodada seguinte retoma.
//
// Plano: .specs/planos/midia-atendimento-e-ttl.md
// =====================================================

'use strict';

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const midia = require('./midiaAtendimento');
const { RETENCAO_DIAS } = require('./atendimentoService');

const DOC_LOCK = { colecao: 'config', doc: 'limpeza_lock' };
const LEASE_MS = 5 * 60 * 1000;        // validade de uma tomada do lock
const RENOVAR_A_CADA_MS = 60 * 1000;   // renovacao enquanto a rodada corre
const PAGINA = 200;                    // documentos por passada
const MAX_PAGINAS = 50;                // teto de uma rodada (10 mil docs)
const IDADE_MINIMA_ORFAO_MS = 24 * 60 * 60 * 1000;

// Identidade desta instancia. O lock guarda o dono pra que liberar so funcione
// pra quem tomou: sem isso, um container que perdeu o lease liberaria o lock do
// container novo ao terminar.
const EU = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

/**
 * Toma o lock de forma transacional.
 *
 * Aquisicao com read-modify-write solto perde a corrida que ela existe pra
 * resolver: dois containers leem "livre" ao mesmo tempo e os dois escrevem.
 */
async function tomarLock(db, tarefa) {
    const ref = db.collection(DOC_LOCK.colecao).doc(DOC_LOCK.doc);
    const agora = Date.now();
    try {
        return await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            const d = doc.exists ? doc.data() : {};
            const expira = Date.parse(d.expira_em || '') || 0;
            if (d.dono && d.dono !== EU && expira > agora) return false;
            t.set(ref, {
                dono: EU,
                tarefa,
                tomado_em: new Date(agora).toISOString(),
                expira_em: new Date(agora + LEASE_MS).toISOString(),
            });
            return true;
        });
    } catch (e) {
        console.error('⚠️ limpeza: falha ao tomar o lock —', e.message);
        return false;
    }
}

/** Renova o lease. So o dono renova — quem perdeu o lock nao o rouba de volta. */
async function renovarLock(db) {
    const ref = db.collection(DOC_LOCK.colecao).doc(DOC_LOCK.doc);
    try {
        return await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            if (!doc.exists || doc.data().dono !== EU) return false;
            t.update(ref, { expira_em: new Date(Date.now() + LEASE_MS).toISOString() });
            return true;
        });
    } catch (_) {
        return false;
    }
}

/** Libera conferindo o dono: nunca apagar o lock que outro container tomou. */
async function liberarLock(db) {
    const ref = db.collection(DOC_LOCK.colecao).doc(DOC_LOCK.doc);
    try {
        await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            if (doc.exists && doc.data().dono === EU) t.delete(ref);
        });
    } catch (e) {
        console.error('⚠️ limpeza: falha ao liberar o lock —', e.message);
    }
}

/**
 * Roda `fn` com o lock tomado e o lease renovando sozinho.
 *
 * `fn` recebe uma SENTINELA e tem obrigacao de consultar `sentinela.ativo`
 * entre lotes. Renovar o lease e ignorar o resultado nao protege nada: se esta
 * instancia perder o lease (pausa longa, Firestore fora do ar) e outra tomar o
 * lock, a antiga seguiria apagando arquivo e documento em paralelo — que e
 * exatamente o cenario que o lock existe pra impedir. Perdeu o lease, para.
 */
async function comLock(db, tarefa, fn) {
    if (!await tomarLock(db, tarefa)) {
        console.log(`⏭️ limpeza (${tarefa}): outra rodada esta com o lock — pulando`);
        return null;
    }
    const sentinela = { ativo: true };
    const renovacao = setInterval(async () => {
        const ok = await renovarLock(db).catch(() => false);
        if (!ok && sentinela.ativo) {
            sentinela.ativo = false;
            console.error(`🚨 limpeza (${tarefa}): perdi o lease do lock — parando no proximo lote pra nao apagar em paralelo`);
        }
    }, RENOVAR_A_CADA_MS);
    try {
        return await fn(sentinela);
    } finally {
        clearInterval(renovacao);
        // So libera quem ainda e dono — `liberarLock` confere. Se o lease foi
        // perdido, o lock ja e de outro e nao pode ser apagado por este aqui.
        if (sentinela.ativo) await liberarLock(db);
    }
}

function corteRetencao(agora = Date.now()) {
    return new Date(agora - RETENCAO_DIAS * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Apaga mensagens vencidas e os arquivos delas.
 *
 * O corte e por `retencao_em`, gravado pelo servidor na ingestao. `criado_em`
 * vem do WhatsApp e um relogio errado no aparelho do cliente apagaria mensagem
 * recem-chegada.
 */
async function limparMensagensVencidas(db, { agora = Date.now(), sentinela = { ativo: true } } = {}) {
    const corte = corteRetencao(agora);
    let docsApagados = 0;
    let arquivosApagados = 0;
    let falhas = 0;
    // Cursor obrigatorio. Sem ele toda pagina repete a MESMA primeira pagina:
    // como a ordem e por `retencao_em` crescente, 200 documentos que falhem ao
    // apagar (arquivo travado, permissao) voltam pra sempre no topo e nada
    // depois deles chega a ser processado — a retencao inteira para atras de um
    // punhado de documentos, sem erro nenhum na tela.
    let ultimo = null;

    for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
        if (!sentinela.ativo) break;
        let snap;
        try {
            let q = db.collectionGroup('mensagens')
                .where('retencao_em', '<', corte)
                .orderBy('retencao_em')
                .limit(PAGINA);
            if (ultimo) q = q.startAfter(ultimo);
            snap = await q.get();
        } catch (e) {
            // Indice ausente e o modo classico de a retencao parar em silencio:
            // ninguem olha o que nao avisa. Ver docs/FIRESTORE_INDEXES.md.
            console.error('🚨 limpeza de conversas PAROU —', e.message,
                '(falta o indice de collection group em mensagens/retencao_em? ver docs/FIRESTORE_INDEXES.md)');
            return { docsApagados, arquivosApagados, falhas: falhas + 1, erro: e.message };
        }
        if (snap.empty) break;
        ultimo = snap.docs[snap.docs.length - 1];

        for (const doc of snap.docs) {
            if (!sentinela.ativo) break;
            const dados = doc.data();
            try {
                if (dados.midia_caminho) {
                    // Fase 1: a marca. Caindo depois dela, a rodada seguinte
                    // reencontra o documento (ainda vencido) e retoma.
                    if (!dados.excluindo_em) {
                        await doc.ref.set({ excluindo_em: new Date().toISOString() }, { merge: true });
                    }
                    // Fase 2: o arquivo. So depois dele o documento pode sumir —
                    // apagar o documento antes deixaria o arquivo orfao SEM
                    // ninguem sabendo o caminho dele.
                    if (await midia.apagarArquivo(dados.midia_caminho)) arquivosApagados++;
                    else { falhas++; continue; }
                }
                await doc.ref.delete();
                docsApagados++;
            } catch (e) {
                falhas++;
                console.error(`⚠️ limpeza: mensagem ${doc.id} — ${e.message}`);
            }
        }

        if (snap.size < PAGINA) break;
    }

    return { docsApagados, arquivosApagados, falhas };
}

/**
 * Reconciliador: acha arquivo que ficou sem dono.
 *
 * Roda SEMANAL, nao a cada limpeza: varrer o diretorio todo dia pra achar orfao
 * e caro, e orfao nao incomoda ninguem por uma semana.
 *
 * Ele nao varre o Firestore. Compara o diretorio contra o manifesto do mes
 * (`<aaaa-mm>/manifesto.jsonl`, escrito na ingestao) e, so pros candidatos —
 * arquivo sem linha no manifesto, que e exatamente o caso de "gravei o arquivo
 * e o Firestore falhou" — faz uma busca INDEXADA por `midia_id`. Decidir
 * "arquivo sem documento" varrendo o banco seria scan total, proibido aqui.
 *
 * Arquivo com menos de 24 h nunca e tocado: e a janela em que a escrita pode
 * estar em andamento.
 */
async function reconciliarArquivos(db, { agora = Date.now(), sentinela = { ativo: true } } = {}) {
    let apagados = 0;
    let mantidos = 0;
    let falhas = 0;

    for (const particao of await midia.listarParticoes()) {
        if (!sentinela.ativo) break;
        const arquivos = await midia.listarParticao(particao);
        if (!arquivos.length) continue;
        const manifesto = await midia.lerManifesto(particao);
        const noManifesto = new Set(manifesto.map(l => l.midia_id));

        for (const nome of arquivos) {
            if (!sentinela.ativo) break;
            const relativo = `${particao}/${nome}`;
            const midiaId = nome.split('.')[0];
            const idade = await midia.idadeArquivo(relativo);
            if (idade === null || idade < IDADE_MINIMA_ORFAO_MS) { mantidos++; continue; }
            if (noManifesto.has(midiaId)) { mantidos++; continue; }

            try {
                const snap = await db.collectionGroup('mensagens')
                    .where('midia_id', '==', midiaId)
                    .limit(1)
                    .get();
                if (!snap.empty) { mantidos++; continue; }
                if (await midia.apagarArquivo(relativo)) apagados++;
                else falhas++;
            } catch (e) {
                falhas++;
                console.error(`⚠️ reconciliador: ${relativo} — ${e.message}`,
                    '(falta o indice de collection group em mensagens/midia_id? ver docs/FIRESTORE_INDEXES.md)');
            }
        }

        // Poda do manifesto: sem isto ele cresce pra sempre e guarda linha de
        // arquivo que a retencao ja apagou. Linha recente fica mesmo sem
        // arquivo — pode ser ingestao em andamento.
        await podarManifesto(particao, manifesto, agora).catch(e =>
            console.error(`⚠️ reconciliador: poda do manifesto de ${particao} — ${e.message}`));
    }

    return { apagados, mantidos, falhas };
}

async function podarManifesto(particao, manifesto, agora) {
    if (!manifesto.length) return;
    const vivas = [];
    for (const linha of manifesto) {
        const recente = agora - (Date.parse(linha.em || '') || 0) < IDADE_MINIMA_ORFAO_MS;
        if (recente) { vivas.push(linha); continue; }
        if (await midia.idadeArquivo(linha.caminho) !== null) vivas.push(linha);
    }
    if (vivas.length === manifesto.length) return;
    const destino = path.resolve(midia.RAIZ, particao, midia.MANIFESTO);
    const temporario = `${destino}.tmp`;
    await fsp.writeFile(temporario, vivas.map(l => JSON.stringify(l)).join('\n') + (vivas.length ? '\n' : ''), 'utf8');
    await fsp.rename(temporario, destino);
}

/** Registra o resultado em log_bot — limpeza que nao conta nada nao se audita. */
async function registrarNoLog(db, tipo, resumo) {
    try {
        await db.collection('log_bot').add({
            numero: 'sistema',
            direcao: 'decisao',
            tipo,
            conteudo: JSON.stringify(resumo).slice(0, 500),
            criado_em: new Date().toISOString(),
        });
    } catch (e) {
        console.error(`⚠️ limpeza: nao registrou ${tipo} no log —`, e.message);
    }
}

/** Rodada diaria: retencao das mensagens. */
async function rodarLimpezaDiaria(db) {
    return comLock(db, 'retencao_conversas', async (sentinela) => {
        const inicio = Date.now();
        const r = await limparMensagensVencidas(db, { sentinela });
        const resumo = {
            ...r,
            segundos: Math.round((Date.now() - inicio) / 1000),
            dias: RETENCAO_DIAS,
            ...(sentinela.ativo ? {} : { interrompida: 'lease do lock perdido' }),
        };
        console.log(`🗑️ Conversas: ${r.docsApagados} mensagem(ns) e ${r.arquivosApagados} arquivo(s) apagados (${r.falhas} falha(s))`);
        if (r.docsApagados || r.arquivosApagados || r.falhas) await registrarNoLog(db, 'retencao_conversas', resumo);
        return resumo;
    });
}

const DOC_RECONCILIACAO = { colecao: 'config', doc: 'reconciliacao_midia' };
const DIAS_ENTRE_RECONCILIACOES = 6;

/**
 * Rodada semanal: arquivo sem dono.
 *
 * A agenda mora no Firestore, nao so no `setInterval`: o container reinicia
 * (watchdog, deploy) e um intervalo de 7 dias em memoria quase nunca chegaria
 * ao fim — na pratica a reconciliacao rodaria a cada boot, que e o oposto de
 * semanal.
 */
async function rodarReconciliacao(db, { forcar = false } = {}) {
    const ref = db.collection(DOC_RECONCILIACAO.colecao).doc(DOC_RECONCILIACAO.doc);
    if (!forcar) {
        try {
            const doc = await ref.get();
            const ultima = Date.parse(doc.exists ? doc.data().ultima_em || '' : '') || 0;
            const dias = (Date.now() - ultima) / (24 * 60 * 60 * 1000);
            if (ultima && dias < DIAS_ENTRE_RECONCILIACOES) return null;
        } catch (e) {
            console.error('⚠️ reconciliador: nao leu a agenda —', e.message);
        }
    }

    return comLock(db, 'reconciliar_midia', async (sentinela) => {
        await ref.set({ ultima_em: new Date().toISOString() }, { merge: true }).catch(() => {});
        const inicio = Date.now();
        const r = await reconciliarArquivos(db, { sentinela });
        const resumo = {
            ...r,
            segundos: Math.round((Date.now() - inicio) / 1000),
            ...(sentinela.ativo ? {} : { interrompida: 'lease do lock perdido' }),
        };
        console.log(`🧹 Mídia órfã: ${r.apagados} apagado(s), ${r.mantidos} mantido(s), ${r.falhas} falha(s)`);
        if (r.apagados || r.falhas) await registrarNoLog(db, 'reconciliar_midia', resumo);
        return resumo;
    });
}

module.exports = {
    rodarLimpezaDiaria,
    rodarReconciliacao,
    // exportados para teste
    corteRetencao,
    limparMensagensVencidas,
    reconciliarArquivos,
    tomarLock,
    renovarLock,
    liberarLock,
    EU,
    LEASE_MS,
};
