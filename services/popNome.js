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

/** POPs distintos da lista cujo `campo` e exatamente `valor`. */
const comCampo = (valor, pops, campo) => distintos(pops.filter((p) => !vazio(p[campo]) && semAcento(p[campo]) === semAcento(valor)));

/**
 * O POP da lista que um objeto { id, docId, nome } representa. O id decide:
 * docId preenchido acha por docId SO; sem ele, o id acha pelo id do SGP (ou,
 * sem nenhum, pelo docId). Id preenchido que nao acha UM POP conhecido = null,
 * mesmo que o nome case com algum; o nome, se resolver, tem que dar no mesmo POP.
 * Sem id nem docId, vale o nome (POP da lista do painel: { nome: 'JME' }).
 */
function resolverObjeto(pop, pops) {
    if (!pop || typeof pop !== 'object' || !Array.isArray(pops)) return null;
    let achado = null;
    if (!vazio(pop.docId)) {
        const r = comCampo(pop.docId, pops, 'docId');
        if (r.length !== 1) return null;
        achado = r[0];
        // id diferente do docId (copia do SGP): tem que ser o id deste mesmo POP.
        if (!vazio(pop.id) && semAcento(pop.id) !== semAcento(pop.docId)
            && semAcento(pop.id) !== semAcento(achado.id) && semAcento(pop.id) !== semAcento(achado.docId)) return null;
    } else if (!vazio(pop.id)) {
        let r = comCampo(pop.id, pops, 'id');
        if (!r.length) r = comCampo(pop.id, pops, 'docId');
        if (r.length !== 1) return null;
        achado = r[0];
    }
    if (vazio(pop.nome)) return achado;
    const peloNome = resolverPop(pop.nome, pops);
    if (!achado) return peloNome;
    return peloNome && chave(peloNome) !== chave(achado) ? null : achado;
}

/** `pop` (string ou objeto) resolvido contra a lista. */
const resolver = (pop, pops) => (pop && typeof pop === 'object' ? resolverObjeto(pop, pops) : resolverPop(pop, pops));

/**
 * `valor` (o que o usuario/painel tem: "JME", "JME-PE", id) identifica `pop`
 * (string ou objeto)? Exato contra os campos do proprio `pop` vale; o resto, so
 * pela lista conhecida (regra do topo). Objeto com id/docId e lista conhecida:
 * o id decide — o nome do objeto nao casa sozinho (id desconhecido = fora).
 */
function casaPop(valor, pop, listaPops) {
    if (vazio(valor) || !pop) return false;
    // Lista vazia (sgp_pops ainda nao sincronizado) = sem lista: so o exato, nome incluso.
    const pops = Array.isArray(listaPops) && listaPops.length ? listaPops : null;
    const alvo = semAcento(valor);
    const temId = typeof pop === 'object' && (!vazio(pop.id) || !vazio(pop.docId));
    const campos = typeof pop !== 'object' ? [pop]
        : (temId && Array.isArray(pops) ? [pop.id, pop.docId] : [pop.nome, pop.id, pop.docId]);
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
// vaza para outro). UMA lista para a porta e para os filtros da gestao/rede.
// Cache de 60 s: a sincronizacao do SGP limpa ao gravar `sgp_pops`
// (services/sgpEspelho.js); escrita por outro caminho (outro processo, console)
// vale em ate 60 s. Nesse intervalo a lista velha so pode TIRAR acesso: POP novo
// nao esta nela, entao nao casa por resolucao; e o curto que ficou ambiguo
// continua apontando o MESMO POP (o docId que segue para a consulta).
const caches = new WeakMap();

/**
 * { pops, completa }: `pops` = [{ id, docId, nome }] de `sgp_pops` (ate o teto);
 * `completa` = false se a colecao passou do teto.
 */
async function carregarLista(db) {
    const c = caches.get(db);
    if (c && c.ate > Date.now()) return c.lista;
    const snap = await db.collection('sgp_pops').limit(LIMITE_POPS + 1).get();
    const completa = snap.docs.length <= LIMITE_POPS;
    const pops = snap.docs.slice(0, LIMITE_POPS).map((d) => {
        const dados = d.data() || {};
        // id cru (numero no SGP): quem compara usa semAcento(String).
        return { id: dados.id ?? d.id, docId: String(d.id), nome: dados.pop ?? dados.nome ?? null };
    });
    if (!completa) console.error(`⚠️ sgp_pops passou de ${LIMITE_POPS}: so o nome/id exato de POP vale`);
    const lista = { pops, completa };
    caches.set(db, { ate: Date.now() + CACHE_MS, lista });
    return lista;
}

/**
 * A lista para a regra do curto, ou null se ela passou do teto (lista
 * incompleta nao prova que um curto e unico: so o exato vale).
 */
async function carregarPops(db) {
    const { pops, completa } = await carregarLista(db);
    return completa ? pops : null;
}

// POP ja resolvido e conferido pela porta (popParaLista): segue marcado com o
// docId, e a consulta de baixo acha por docId SO — sem cair no id do SGP ou no
// nome de outro POP (docId "1" de um e id 1 de outro nao viram ambiguidade).
const MARCA_DOCID = 'docid:';
const marcarDocId = (docId) => `${MARCA_DOCID}${docId}`;
const docIdMarcado = (valor) => (typeof valor === 'string' && valor.startsWith(MARCA_DOCID) ? valor.slice(MARCA_DOCID.length) : null);

/**
 * POP resolvido contra a lista de `carregarLista`: valor marcado = por docId so;
 * lista incompleta = so exato (nome/id/docId).
 */
function resolverNaLista(valor, { pops, completa }) {
    const docId = docIdMarcado(valor);
    if (docId !== null) return pops.find((p) => String(p.docId) === docId) || null;
    if (completa) return resolverPop(valor, pops);
    if (vazio(valor)) return null;
    const alvo = semAcento(valor);
    const exatos = distintos(pops.filter((p) => exatosDe(p).includes(alvo)));
    return exatos.length === 1 ? exatos[0] : null;
}

module.exports = {
    semAcento, nomeCurto, resolverPop, resolverObjeto, resolver, casaPop, chavesDoPop, curtoUnico,
    carregarPops, carregarLista, resolverNaLista, marcarDocId, docIdMarcado, LIMITE_POPS,
    limparCache: (db) => caches.delete(db),
};
