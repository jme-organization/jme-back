// services/popNome.js
// Regra UNICA de "este texto identifica este POP?" (issue #11). O painel manda e
// guarda o POP pelo nome curto ("JME", "OURO"), a copia do SGP guarda o nome
// completo ("JME-PE"). Quem compara POP — a porta de acesso (popPermitido,
// popParaLista), o filtro `?pop=` do atendimento, da gestao e da fttx — usa esta
// regra, nunca uma copia propria.
//
// Regra (checagem de SEGURANCA, nao alargar):
//   1. Casamento exato (sem acento/caixa) com o nome, o id ou o docId de UM POP
//      da lista conhecida. Exato em mais de um POP = nenhum.
//   2. Sem exato: nome curto = o que vem antes do primeiro "-" do nome. So vale
//      se UM POP so da lista tem esse curto; dois POPs com o mesmo curto = o
//      curto nao identifica nenhum dos dois.
//   3. POP fora da lista conhecida nunca casa por resolucao (lista velha ou
//      truncada so tira acesso, nunca da).
'use strict';

const LIMITE_POPS = 200;
const CACHE_MS = 60 * 1000;

const semAcento = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const nomeCurto = (nome) => semAcento(nome).split('-')[0].trim();
const vazio = (v) => v === undefined || v === null || String(v).trim() === '';
const chave = (p) => String(p.docId ?? p.id);

/** Os nomes/ids exatos de um POP da lista. */
const exatosDe = (p) => [p.nome, p.id, p.docId].filter((v) => !vazio(v)).map(semAcento);

/** POPs distintos (por docId/id) de uma lista. */
function distintos(lista) {
    const vistos = new Map();
    for (const p of lista) vistos.set(chave(p), p);
    return [...vistos.values()];
}

/** O curto do nome deste POP e unico na lista? */
function curtoUnico(pop, pops) {
    if (!pop || vazio(pop.nome) || !Array.isArray(pops)) return false;
    const c = nomeCurto(pop.nome);
    return Boolean(c) && distintos(pops.filter((p) => !vazio(p.nome) && nomeCurto(p.nome) === c)).length === 1;
}

/**
 * O POP da lista que `valor` (nome completo, nome curto, id ou docId) identifica,
 * ou null (desconhecido, ambiguo, ou sem lista).
 */
function resolverPop(valor, pops) {
    if (vazio(valor) || !Array.isArray(pops)) return null;
    const alvo = semAcento(valor);
    const exatos = distintos(pops.filter((p) => exatosDe(p).includes(alvo)));
    if (exatos.length) return exatos.length === 1 ? exatos[0] : null;
    const porCurto = distintos(pops.filter((p) => !vazio(p.nome) && nomeCurto(p.nome) === alvo));
    return porCurto.length === 1 ? porCurto[0] : null;
}

/**
 * O POP da lista que um objeto { id, docId, nome } representa. Todos os campos
 * preenchidos que resolvem tem que dar no MESMO POP; senao null.
 */
function resolverObjeto(pop, pops) {
    if (!pop || typeof pop !== 'object' || !Array.isArray(pops)) return null;
    let achado = null;
    for (const v of [pop.docId, pop.id, pop.nome]) {
        if (vazio(v)) continue;
        const r = resolverPop(v, pops);
        if (!r) continue;
        if (achado && chave(achado) !== chave(r)) return null;
        achado = r;
    }
    return achado;
}

/** `pop` (string ou objeto) resolvido contra a lista. */
const resolver = (pop, pops) => (pop && typeof pop === 'object' ? resolverObjeto(pop, pops) : resolverPop(pop, pops));

/**
 * `valor` (o que o usuario/painel tem: "JME", "JME-PE", id) identifica `pop`
 * (string ou objeto)? Exato contra os campos do proprio `pop` sempre vale; o
 * resto, so pela lista conhecida (regra do topo).
 */
function casaPop(valor, pop, pops) {
    if (vazio(valor) || !pop) return false;
    const alvo = semAcento(valor);
    const campos = typeof pop === 'object' ? [pop.nome, pop.id, pop.docId] : [pop];
    if (campos.some((c) => !vazio(c) && semAcento(c) === alvo)) return true;
    const deValor = resolverPop(valor, pops);
    const doPop = deValor ? resolver(pop, pops) : null;
    return Boolean(doPop) && chave(deValor) === chave(doPop);
}

/**
 * Tudo que identifica o POP nos dados gravados (nome, id, docId e o curto,
 * este so quando unico na lista), sem acento. Para filtrar eventos/registros.
 */
function chavesDoPop(pop, pops) {
    const saida = new Set(exatosDe(pop));
    if (curtoUnico(pop, pops)) saida.add(nomeCurto(pop.nome));
    return saida;
}

// Lista de POPs da copia do SGP, por banco (WeakMap: banco falso de teste nao
// vaza para outro). Cache curto: POP novo/renomeado vale em ate 1 min.
const caches = new WeakMap();

/**
 * [{ id, docId, nome }] de `sgp_pops`, ou null se a colecao passar do teto
 * (lista incompleta nao serve para provar que um curto e unico).
 */
async function carregarPops(db) {
    const c = caches.get(db);
    if (c && c.ate > Date.now()) return c.pops;
    const snap = await db.collection('sgp_pops').limit(LIMITE_POPS + 1).get();
    let pops = snap.docs.map((d) => {
        const dados = d.data() || {};
        return { id: String(dados.id ?? d.id), docId: String(d.id), nome: dados.pop ?? dados.nome ?? null };
    });
    if (pops.length > LIMITE_POPS) {
        console.error(`⚠️ sgp_pops passou de ${LIMITE_POPS}: nome curto de POP desligado`);
        pops = null;
    }
    caches.set(db, { ate: Date.now() + CACHE_MS, pops });
    return pops;
}

module.exports = {
    semAcento, nomeCurto, resolverPop, resolverObjeto, resolver, casaPop, chavesDoPop, curtoUnico, carregarPops,
    LIMITE_POPS, _limparCache: (db) => caches.delete(db),
};
