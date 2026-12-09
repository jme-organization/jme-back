// services/disjuntorRede.js
// =====================================================
// Disjuntor global das escritas de rede (fase D5 do plano acoes-do-tecnico).
//
// Mais de REDE_DISJUNTOR_MAX (20) escritas de rede em REDE_DISJUNTOR_JANELA_MS
// (10 min), somando TODAS as pessoas, pausa a escrita de rede por
// REDE_DISJUNTOR_PAUSA_MS (30 min) para quem nao tem acesso total (503
// `rede_pausada`) e avisa o dono no WhatsApp (avisoDono -> comTimeout).
//
// Protege do "derrubar em massa" por erro de tela, laco ou conta roubada. Acesso
// total nunca e barrado aqui, mas conta: e o dono que precisa poder consertar.
//
// Estado na memoria do processo (o bot roda numa instancia so) E espelhado em
// `config/disjuntor_rede` no Firestore (revisao do PR #69, item 12): restart ou
// deploy no meio de um "derrubar em massa" nao zera a contagem nem a pausa.
// =====================================================
'use strict';

const num = (v, padrao) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : padrao);
const maximo = () => num(process.env.REDE_DISJUNTOR_MAX, 20);
const janelaMs = () => num(process.env.REDE_DISJUNTOR_JANELA_MS, 10 * 60 * 1000);
const pausaMs = () => num(process.env.REDE_DISJUNTOR_PAUSA_MS, 30 * 60 * 1000);

let marcas = [];
let pausadoAte = 0;
let relogio = () => Date.now();
let avisar = (evento, texto) => require('./avisoDono').avisar(evento, texto);
let db = null;
const DOC = ['config', 'disjuntor_rede'];

function usarDb(firebaseDb) { db = firebaseDb; }

/** Boot: retoma contagem e pausa gravadas. Nunca lanca. */
async function carregar(firebaseDb = db) {
    if (firebaseDb) db = firebaseDb;
    if (!db) return false;
    try {
        const d = await db.collection(DOC[0]).doc(DOC[1]).get();
        if (!d.exists) return false;
        const x = d.data() || {};
        const salvas = Array.isArray(x.marcas) ? x.marcas.filter(Number.isFinite) : [];
        // Memoria vazia (boot): vale o que foi gravado; senao, junta sem repetir.
        marcas = marcas.length ? [...new Set([...marcas, ...salvas])].sort((a, b) => a - b) : salvas.slice().sort((a, b) => a - b);
        pausadoAte = Math.max(pausadoAte, Number(x.pausadoAte) || 0);
        limpar(relogio());
        return true;
    } catch (e) {
        console.error('⚠️ disjuntor (carregar):', e.message);
        return false;
    }
}

async function persistir() {
    if (!db) return;
    try {
        await db.collection(DOC[0]).doc(DOC[1]).set({
            marcas: marcas.slice(-200), pausadoAte, atualizado_em: new Date(relogio()).toISOString(),
        });
    } catch (e) {
        console.error('⚠️ disjuntor (gravar):', e.message);
    }
}

function limpar(agora) {
    const corte = agora - janelaMs();
    marcas = marcas.filter((t) => t > corte);
}

/** Pausado agora? { ate: ISO, restanteS } ou null. */
function pausado() {
    const agora = relogio();
    if (pausadoAte > agora) return { ate: new Date(pausadoAte).toISOString(), restanteS: Math.ceil((pausadoAte - agora) / 1000) };
    return null;
}

// Gravacao em segundo plano, com teto de tempo (revisao 2 do PR #69, item 5):
// Firestore lento nunca segura a resposta HTTP de uma acao de rede.
let ultimaGravacao = Promise.resolve();
function gravarEmSegundoPlano() {
    const { comTimeout } = require('./whatsappService');
    ultimaGravacao = comTimeout(persistir(), 5000, 'disjuntor-gravar').catch((e) => console.error('⚠️ disjuntor (gravar):', e.message));
    return ultimaGravacao;
}

let seq = 0;

/**
 * Reserva (conta) uma escrita de rede, de forma ATOMICA com a checagem da pausa
 * (revisao 2, item 8): nao ha `await` entre "esta pausado?" e "contei".
 *   bloqueia=false -> so conta (ex.: rotas de ONU de hoje, sem REDE_DISJUNTOR_ONU).
 * Devolve { negado: { ate } } (pausado, quem nao tem acesso total) ou
 * { marca, disparou, contagem } — `marca` serve para `desfazer` se nada saiu.
 * Passou do teto e nao estava pausado: pausa e avisa o dono (uma vez por disparo).
 */
function reservar({ acao = 'rede', quem = null, pop = null } = {}, { acessoTotal = false, bloqueia = true } = {}) {
    const agora = relogio();
    limpar(agora);
    if (bloqueia && !acessoTotal && pausadoAte > agora) return { negado: { ate: new Date(pausadoAte).toISOString() } };
    // Marca unica (mesmo milissegundo nao colide: desfazer tira so a sua).
    const marca = agora + (++seq % 1000) / 1000;
    marcas.push(marca);
    let disparou = false;
    if (marcas.length > maximo() && !(pausadoAte > agora)) {
        disparou = true;
        pausadoAte = agora + pausaMs();
        const texto = `🚨 *Disjuntor de rede disparou*: ${marcas.length} acoes de rede em `
            + `${Math.round(janelaMs() / 60000)} min. A escrita de rede ficou PAUSADA por `
            + `${Math.round(pausaMs() / 60000)} min para quem nao tem acesso total. Ultima: ${acao}`
            + `${quem ? ` por ${quem}` : ''}${pop ? ` (POP ${pop})` : ''}. Confira a auditoria.`;
        Promise.resolve().then(() => avisar('rede_disjuntor', texto)).catch((e) => console.error('⚠️ disjuntor (aviso):', e.message));
    }
    gravarEmSegundoPlano();
    return { marca, disparou, contagem: marcas.length };
}

/** A acao reservada nao saiu (SGP mudo, recusa antes do envio): tira a marca. */
function desfazer(marca) {
    if (marca === undefined || marca === null) return;
    const i = marcas.indexOf(marca);
    if (i >= 0) { marcas.splice(i, 1); gravarEmSegundoPlano(); }
}

/** Conta sem nunca barrar (compatibilidade). Nunca lanca. */
function registrar(info = {}) {
    const r = reservar(info, { bloqueia: false });
    return { disparou: r.disparou, contagem: r.contagem, marca: r.marca };
}

function estado() {
    limpar(relogio());
    return { contagem: marcas.length, maximo: maximo(), janelaMs: janelaMs(), pausado: pausado() };
}

function _reiniciar({ relogio: r = null, avisar: a = null, db: d = null } = {}) {
    marcas = [];
    pausadoAte = 0;
    db = d;
    relogio = r || (() => Date.now());
    avisar = a || ((evento, texto) => require('./avisoDono').avisar(evento, texto));
}

module.exports = { registrar, reservar, desfazer, pausado, estado, usarDb, carregar, _reiniciar, _ultimaGravacao: () => ultimaGravacao };
