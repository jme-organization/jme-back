// services/gestao/rede.js
// =====================================================
// Leitura do que a coleta de rede grava (Fase B) — SOMENTE LEITURA.
//
//   sessoes_agora/atual          foto das sessoes (5 em 5 min)
//   sessoes_serie/{dia}          baldes de 5 min do dia BRT + quedas do dia
//   sessoes_eventos/{id}         1 doc por queda confirmada
//   onu_sinal_hist/{dia}_{11|23} sinal das ONUs por coleta
//   config/rede_sinal_turno      ponteiro da ultima coleta de sinal + resumo
//
// Toda consulta tem `limit`. Quem escreve: services/redeOnline.js e
// services/redeSinal.js. Plano: .specs/planos/online-e-quedas.md
// =====================================================
'use strict';

const redeOnline = require('../redeOnline');
const redeSinal = require('../redeSinal');
const { diaBRT } = require('../sgpEspelho');

const FRESCO_MS = 15 * 60 * 1000;
const SINAL_VALIDO_MS = 48 * 60 * 60 * 1000;
const LIMITE_EVENTOS = 1000;
const DIAS_SINAL = 7;
const DIA_OK = /^\d{4}-\d{2}-\d{2}$/;
const POR_QUEDAS = ['pon', 'rua', 'pop'];
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;

const semAcento = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/**
 * Resolve o `pop` da query contra `sgp_pops`: id, nome completo ("JME-PE") ou
 * nome curto (antes do primeiro "-", "JME"), sem diferenciar caixa/acento.
 * Devolve { valores: Set<string semAcento> } (tudo que identifica o POP nos
 * eventos/ONUs), `{ valores: null }` sem filtro, ou { erro: 'pop_desconhecido' }.
 */
async function resolverFiltroPop(db, pop) {
    if (pop === undefined || pop === null || String(pop).trim() === '') return { valores: null };
    const alvo = semAcento(pop);
    const curto = (n) => semAcento(String(n).split('-')[0]);
    const pops = await require('./clientes').carregarPops(db);
    const achado = pops.find((p) => [semAcento(p.nome), semAcento(p.id), semAcento(p.docId)].includes(alvo))
        || pops.find((p) => curto(p.nome) === alvo);
    if (!achado) return { erro: 'pop_desconhecido' };
    return { valores: new Set([achado.nome, curto(achado.nome), achado.id, achado.docId].map(semAcento).filter(Boolean)) };
}

async function lerDoc(db, colecao, id) {
    try {
        const d = await db.collection(colecao).doc(id).get();
        return d.exists ? (d.data() || {}) : null;
    } catch (_) {
        return null;
    }
}

const lerAtual = (db) => lerDoc(db, redeOnline.COL_AGORA, redeOnline.DOC_AGORA);

function fresco(atual, agora = Date.now()) {
    const t = Date.parse(atual?.lido_em || '');
    return Number.isFinite(t) && agora - t <= FRESCO_MS;
}

/** Ponto da serie: dia BRT + "HHMM" -> ISO UTC. */
function emDoBalde(dia, hhmm) {
    const ms = Date.parse(`${dia}T${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}:00Z`) + 3 * 60 * 60 * 1000;
    return new Date(ms).toISOString();
}

function pontosDaSerie(doc, dia) {
    if (!doc || !doc.b) return [];
    return Object.entries(doc.b).map(([hhmm, v]) => ({ em: emDoBalde(dia, hhmm), total: v?.t ?? null, por_pop: v?.p || {} }));
}

// ─────────────────────────────────────────────────────
// /metricas: campos ao vivo (fora do cache pesado)
// ─────────────────────────────────────────────────────

/**
 * Acrescenta online ao vivo, quedas de hoje, serie 24h e ONUs criticas na
 * resposta de `/metricas`. So chamado com REDE_ONLINE_ENABLED=true. Nao muta
 * `valor` (que pode ser o objeto do cache). 4 leituras.
 */
async function camposMetricas(db, valor, { agora = Date.now() } = {}) {
    const hoje = diaBRT(agora);
    const ontem = redeOnline.diasAntes(hoje, 1);
    const [atual, serieHoje, serieOntem, sinal] = await Promise.all([
        lerAtual(db),
        lerDoc(db, redeOnline.COL_SERIE, hoje),
        lerDoc(db, redeOnline.COL_SERIE, ontem),
        lerDoc(db, 'config', redeSinal.DOC_TURNO),
    ]);
    const saida = { ...valor, pops: (valor.pops || []).map((p) => ({ ...p })), totais: { ...valor.totais } };
    const semDado = new Set(valor.sem_dado || []);

    if (fresco(atual, agora)) {
        const porPop = atual.por_pop || {};
        saida.totais.online = Number(atual.total) || 0;
        for (const p of saida.pops) p.online = Number(porPop[p.nome]) || 0;
        saida.online_origem = 'ao_vivo';
        saida.online_em = atual.lido_em;
    } else {
        saida.online_origem = 'copia';
        saida.online_em = valor.sessoes_em ?? null;
    }

    if (serieHoje) {
        const porPop = serieHoje.quedas_por_pop || {};
        saida.quedas_hoje = Number(serieHoje.quedas) || 0;
        for (const p of saida.pops) p.quedas_hoje = Number(porPop[p.nome]) || 0;
        semDado.delete('quedas_hoje');
    }

    const corte = agora - 24 * 60 * 60 * 1000;
    const serie = [...pontosDaSerie(serieOntem, ontem), ...pontosDaSerie(serieHoje, hoje)]
        .filter((p) => Date.parse(p.em) > corte && Date.parse(p.em) <= agora)
        .sort((a, b) => a.em.localeCompare(b.em));
    if (serie.length) {
        saida.serie_online_24h = serie;
        semDado.delete('serie_online_24h');
    }

    const coletado = Date.parse(sinal?.coletado_em || '');
    if (sinal?.ultimo && Number.isFinite(coletado) && agora - coletado <= SINAL_VALIDO_MS) {
        const porPop = sinal.criticas_por_pop || {};
        saida.onus_criticas = Number(sinal.criticas) || 0;
        saida.onus_criticas_em = sinal.coletado_em;
        for (const p of saida.pops) p.onus_criticas = Number(porPop[p.nome]) || 0;
        semDado.delete('onus_criticas');
    }

    saida.sem_dado = [...semDado];
    return saida;
}

// ─────────────────────────────────────────────────────
// Agrupar e ficha
// ─────────────────────────────────────────────────────

/**
 * Situacao ao vivo de um conjunto de logins (1 leitura de `atual`, ja lida).
 * Devolve { online, caidos } ou null sem dado fresco.
 */
function situacao(atual, agora) {
    if (!fresco(atual, agora)) return null;
    const online = new Set((atual.logins || []).map((l) => String(l).toLowerCase()));
    const caidos = new Set(Object.keys(atual.ausentes || {}));
    for (const [l, e] of Object.entries(atual.eventos || {})) if (e && !e.voltou_em) caidos.add(l);
    return { online, caidos, lido_em: atual.lido_em };
}

/** Preenche `online`/`caidos_agora`/`online_em` dos grupos (muta `grupos`). */
async function marcarGrupos(db, grupos, loginsDoGrupo, { agora = Date.now() } = {}) {
    const atual = await lerAtual(db);
    const s = situacao(atual, agora);
    for (const g of grupos) {
        const lista = loginsDoGrupo.get(g) || [];
        if (!s) {
            g.online = null;
            g.caidos_agora = null;
            g.online_em = atual?.lido_em ?? null;
            continue;
        }
        let on = 0;
        let caidos = 0;
        for (const logins of lista) {
            const ls = logins.map((l) => l.toLowerCase());
            if (ls.some((l) => s.online.has(l))) on++;
            else if (ls.some((l) => s.caidos.has(l))) caidos++;
        }
        g.online = on;
        g.caidos_agora = caidos;
        g.online_em = s.lido_em;
    }
}

/** Ultima queda de qualquer um dos logins (indice login ASC + caiu_em DESC). */
async function ultimaQueda(db, logins) {
    const ls = [...new Set(logins.map((l) => String(l).trim().toLowerCase()).filter(Boolean))].slice(0, 10);
    if (!ls.length) return null;
    try {
        const snap = await db.collection(redeOnline.COL_EVENTOS)
            .where('login', 'in', ls).orderBy('caiu_em', 'desc').limit(1).get();
        if (snap.empty) return null;
        const e = snap.docs[0].data() || {};
        return { caiu_em: e.caiu_em ?? null, voltou_em: e.voltou_em ?? null, duracao_min: e.duracao_min ?? null, em_massa: e.em_massa === true };
    } catch (e) {
        console.error('⚠️ ficha: ultima queda nao lida —', e.message);
        return null;
    }
}

/**
 * Conexao da ficha com a coleta ligada. Com dado fresco: `origem:'ao_vivo'`.
 * Sem dado fresco: devolve null (a ficha cai na copia) — a `ultima_queda`
 * entra do mesmo jeito.
 */
async function conexaoAoVivo(db, logins, { agora = Date.now() } = {}) {
    const [atual, queda] = await Promise.all([lerAtual(db), ultimaQueda(db, logins)]);
    const s = situacao(atual, agora);
    if (!s) return { aoVivo: null, ultima_queda: queda };
    const ls = logins.map((l) => l.toLowerCase());
    const conectado = ls.some((l) => s.online.has(l));
    let visto = null;
    if (conectado) visto = s.lido_em;
    else {
        for (const l of ls) {
            const a = atual.ausentes?.[l];
            const e = atual.eventos?.[l];
            const v = a || (e && !e.voltou_em ? e.caiu_em : null);
            if (v && (!visto || v > visto)) visto = v;
        }
        if (!visto && queda?.caiu_em && !queda.voltou_em) visto = queda.caiu_em;
    }
    return {
        aoVivo: {
            disponivel: true,
            origem: 'ao_vivo',
            conectado,
            visto_em: visto,
            atualizado_em: s.lido_em,
            ultima_queda: queda,
        },
        ultima_queda: queda,
    };
}

// ─────────────────────────────────────────────────────
// Rotas novas
// ─────────────────────────────────────────────────────

/**
 * Rua provavel de um grupo de PON: a gravada nos eventos (a mais repetida entre
 * eles), senao o mapa em memoria do coletor (evento de antes de 08/12/2026).
 * Sem nenhum dos dois: nulos.
 */
function ruaDoGrupoPon(nomePon, eventos) {
    const conta = new Map();
    for (const e of eventos) {
        if (!e.rua_provavel) continue;
        const atual = conta.get(e.rua_provavel) || { n: 0, fracao: null };
        atual.n++;
        if (e.rua_fracao && typeof e.rua_fracao.qtd === 'number' && typeof e.rua_fracao.total === 'number') atual.fracao = e.rua_fracao;
        conta.set(e.rua_provavel, atual);
    }
    let melhor = null;
    for (const [rua, v] of conta) if (!melhor || v.n > melhor[1].n) melhor = [rua, v];
    if (melhor) return { rua_provavel: melhor[0], rua_fracao: melhor[1].fracao };
    const mapa = redeOnline.coletorAtual()?.mapa?.();
    if (mapa && nomePon && nomePon !== 'sem_dado') return redeOnline.ruaDaPon(mapa, nomePon);
    return { rua_provavel: null, rua_fracao: null };
}

/**
 * GET /api/gestao/rede/quedas?dia=&pop=&por=pon|rua|pop (padrao pon) e
 * `abertas=1` (quedas sem `voltou_em` agora, de qualquer dia; `dia` e ignorado). Grupo de
 * PON leva `rua_provavel` ("Rua X (Bairro)") e `rua_fracao` ({ qtd, total }: quantos
 * clientes da PON inteira estao cadastrados nela); nos outros grupos, nulos.
 */
/**
 * Ids dos eventos ABERTOS agora (sem `voltou_em`), qualquer que seja o dia em
 * que comecaram: da memoria do coletor se ele roda neste processo, senao do
 * `sessoes_agora/atual` (1 leitura). O coletor ja tira da lista o evento aberto
 * ha mais de 7 dias (`fechado_por:'expirou'`), entao isso nao cresce sem fim.
 */
async function idsAbertos(db, agora = Date.now()) {
    const est = redeOnline.coletorAtual()?._estado;
    if (est && est.carregado && est.anteriores) {
        const lido = est.ultimaOkMs ? new Date(est.ultimaOkMs).toISOString() : null;
        // Mesma regra do espelho: ultima rodada boa ha mais de 15 min = velho.
        const velho = !fresco({ lido_em: lido }, agora);
        return { ids: [...est.eventos.values()].filter((e) => e && !e.voltou_em).map((e) => e.id), origem: velho ? 'memoria_velha' : 'memoria', obsoleto: velho, lido_em: lido };
    }
    const atual = await lerAtual(db);
    if (!atual) return { ids: [], origem: 'sem_coleta', obsoleto: true, lido_em: null };
    const ids = Object.values(atual.eventos || {}).filter((e) => e && e.id && !e.voltou_em).map((e) => e.id);
    const velho = !fresco(atual, agora);
    return { ids, origem: velho ? 'espelho_velho' : 'espelho', obsoleto: velho, lido_em: atual.lido_em ?? null };
}

// Resultado de `abertas=1` por (foto, pop, por): a foto (lido_em) muda uma vez
// por rodada da coleta (5 min), entao o painel abrindo varias vezes nao relê
// os eventos. So guarda as entradas da foto mais nova.
const cacheAbertas = { lido: null, porChave: new Map() };
const CACHE_ABERTAS_MAX = 50;
function lerCacheAbertas(lido, chave) {
    return lido && cacheAbertas.lido === lido ? cacheAbertas.porChave.get(chave) || null : null;
}
function gravarCacheAbertas(lido, chave, valor) {
    if (!lido) return;
    if (cacheAbertas.lido !== lido) { cacheAbertas.lido = lido; cacheAbertas.porChave.clear(); }
    if (cacheAbertas.porChave.size >= CACHE_ABERTAS_MAX) cacheAbertas.porChave.clear();
    cacheAbertas.porChave.set(chave, valor);
}

/** Docs dos eventos por id, em lotes de 100 (getAll), no maximo LIMITE_EVENTOS. */
async function lerEventosPorId(db, ids) {
    const docs = [];
    const lista = [...new Set(ids)].filter((id) => ID_SEGURO.test(String(id))).slice(0, LIMITE_EVENTOS);
    for (let i = 0; i < lista.length; i += 100) {
        const refs = lista.slice(i, i + 100).map((id) => db.collection(redeOnline.COL_EVENTOS).doc(id));
        docs.push(...(await db.getAll(...refs)).filter((d) => d.exists));
    }
    return { docs, truncado: new Set(ids).size > LIMITE_EVENTOS };
}

async function listarQuedas(db, { dia, pop, por, abertas = false, agora = Date.now() } = {}) {
    const alvo = abertas ? null : (dia === undefined || dia === null || dia === '' ? diaBRT(agora) : String(dia).trim());
    if (!abertas && !DIA_OK.test(alvo)) return { erro: 'dia_invalido' };
    const chave = por === undefined || por === null || por === '' ? 'pon' : String(por).trim().toLowerCase();
    if (!POR_QUEDAS.includes(chave)) return { erro: 'por_quedas_invalido' };
    const resolvido = await resolverFiltroPop(db, pop);
    if (resolvido.erro) return { erro: resolvido.erro };
    const filtroPop = resolvido.valores;

    let docs;
    let truncado;
    let fonte = null;
    let chaveCache = null;
    if (abertas) {
        const a = await idsAbertos(db, agora);
        chaveCache = `${a.origem}|${semAcento(pop)}|${chave}`;
        const guardado = lerCacheAbertas(a.lido_em, chaveCache);
        // `obsoleto` depende do relogio, nao da foto: recalcula sempre.
        if (guardado) return { ...guardado, origem: a.origem, obsoleto: a.obsoleto };
        const r = await lerEventosPorId(db, a.ids);
        // Corrida com a rodada (voltou entre a foto e a leitura) e evento expirado: fora.
        docs = r.docs.filter((d) => { const e = d.data() || {}; return !e.voltou_em && !e.fechado_por; });
        truncado = r.truncado;
        fonte = a;
    } else {
        const snap = await db.collection(redeOnline.COL_EVENTOS).where('dia', '==', alvo).limit(LIMITE_EVENTOS).get();
        docs = snap.docs;
        truncado = snap.size >= LIMITE_EVENTOS;
    }
    const eventos = docs.map((d) => {
        const e = d.data() || {};
        return {
            id: d.id,
            login: e.login ?? null,
            contrato_id: e.contrato_id ?? null,
            pop: e.pop ?? null,
            pon: e.pon ?? null,
            rua: e.rua ?? null,
            bairro: e.bairro ?? null,
            rua_provavel: e.rua_provavel ?? null,
            rua_fracao: e.rua_fracao ?? null,
            caiu_em: e.caiu_em ?? null,
            confirmada_em: e.confirmada_em ?? null,
            voltou_em: e.voltou_em ?? null,
            duracao_min: e.duracao_min ?? null,
            oscilacoes: e.oscilacoes || 0,
            em_massa: e.em_massa === true,
        };
    }).filter((e) => !filtroPop || filtroPop.has(semAcento(e.pop)));

    const grupos = new Map();
    for (const e of eventos) {
        let nome = chave === 'pon' ? e.pon : chave === 'pop' ? e.pop : (e.rua ? (e.bairro ? `${e.rua} (${e.bairro})` : e.rua) : null);
        nome = nome ? String(nome) : 'sem_dado';
        const k = semAcento(nome);
        if (!grupos.has(k)) grupos.set(k, { chave: nome, total: 0, abertos: 0, em_massa: 0, eventos: [] });
        const g = grupos.get(k);
        g.total++;
        if (!e.voltou_em) g.abertos++;
        if (e.em_massa) g.em_massa++;
        g.eventos.push(e);
    }
    for (const g of grupos.values()) {
        g.eventos.sort((a, b) => String(b.caiu_em).localeCompare(String(a.caiu_em)));
        Object.assign(g, chave === 'pon' ? ruaDoGrupoPon(g.chave, g.eventos) : { rua_provavel: null, rua_fracao: null });
    }
    const lista = [...grupos.values()].sort((a, b) => b.total - a.total || a.chave.localeCompare(b.chave));
    const saida = {
        dia: alvo,
        por: chave,
        ...(abertas ? { abertas: true, origem: fonte.origem, obsoleto: fonte.obsoleto, lido_em: fonte.lido_em } : {}),
        total: eventos.length,
        abertos: eventos.filter((e) => !e.voltou_em).length,
        em_massa: eventos.filter((e) => e.em_massa).length,
        grupos: lista,
        truncado,
    };
    if (abertas) gravarCacheAbertas(fonte.lido_em, chaveCache, saida);
    return saida;
}

function linhaOnu(serial, v) {
    const [rx, tx, oltRx, login, pon, pop] = Array.isArray(v) ? v : [];
    return { serial, login: login ?? null, pon: pon ?? null, pop: pop ?? null, rx: rx ?? null, tx: tx ?? null, olt_rx: oltRx ?? null };
}

/** GET /api/gestao/rede/onus-criticas?pop= — ultima coleta de sinal. 2 leituras. */
async function onusCriticas(db, { pop } = {}) {
    const resolvido = await resolverFiltroPop(db, pop);
    if (resolvido.erro) return { erro: resolvido.erro };
    const filtroPop = resolvido.valores;
    const ponteiro = await lerDoc(db, 'config', redeSinal.DOC_TURNO);
    const doc = ponteiro?.ultimo ? await lerDoc(db, redeSinal.COL_HIST, ponteiro.ultimo) : null;
    if (!doc) return { disponivel: false, motivo: 'sem_coleta', limites: redeSinal.LIMITES };
    const degradou = new Set(doc.degradou || []);
    const contagem = { total_onus: 0, criticas: 0, atencao: 0, degradadas: 0, sem_sinal: 0 };
    const onus = [];
    for (const [serial, v] of Object.entries(doc.onus || {})) {
        const l = linhaOnu(serial, v);
        if (filtroPop && !filtroPop.has(semAcento(l.pop))) continue;
        contagem.total_onus++;
        let nivel = redeSinal.classificar(l.rx);
        if (nivel !== 'critico' && nivel !== 'sem_sinal' && degradou.has(serial)) nivel = 'degradou';
        if (nivel === 'sem_sinal') { contagem.sem_sinal++; continue; }
        if (nivel === 'ok') continue;
        if (nivel === 'critico') contagem.criticas++;
        else if (nivel === 'degradou') contagem.degradadas++;
        else contagem.atencao++;
        onus.push({ ...l, nivel });
    }
    const ordem = { critico: 0, degradou: 1, atencao: 2 };
    onus.sort((a, b) => ordem[a.nivel] - ordem[b.nivel] || (a.rx ?? 0) - (b.rx ?? 0));
    return {
        disponivel: true,
        turno: ponteiro.ultimo,
        coletado_em: doc.coletado_em ?? null,
        fonte: doc.fonte ?? null,
        ...contagem,
        limites: redeSinal.LIMITES,
        onus,
    };
}

/**
 * GET /api/gestao/cliente/:id/sinal — ultimas 14 coletas (7 dias) da ONU do
 * cliente. 14 leituras de historico + as do contrato/ONU.
 */
async function sinalCliente(db, id, { agora = Date.now() } = {}) {
    const chave = String(id ?? '').trim();
    if (!ID_SEGURO.test(chave)) return { erro: 'id_invalido' };
    const gestao = require('./clientes');

    let contrato = await lerDoc(db, 'sgp_contratos', chave);
    let entrada = null;
    let cliente = null;
    if (contrato) {
        const idCli = gestao.idDe(contrato, ['id_cliente']);
        if (idCli && ID_SEGURO.test(idCli)) cliente = await lerDoc(db, 'sgp_clientes', idCli);
    } else {
        cliente = await lerDoc(db, 'sgp_clientes', chave);
        if (!cliente) return { erro: 'nao_encontrado' };
        contrato = {};
        entrada = (cliente.contratos || [])[0] || null;
    }
    const docId = contrato && Object.keys(contrato).length ? chave : gestao.idDe(entrada, ['id_contrato', 'id']);
    if (!entrada) entrada = (cliente?.contratos || []).find((k) => gestao.idDe(k, ['id_contrato', 'id']) === docId) || null;
    const logins = gestao.logins(entrada, contrato).map((l) => l.toLowerCase());
    if (!logins.length) return { disponivel: false, motivo: 'sem_login', limites: redeSinal.LIMITES };

    // Serial da ONU pela copia (`sgp_onus`), pra casar mesmo se o login mudar.
    const seriais = new Set();
    try {
        const snap = await db.collection('sgp_onus').where('login', 'in', logins.slice(0, 10)).limit(5).get();
        for (const d of snap.docs) {
            const s = String(d.data()?.phy_addr ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (s) seriais.add(s);
        }
    } catch (_) {}

    const ids = [redeSinal.turnoAtual(agora), ...redeSinal.turnosAnteriores(redeSinal.turnoAtual(agora), DIAS_SINAL * 2 - 1)];
    const docs = await Promise.all(ids.map((t) => lerDoc(db, redeSinal.COL_HIST, t)));
    const pontos = [];
    let serialAchado = null;
    for (let i = docs.length - 1; i >= 0; i--) {
        const doc = docs[i];
        if (!doc?.onus) continue;
        let achado = null;
        for (const s of seriais) if (doc.onus[s]) { achado = [s, doc.onus[s]]; break; }
        if (!achado) {
            for (const [s, v] of Object.entries(doc.onus)) {
                if (Array.isArray(v) && v[3] && logins.includes(v[3])) { achado = [s, v]; break; }
            }
        }
        if (!achado) continue;
        serialAchado = achado[0];
        const l = linhaOnu(achado[0], achado[1]);
        const degradou = (doc.degradou || []).includes(achado[0]);
        let nivel = redeSinal.classificar(l.rx);
        if (nivel !== 'critico' && nivel !== 'sem_sinal' && degradou) nivel = 'degradou';
        pontos.push({ turno: ids[i], em: doc.coletado_em ?? null, rx: l.rx, tx: l.tx, olt_rx: l.olt_rx, nivel });
    }
    if (!pontos.length && !seriais.size) return { disponivel: false, motivo: 'sem_onu', limites: redeSinal.LIMITES };
    return {
        disponivel: true,
        serial: serialAchado || [...seriais][0] || null,
        login: logins[0],
        pontos,
        limites: redeSinal.LIMITES,
    };
}

/**
 * GET /api/gestao/rede/estado — saude da coleta. 2 leituras (+1 do espelho do
 * vigia da central quando ele nao roda neste processo). `central` = vigia por
 * ping: { habilitado, ok, desde, ultimo_ping_ms, atualizado_em, ultimo_evento }.
 */
async function estadoColeta(db, { agora = Date.now() } = {}) {
    const [atual, sinal, central] = await Promise.all([
        lerAtual(db),
        lerDoc(db, 'config', redeSinal.DOC_TURNO),
        require('../vigiaCentral').estadoCentral(db),
    ]);
    return {
        habilitado: redeOnline.habilitado(),
        alerta_whatsapp: redeOnline.alertaHabilitado(),
        lido_em: atual?.lido_em ?? null,
        ultima_ok_em: atual?.ultima_ok_em ?? null,
        fresco: fresco(atual, agora),
        total: atual?.total ?? null,
        ausentes: atual?.ausentes ? Object.keys(atual.ausentes).length : 0,
        quedas_abertas: atual?.eventos ? Object.values(atual.eventos).filter((e) => e && !e.voltou_em).length : 0,
        alertas_ativos: atual?.alertas ? Object.keys(atual.alertas).length : 0,
        falhas_seguidas: atual?.falhas_seguidas ?? 0,
        ultima_falha: atual?.ultima_falha ?? null,
        gravacoes_hoje: atual?.gravacoes_dia === diaBRT(agora) ? (atual.gravacoes_hoje ?? 0) : 0,
        sinal: sinal?.ultimo ? { turno: sinal.ultimo, coletado_em: sinal.coletado_em ?? null, criticas: sinal.criticas ?? 0, sem_sinal: sinal.sem_sinal ?? 0 } : null,
        central,
    };
}

module.exports = {
    FRESCO_MS,
    fresco,
    camposMetricas,
    marcarGrupos,
    ultimaQueda,
    conexaoAoVivo,
    listarQuedas,
    onusCriticas,
    sinalCliente,
    estadoColeta,
    _limparCacheAbertas: () => { cacheAbertas.lido = null; cacheAbertas.porChave.clear(); },
};
