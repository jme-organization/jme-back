// services/redeGuarda.js
// =====================================================
// As travas que valem para TODA escrita de rede (sessao, MAC, ONU), antes de
// qualquer chamada ao SGP. Plano: .specs/planos/acoes-do-tecnico.md.
//
// Ordem (a primeira que barrar responde):
//   1. pessoa com nome — token legado e entrada de emergencia nao escrevem na
//      rede (403 `pessoa_obrigatoria`). O dono entra com o login dele.
//      Excecao (revisao do PR #69, item 2): nas rotas de ONU que ja existiam
//      (/api/fttx/*) o token legado continua escrevendo enquanto
//      ACEITAR_TOKEN_LEGADO != 'false' (cai so na fase C3). Emergencia: nunca.
//   2. REDE_ACOES_ENABLED (so derrubar/MAC/senha; ONU tem FTTX_ESCRITA_HABILITADA)
//      -> 503 `rede_desligada`.
//   3. REDE_ACOES_SO_DONO (padrao true) — so acesso total age ate o protocolo de
//      primeiro uso passar -> 403 `so_dono`. So nas acoes NOVAS (/api/rede/*);
//      as rotas de ONU de hoje nao mudam para quem ja as usa (item 2 da revisao).
//   4. REDE_ESCRITA_POPS (padrao: todos, resposta 3 do dono) — POP do alvo fora
//      da lista, para quem nao tem acesso total -> 403 `pop_sem_escrita`.
//   5. disjuntor global pausado, para quem nao tem acesso total -> 503 `rede_pausada`.
//
// Recargas (limite de taxa) em memoria do processo — o bot e uma instancia so.
// =====================================================
'use strict';

const disjuntor = require('./disjuntorRede');

const semAcento = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

const acoesLigadas = () => process.env.REDE_ACOES_ENABLED === 'true';
const soDono = () => process.env.REDE_ACOES_SO_DONO !== 'false';

/** null = todos os POPs; lista = so estes (nome ou id do sgp_pops). */
function popsDeEscrita() {
    const v = String(process.env.REDE_ESCRITA_POPS ?? '').trim();
    if (!v || v === '*' || /^tod[oa]s$/i.test(v)) return null;
    return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function popLiberado(pop) {
    const lista = popsDeEscrita();
    if (lista === null) return true;
    if (!pop) return false;
    const candidatos = typeof pop === 'object' ? [pop.nome, pop.id, pop.docId] : [pop];
    const ok = new Set(lista.map(semAcento));
    return candidatos.some((c) => c !== undefined && c !== null && ok.has(semAcento(c)));
}

const acessoTotal = (req) => Boolean(req?.acesso?.acessoTotal);
const ehPessoa = (req) => {
    const a = req?.ator;
    return Boolean(a && a.id && !a.legado && !a.emergencia);
};
const legadoAceito = () => process.env.ACEITAR_TOKEN_LEGADO !== 'false';

const RECUSA = {
    pessoa_obrigatoria: [403, 'Acao de rede so por pessoa com login proprio (token antigo e entrada de emergencia nao agem na rede)'],
    rede_desligada: [503, 'As acoes de rede estao desligadas (REDE_ACOES_ENABLED)'],
    so_dono: [403, 'Por enquanto so o dono/administrador age na rede (protocolo de primeiro uso em andamento)'],
    pop_sem_escrita: [403, 'A escrita de rede ainda nao esta liberada neste POP'],
    rede_pausada: [503, 'Escrita de rede pausada pelo disjuntor (acoes demais em pouco tempo). O dono foi avisado.'],
};

const recusa = (codigo, extra = {}) => ({ status: RECUSA[codigo][0], corpo: { ok: false, erro: RECUSA[codigo][1], codigo, ...extra } });

/**
 * Barra ou libera uma escrita de rede. `popDe` (opcional, async) da o POP do
 * alvo; so e chamado se a lista de POPs estiver restrita e a pessoa nao tiver
 * acesso total. Devolve null (libera) ou { status, corpo }.
 */
async function barrar(req, { flagRede = true, exigeSoDono = true, aceitaLegado = false, respeitaDisjuntor = true, popDe = null } = {}) {
    const legadoOk = aceitaLegado && legadoAceito() && req?.ator?.legado === true;
    if (!ehPessoa(req) && !legadoOk) return recusa('pessoa_obrigatoria');
    if (flagRede && !acoesLigadas()) return recusa('rede_desligada');
    if (acessoTotal(req)) return null;
    if (exigeSoDono && soDono()) return recusa('so_dono');
    if (popsDeEscrita() !== null) {
        const pop = popDe ? await popDe() : null;
        if (!popLiberado(pop)) return recusa('pop_sem_escrita');
    }
    const p = respeitaDisjuntor ? disjuntor.pausado() : null;
    if (p) return recusa('rede_pausada', { ate: p.ate });
    return null;
}

// ─────────────────────────────────────────────────────
// Recargas
// ─────────────────────────────────────────────────────

const marcas = new Map();   // chave -> [timestamps]
let relogio = () => Date.now();

function recentes(chave, janelaMs) {
    const corte = relogio() - janelaMs;
    const l = (marcas.get(chave) || []).filter((t) => t > corte);
    if (l.length) marcas.set(chave, l); else marcas.delete(chave);
    return l;
}

/** Cabe mais uma em `janelaMs`? { ok } ou { ok:false, esperaS }. Nao marca. */
function cabe(chave, max, janelaMs) {
    const l = recentes(chave, janelaMs);
    if (l.length < max) return { ok: true };
    return { ok: false, esperaS: Math.max(1, Math.ceil((l[l.length - max] + janelaMs - relogio()) / 1000)) };
}

let seq = 0;
/** Marca uma vez (reserva). Devolve o token para `desmarcar` se a acao nao sair. */
function marcar(chave) {
    const l = marcas.get(chave) || [];
    const t = relogio() + (++seq % 1000) / 1000;   // unico: desmarcar tira so a sua
    l.push(t);
    marcas.set(chave, l.slice(-50));
    return t;
}

/** Desfaz a reserva (nada foi enviado ao SGP). */
function desmarcar(chave, token) {
    const l = marcas.get(chave);
    if (!l || token === undefined || token === null) return;
    const i = l.indexOf(token);
    if (i >= 0) l.splice(i, 1);
    if (!l.length) marcas.delete(chave);
}

// Tetos do plano (decisoes e trade-offs, "Recargas").
const RECARGAS = {
    derrubarLogin: { max: 1, janelaMs: 2 * 60 * 1000 },     // por login, todo mundo
    derrubarPessoa: { max: 10, janelaMs: 10 * 60 * 1000 },  // por pessoa sem acesso total
    resetOnu: { max: 1, janelaMs: 5 * 60 * 1000 },          // por ONU, todo mundo
    macPessoa: { max: 5, janelaMs: 60 * 60 * 1000 },        // por pessoa sem acesso total
    senhaPessoa: { max: 10, janelaMs: 10 * 60 * 1000 },     // ver senha, por pessoa (todo mundo)
};

// Aviso ao dono quando alguem passa de uma recarga sensivel (ver senha): uma vez
// por janela por chave, para nao virar spam no WhatsApp.
const avisadoEm = new Map();
let avisar = (evento, texto) => require('./avisoDono').avisar(evento, texto);

function avisarUmaVez(chave, janelaMs, evento, texto) {
    const agora = relogio();
    const ultimo = avisadoEm.get(chave);
    if (ultimo !== undefined && agora - ultimo < janelaMs) return false;
    avisadoEm.set(chave, agora);
    Promise.resolve().then(() => avisar(evento, texto)).catch((e) => console.error('⚠️ aviso de recarga:', e.message));
    return true;
}

function _reiniciar({ relogio: r = null, avisar: a = null } = {}) {
    marcas.clear();
    avisadoEm.clear();
    relogio = r || (() => Date.now());
    avisar = a || ((evento, texto) => require('./avisoDono').avisar(evento, texto));
}

module.exports = {
    barrar, recusa, acoesLigadas, soDono, popsDeEscrita, popLiberado, acessoTotal, ehPessoa,
    cabe, marcar, desmarcar, avisarUmaVez, legadoAceito, RECARGAS, RECUSA, _reiniciar,
};
