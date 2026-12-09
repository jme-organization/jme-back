// services/gestao/clientes.js
// =====================================================
// Camada de dados da gestao de clientes — SOMENTE LEITURA.
//
// Le a copia diaria do SGP no Firestore (`sgp_contratos` como base, juntando
// `sgp_clientes`, `sgp_pops`, `sgp_planos`, `sgp_onus`) e, na ficha, o SGP AO VIVO
// (boletos) e a OLT (sinal da ONU). Nada aqui escreve no SGP, na OLT ou no banco.
//
// Regras que nao se negociam:
//   - Firestore: toda consulta tem `limit` (nunca scan total). Lista e paginada
//     por documentId; a busca varre lotes com teto, nunca a colecao inteira.
//   - Cobranca e a LISTA do painel: `cobrado_pelo_painel` vem do rotulo gravado
//     na copia, nunca do POP.
//   - OLT desligada nao quebra a ficha: a ONU volta `{ disponivel:false, motivo }`.
//
// Conexao (RADIUS): a copia so guarda sessoes agregadas e a lista de logins ativos
// (`sgp_espelho/sessoes_ativas`, gravada pela rodada das 03:30). A ficha le dali:
// 1 documento, sem chamada ao SGP. O `/ws/radius/radacct/list` do SGP nao tem filtro
// por login documentado (devolve as ~470 sessoes de todos) — caro demais por clique.
// Custo: o dado tem ate 24h; `atualizado_em` vai na resposta pra a tela mostrar.
// =====================================================
'use strict';

const LIMITE_PADRAO = 50;
const LIMITE_MAX = 100;
const MAX_LOTES_BUSCA = 12;      // 12 x 100 cobre a base inteira (~800) com folga
const LIMITE_POPS = 50;
const LIMITE_OUTROS_CONTRATOS = 20;
const LIMITE_TITULOS = 36;
const LIMITE_LOGINS = 5;
const LOTE_ONUS = 30;            // teto do operador `in` do Firestore
const ONUS_POR_LOGIN = 3;
const LIMITE_GRUPOS = 100;
const LIMITE_CLIENTES_GRUPO = 100;
const STATUS_FILTRO = ['ativo', 'suspenso', 'cancelado', 'outros'];
const AGRUPAR_POR = ['rua', 'bairro', 'pon'];

// Valores que a coluna `status` do contrato assume quando esta ativo. A copia
// guarda o que o SGP manda; conferir contra dado real (ver docs/API.md).
const STATUS_ATIVO = ['ativo', 'Ativo', 'ATIVO', 1, '1'];

const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;
const FIBRA = /fibra|ftth|fttx|gpon|\bonu\b/i;

// ─────────────────────────────────────────────────────
// Utilidades
// ─────────────────────────────────────────────────────

const semAcento = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const soDigitos = (v) => String(v ?? '').replace(/\D/g, '');

function idDe(obj, chaves = ['id']) {
    for (const k of chaves) {
        const v = obj?.[k];
        if (typeof v === 'string' || typeof v === 'number') {
            const s = String(v).trim();
            if (s) return s;
        }
    }
    return null;
}

// O Firestore guarda o tipo que o SGP mandou (numero ou texto): consulta pelos dois.
function variantesDeId(id) {
    const s = String(id);
    return /^\d+$/.test(s) ? [Number(s), s] : [s];
}

function limparLimite(limite) {
    const n = Math.floor(Number(limite));
    if (!Number.isFinite(n) || n < 1) return LIMITE_PADRAO;
    return Math.min(n, LIMITE_MAX);
}

function logins(entradaContrato, contrato) {
    const lista = [
        contrato?.contratoCentralLogin,
        entradaContrato?.contratoCentralLogin,
        ...(entradaContrato?.servicos || []).map((s) => s?.login),
    ];
    const vistos = new Set();
    const saida = [];
    for (const l of lista) {
        if (typeof l !== 'string' || !l.trim()) continue;
        const chave = l.trim().toLowerCase();
        if (vistos.has(chave)) continue;
        vistos.add(chave);
        saida.push(l.trim());
    }
    return saida;
}

function nomeDoPlano(contrato, entrada, planosPorId) {
    const servico = (entrada?.servicos || [])[0];
    const direto = servico?.plano?.nome ?? servico?.plano_nome ?? contrato?.plano?.nome
        ?? contrato?.plano_nome ?? contrato?.planointnome ?? entrada?.plano?.nome ?? entrada?.plano_nome;
    if (typeof direto === 'string' && direto.trim()) return direto.trim();
    const planoId = idDe(servico?.plano) || idDe(contrato, ['plano_id', 'planointid']) || idDe(entrada, ['plano_id']);
    const doCadastro = planoId && planosPorId?.get(planoId);
    return doCadastro || null;
}

function statusDoContrato(contrato, entrada) {
    const s = contrato?.status ?? entrada?.status ?? contrato?.status_contrato;
    return s === undefined || s === null ? null : s;
}

// ─────────────────────────────────────────────────────
// Leituras no Firestore (todas com limit)
// ─────────────────────────────────────────────────────

async function carregarPops(db) {
    const snap = await db.collection('sgp_pops').limit(LIMITE_POPS).get();
    return snap.docs.map((d) => {
        const dados = d.data() || {};
        return { docId: d.id, id: dados.id ?? d.id, nome: String(dados.pop ?? dados.nome ?? d.id) };
    });
}

function mapaDePops(pops) {
    const m = new Map();
    for (const p of pops) { m.set(String(p.id), p.nome); m.set(String(p.docId), p.nome); }
    return m;
}

// `pop` pode ser o nome ("JME", sem diferenciar caixa/acento) ou o id.
function resolverPop(pops, valor) {
    const alvo = semAcento(valor);
    if (!alvo) return null;
    return pops.find((p) => semAcento(p.nome) === alvo || String(p.id) === alvo || String(p.docId) === alvo)
        || pops.find((p) => semAcento(p.nome).startsWith(alvo))
        || null;
}

const valoresDoPop = (pop) => [...new Set([...variantesDeId(pop.id), ...variantesDeId(pop.docId)].map((v) => v))];

// Clientes de uma pagina de contratos: um `getAll` (uma leitura por cliente), nunca varredura.
async function carregarClientes(db, ids) {
    const unicos = [...new Set(ids.filter(Boolean).map(String))].filter((i) => ID_SEGURO.test(i));
    const mapa = new Map();
    for (let i = 0; i < unicos.length; i += 100) {
        const refs = unicos.slice(i, i + 100).map((id) => db.collection('sgp_clientes').doc(id));
        const docs = await db.getAll(...refs);
        for (const d of docs) if (d.exists) mapa.set(d.id, d.data());
    }
    return mapa;
}

// Status em 4 baldes (a copia guarda o que o SGP manda: "Ativo", "Suspenso", "Cancelado", 1...).
function classificarStatus(status) {
    const n = String(status ?? '').trim().toLowerCase();
    if (n === 'ativo' || n === '1') return 'ativo';
    if (n === 'suspenso') return 'suspenso';
    if (n === 'cancelado') return 'cancelado';
    return 'outros';
}

// Endereco do contrato; cai no do cliente quando o contrato nao tem.
function enderecoDe(contrato, entrada, cliente) {
    for (const e of [contrato?.endereco, entrada?.endereco, cliente?.endereco]) {
        if (e && typeof e === 'object' && (e.logradouro || e.bairro)) {
            return {
                logradouro: e.logradouro ?? null,
                numero: e.numero ?? null,
                bairro: e.bairro ?? null,
            };
        }
    }
    return null;
}

function montarLinha(docId, contrato, cliente, popsPorId) {
    const entrada = (cliente?.contratos || []).find((k) => idDe(k, ['id_contrato', 'id']) === docId) || null;
    const lista = logins(entrada, contrato);
    const popId = idDe(contrato, ['pop_id']) || idDe(entrada, ['pop_id']);
    const flag = contrato?.cobrado_pelo_painel ?? cliente?.cobrado_pelo_painel;
    return {
        linha: {
            id: docId,
            id_cliente: idDe(contrato, ['id_cliente']) || idDe(cliente),
            nome: cliente?.nome ?? contrato?.nome ?? contrato?.cliente_nome ?? null,
            cpf: cliente?.cpfcnpj ?? contrato?.cpfcnpj ?? null,
            pop: (popId && popsPorId.get(popId)) || null,
            plano: nomeDoPlano(contrato, entrada, null),
            status: statusDoContrato(contrato, entrada),
            login: lista[0] || null,
            cobrado_pelo_painel: flag === true,
            endereco: enderecoDe(contrato, entrada, cliente),
            vencimento: contrato?.vencimento ?? entrada?.vencimento ?? null,
            onu: null,
        },
        logins: lista,
    };
}

function bate(termo, digitos, linha, lista) {
    if (semAcento(linha.nome).includes(termo)) return true;
    if (digitos.length >= 3 && soDigitos(linha.cpf).includes(digitos)) return true;
    const e = linha.endereco;
    if (e && (semAcento(e.logradouro).includes(termo) || semAcento(e.bairro).includes(termo))) return true;
    return lista.some((l) => semAcento(l).includes(termo));
}

// ONU de cada login da pagina: `in` em blocos de 30, cada consulta com limit. Nao e scan.
async function carregarOnus(db, logins) {
    // `in` diferencia caixa: consulta o login como veio e em minusculas.
    const unicos = [...new Set(logins.filter((l) => typeof l === 'string' && l.trim()).flatMap((l) => [l, l.toLowerCase()]))];
    const mapa = new Map();
    for (let i = 0; i < unicos.length; i += LOTE_ONUS) {
        const bloco = unicos.slice(i, i + LOTE_ONUS);
        const snap = await db.collection('sgp_onus').where('login', 'in', bloco).limit(bloco.length * ONUS_POR_LOGIN).get();
        for (const d of snap.docs) {
            const o = d.data() || {};
            const chave = String(o.login ?? '').toLowerCase();
            if (!chave || mapa.has(chave)) continue;
            mapa.set(chave, { olt: o.olt_name ?? null, slot: o.slot ?? null, pon: o.pon ?? null });
        }
    }
    return mapa;
}

async function resolverFiltroPop(db, pop) {
    const pops = await carregarPops(db);
    const popsPorId = mapaDePops(pops);
    if (pop === undefined || pop === null || String(pop).trim() === '') return { popsPorId, valoresPop: null };
    const achado = resolverPop(pops, pop);
    if (!achado) return { erro: 'pop_desconhecido' };
    return { popsPorId, valoresPop: valoresDoPop(achado) };
}

/**
 * Lista paginada de clientes (uma linha por contrato).
 *
 * opcoes: pop (nome ou id), busca (nome/cpf/login), cursor (documentId do ultimo
 * contrato visto), limite (1..100, padrao 50).
 * Devolve { clientes, proximoCursor, limite, varridos } ou { erro } com
 * 'pop_desconhecido' | 'cursor_invalido'.
 *
 * Sem busca: UMA consulta de `limite` documentos. Com busca: lotes de 100 com teto
 * de 12; a filtragem e em memoria, so sobre o lote lido.
 */
async function listarClientes(db, { pop, busca, cursor, limite, status, cobrado } = {}) {
    const lim = limparLimite(limite);
    if (cursor !== undefined && cursor !== null && cursor !== '' && !ID_SEGURO.test(String(cursor))) {
        return { erro: 'cursor_invalido' };
    }
    const filtroStatus = status === undefined || status === null || status === '' ? null : String(status).trim().toLowerCase();
    if (filtroStatus && !STATUS_FILTRO.includes(filtroStatus)) return { erro: 'status_invalido' };
    const filtroCobrado = cobrado === undefined || cobrado === null || cobrado === '' ? null : String(cobrado).trim().toLowerCase();
    if (filtroCobrado && !['sim', 'nao'].includes(filtroCobrado)) return { erro: 'cobrado_invalido' };

    const base = await resolverFiltroPop(db, pop);
    if (base.erro) return { erro: base.erro };
    const { popsPorId, valoresPop } = base;

    const termo = semAcento(busca);
    const digitos = soDigitos(busca);
    const emLote = Boolean(termo || filtroStatus || filtroCobrado);
    const lote = emLote ? LIMITE_MAX : lim;
    const maxLotes = emLote ? MAX_LOTES_BUSCA : 1;

    const clientes = [];
    let posicao = cursor ? String(cursor) : null;
    let proximoCursor = null;
    let varridos = 0;

    for (let n = 0; n < maxLotes; n++) {
        let q = db.collection('sgp_contratos');
        if (valoresPop) q = q.where('pop_id', 'in', valoresPop);
        q = q.orderBy('__name__');
        if (posicao) q = q.startAfter(posicao);
        const snap = await q.limit(lote).get();
        if (snap.empty) { proximoCursor = null; break; }

        const porCliente = await carregarClientes(db, snap.docs.map((d) => idDe(d.data(), ['id_cliente'])));
        let parou = false;
        for (const d of snap.docs) {
            const contrato = d.data() || {};
            const cliente = porCliente.get(idDe(contrato, ['id_cliente'])) || null;
            const { linha, logins: lista } = montarLinha(d.id, contrato, cliente, popsPorId);
            varridos++;
            posicao = d.id;
            if (filtroStatus && classificarStatus(linha.status) !== filtroStatus) continue;
            if (filtroCobrado && linha.cobrado_pelo_painel !== (filtroCobrado === 'sim')) continue;
            if (termo && !bate(termo, digitos, linha, lista)) continue;
            clientes.push(linha);
            if (clientes.length >= lim) { parou = true; break; }
        }
        const lotePequeno = snap.size < lote;
        if (parou) { proximoCursor = (lotePequeno && posicao === snap.docs[snap.docs.length - 1].id) ? null : posicao; break; }
        if (lotePequeno) { proximoCursor = null; break; }
        proximoCursor = posicao;
    }

    // ONU so das linhas da pagina devolvida (<= 100 logins).
    const onus = await carregarOnus(db, clientes.map((c) => c.login));
    for (const c of clientes) c.onu = (c.login && onus.get(c.login.toLowerCase())) || null;

    return { clientes, proximoCursor, limite: lim, varridos };
}

// ─────────────────────────────────────────────────────
// Contagem por status (cache) e agrupamento
// ─────────────────────────────────────────────────────

async function varrerContratos(db, valoresPop, campos) {
    const docs = [];
    let cursor = null;
    for (let i = 0; i < MAX_LOTES_BUSCA; i++) {
        let q = db.collection('sgp_contratos');
        if (valoresPop) q = q.where('pop_id', 'in', valoresPop);
        q = q.orderBy('__name__');
        if (campos) q = q.select(...campos);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(LIMITE_MAX).get();
        docs.push(...snap.docs);
        if (snap.size < LIMITE_MAX) return { docs, truncado: false };
        cursor = snap.docs[snap.docs.length - 1].id;
    }
    return { docs, truncado: true };
}

const cacheContagem = new Map();   // `${pop}|${rodada}` -> valor

/**
 * Totais por status de um POP (ou de todos), em memoria sobre leitura capada
 * (<= 12 x 100 contratos, so `status` e `cobrado_pelo_painel`). Cache pela rodada
 * da copia (`sgp_espelho/ultima_rodada`), como as metricas do painel.
 */
async function contagemClientes(db, { pop } = {}) {
    const base = await resolverFiltroPop(db, pop);
    if (base.erro) return { erro: base.erro };

    const rodadaDoc = await db.collection('sgp_espelho').doc('ultima_rodada').get();
    const rodada = rodadaDoc.exists ? (rodadaDoc.data() || {}).concluida_em : null;
    const chave = rodada ? `${base.valoresPop ? base.valoresPop.join(',') : 'todos'}|${rodada}` : null;
    if (chave && cacheContagem.has(chave)) return { ...cacheContagem.get(chave), cache: true };
    // Rodada nova invalida as anteriores: o mapa nao cresce sem fim.
    if (chave) for (const k of cacheContagem.keys()) if (!k.endsWith(`|${rodada}`)) cacheContagem.delete(k);

    const lidos = await varrerContratos(db, base.valoresPop, ['status', 'cobrado_pelo_painel']);
    const por_status = { ativo: 0, suspenso: 0, cancelado: 0, outros: 0 };
    let cobrados = 0;
    for (const d of lidos.docs) {
        const c = d.data() || {};
        por_status[classificarStatus(c.status)]++;
        if (c.cobrado_pelo_painel === true) cobrados++;
    }
    const valor = {
        total: lidos.docs.length,
        por_status,
        cobrados,
        nao_cobrados: lidos.docs.length - cobrados,
        lido_em: new Date().toISOString(),
        ...(lidos.truncado ? { truncado: true } : {}),
    };
    if (chave) cacheContagem.set(chave, valor);
    return { ...valor, cache: false };
}

function limparCacheContagem() { cacheContagem.clear(); }

/**
 * Agrupa clientes por rua, bairro ou PON. Le ate 12 x 100 contratos (mesmo teto da busca).
 * `online` fica null com a coleta de rede desligada (REDE_ONLINE_ENABLED); ligada, vem da
 * foto de 5 em 5 min (`sessoes_agora/atual`) junto com `caidos_agora` e `online_em`.
 */
async function agruparClientes(db, { por, pop, status } = {}) {
    const chaveGrupo = String(por ?? '').trim().toLowerCase();
    if (!AGRUPAR_POR.includes(chaveGrupo)) return { erro: 'por_invalido' };
    const filtroStatus = status === undefined || status === null || status === '' ? null : String(status).trim().toLowerCase();
    if (filtroStatus && !STATUS_FILTRO.includes(filtroStatus)) return { erro: 'status_invalido' };

    const base = await resolverFiltroPop(db, pop);
    if (base.erro) return { erro: base.erro };

    const lidos = await varrerContratos(db, base.valoresPop, null);
    const linhas = [];
    for (let i = 0; i < lidos.docs.length; i += LIMITE_MAX) {
        const fatia = lidos.docs.slice(i, i + LIMITE_MAX);
        const porCliente = await carregarClientes(db, fatia.map((d) => idDe(d.data(), ['id_cliente'])));
        for (const d of fatia) {
            const contrato = d.data() || {};
            const cliente = porCliente.get(idDe(contrato, ['id_cliente'])) || null;
            const { linha, logins: lista } = montarLinha(d.id, contrato, cliente, base.popsPorId);
            if (filtroStatus && classificarStatus(linha.status) !== filtroStatus) continue;
            linha._logins = lista;
            linhas.push(linha);
        }
    }
    const onus = chaveGrupo === 'pon' ? await carregarOnus(db, linhas.map((l) => l.login)) : null;

    const grupos = new Map();
    const loginsDoGrupo = new Map();   // grupo -> [[logins do contrato], ...] (todos, sem teto)
    for (const l of linhas) {
        let nome = null;
        if (chaveGrupo === 'rua') nome = l.endereco?.logradouro;
        else if (chaveGrupo === 'bairro') nome = l.endereco?.bairro;
        else {
            const o = l.login ? onus.get(l.login.toLowerCase()) : null;
            if (o) nome = [o.olt, o.slot, o.pon].filter((v) => v !== null && v !== undefined).join('/');
        }
        nome = typeof nome === 'string' ? nome.trim() : nome;
        const rotulo = nome ? String(nome) : 'sem_dado';
        const k = semAcento(rotulo);
        if (!grupos.has(k)) grupos.set(k, { chave: rotulo, total: 0, online: null, clientes: [] });
        const g = grupos.get(k);
        g.total++;
        if (!loginsDoGrupo.has(g)) loginsDoGrupo.set(g, []);
        if (l._logins.length) loginsDoGrupo.get(g).push(l._logins);
        if (g.clientes.length < LIMITE_CLIENTES_GRUPO) {
            g.clientes.push({ id: l.id, nome: l.nome, login: l.login, status: l.status });
        }
    }
    const ordenados = [...grupos.values()].sort((a, b) => b.total - a.total || a.chave.localeCompare(b.chave));
    // Coleta de rede ligada: `online`/`caidos_agora` contam contratos do grupo com
    // algum login online / caido agora (+1 leitura). Sem dado fresco: null.
    if (require('../redeOnline').habilitado()) {
        await require('./rede').marcarGrupos(db, ordenados.slice(0, LIMITE_GRUPOS), loginsDoGrupo);
    }
    return {
        por: chaveGrupo,
        grupos: ordenados.slice(0, LIMITE_GRUPOS),
        total_grupos: ordenados.length,
        total_clientes: linhas.length,
        truncado: lidos.truncado || ordenados.length > LIMITE_GRUPOS,
    };
}

// ─────────────────────────────────────────────────────
// POPs
// ─────────────────────────────────────────────────────

async function contar(q) {
    const snap = await q.count().get();
    return snap.data().count;
}

/**
 * Os POPs da copia com contagem de contratos. `ativos` conta pelo status ativo;
 * `cobrados` conta quem a lista do painel cobra (a regra da cobranca, que nao e o POP).
 * Tudo por agregacao `count()`: nenhuma leitura de documento.
 */
async function listarPops(db) {
    const pops = await carregarPops(db);
    const saida = [];
    for (const p of pops) {
        const base = () => db.collection('sgp_contratos').where('pop_id', 'in', valoresDoPop(p));
        const [total, ativos, cobrados] = await Promise.all([
            contar(base()),
            contar(base().where('status', 'in', STATUS_ATIVO)),
            contar(base().where('cobrado_pelo_painel', '==', true)),
        ]);
        saida.push({ id: p.id, nome: p.nome, ativos, total, cobrados });
    }
    saida.sort((a, b) => a.nome.localeCompare(b.nome));
    return { pops: saida };
}

// ─────────────────────────────────────────────────────
// Ficha
// ─────────────────────────────────────────────────────

const INTERNOS = new Set(['_hash', '_espelhado_em']);
function semInternos(obj, tirar = []) {
    const saida = {};
    for (const [k, v] of Object.entries(obj || {})) if (!INTERNOS.has(k) && !tirar.includes(k)) saida[k] = v;
    return saida;
}

async function acharContrato(db, id) {
    const doc = await db.collection('sgp_contratos').doc(id).get();
    if (doc.exists) return { docId: doc.id, contrato: doc.data(), outros: [] };

    const cli = await db.collection('sgp_clientes').doc(id).get();
    if (!cli.exists) return null;
    const snap = await db.collection('sgp_contratos')
        .where('id_cliente', 'in', variantesDeId(id)).orderBy('__name__').limit(LIMITE_OUTROS_CONTRATOS).get();
    if (snap.empty) {
        // Cliente sem contrato na lista de contratos: usa o primeiro embutido no proprio cliente.
        const embutido = (cli.data().contratos || [])[0];
        const docId = idDe(embutido, ['id_contrato', 'id']);
        return docId ? { docId, contrato: embutido, outros: [], cliente: cli.data() } : { docId: null, contrato: {}, outros: [], cliente: cli.data() };
    }
    const [primeiro, ...resto] = snap.docs;
    return { docId: primeiro.id, contrato: primeiro.data(), outros: resto.map((d) => d.id), cliente: cli.data() };
}

async function lerBoletos(sgp, cliente, docId) {
    if (!sgp.sgpAtivo()) return { disponivel: false, motivo: 'sgp_desligado' };
    const cpf = cliente?.cpfcnpj;
    if (!cpf) return { disponivel: false, motivo: 'sem_cpf' };
    try {
        const todos = await sgp.listarTitulos(cpf);
        if (!Array.isArray(todos)) return { disponivel: false, motivo: 'sgp_indisponivel' };
        // Titulo de OUTRO contrato do mesmo cliente nao entra na ficha deste.
        const doContrato = todos.filter((t) => {
            const k = idDe(t, ['clienteContrato', 'contrato', 'id_contrato']);
            return !k || !docId || k === String(docId);
        });
        const ordenados = [...doContrato].sort((a, b) => String(b.dataVencimento).localeCompare(String(a.dataVencimento)));
        return {
            disponivel: true,
            origem: 'sgp_ao_vivo',
            titulos: ordenados.slice(0, LIMITE_TITULOS),
            total_titulos: doContrato.length,
            resumo_abertos: sgp.resumoAbertos(doContrato),
        };
    } catch (_) {
        return { disponivel: false, motivo: 'sgp_indisponivel' };
    }
}

async function lerConexao(db, lista) {
    if (!lista.length) return { disponivel: false, motivo: 'sem_login' };
    // Coleta de rede ligada: foto de 5 em 5 min + ultima queda. Sem foto fresca,
    // cai na copia das 03:30 abaixo, com `ultima_queda` junto.
    let ultimaQueda;
    if (require('../redeOnline').habilitado()) {
        const r = await require('./rede').conexaoAoVivo(db, lista);
        if (r.aoVivo) return r.aoVivo;
        ultimaQueda = r.ultima_queda;
    }
    const copia = await lerConexaoCopia(db, lista);
    return ultimaQueda === undefined ? copia : { ...copia, ultima_queda: ultimaQueda };
}

async function lerConexaoCopia(db, lista) {
    try {
        const doc = await db.collection('sgp_espelho').doc('sessoes_ativas').get();
        if (!doc.exists) return { disponivel: false, motivo: 'sem_dado_de_sessao' };
        const { logins: ativos = [], atualizado_em = null } = doc.data() || {};
        const conjunto = new Set(ativos.map((l) => String(l).toLowerCase()));
        return {
            disponivel: true,
            origem: 'copia',
            conectado: lista.some((l) => conjunto.has(l.toLowerCase())),
            atualizado_em,
        };
    } catch (_) {
        return { disponivel: false, motivo: 'copia_indisponivel' };
    }
}

async function acharOnu(db, lista) {
    const achadas = new Map();
    for (const login of lista.slice(0, LIMITE_LOGINS)) {
        const snap = await db.collection('sgp_onus').where('login', '==', login).limit(3).get();
        for (const d of snap.docs) achadas.set(d.id, { id: d.id, ...d.data() });
    }
    return [...achadas.values()];
}

async function lerOlt(olt, onuSgp) {
    if (!olt.habilitada()) return { disponivel: false, motivo: 'olt_desligada' };
    if (!olt.configCompleta()) return { disponivel: false, motivo: 'olt_sem_configuracao' };
    const serial = String(onuSgp.phy_addr || '').trim().toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(serial)) return { disponivel: false, motivo: 'serial_invalido' };
    try {
        const r = await olt.lembrar(`gestao:sn:${serial}`, olt.TTL.sinal, () => olt.obterLeituras().sinalDaOnuPorSerial(serial));
        return { disponivel: true, estado: r.onu?.estado ?? null, sinal: r.sinal ?? null, diagnostico: r.diagnostico ?? null, detalhe: r.onu ?? null };
    } catch (e) {
        const codigo = e && e.name === 'ErroOlt' ? e.codigo : 'erro';
        return { disponivel: false, motivo: codigo === 'onu_nao_encontrada' ? 'onu_nao_encontrada_na_olt' : 'olt_indisponivel', codigo };
    }
}

/**
 * Ficha completa. `id` e id de contrato ou de cliente (tenta contrato primeiro).
 * Devolve { erro: 'id_invalido' | 'nao_encontrado' } ou a ficha.
 * deps (testes): { sgp, olt }.
 */
/**
 * Ficha de contrato que a copia do SGP ainda nao tem (nasceu no wizard do
 * cadastro proprio, fatia A2): montada so do nosso banco (`cad_*`). Sem boletos
 * do SGP e sem conexao (o SGP nao conhece o login ainda). Mesmo formato da ficha
 * da copia, com `origem: 'cadastro_proprio'`. Nunca segredo (o cadastro nao guarda senha).
 */
async function fichaCadastroProprio(db, chave) {
    const d = await db.collection('cad_contratos').doc(chave).get();
    if (!d.exists) return null;
    const k = d.data() || {};
    const idCliente = k.cliente_id !== undefined && k.cliente_id !== null ? String(k.cliente_id) : null;
    const [cli, servs, pops] = await Promise.all([
        idCliente && ID_SEGURO.test(idCliente) ? db.collection('cad_clientes').doc(idCliente).get() : null,
        db.collection('cad_servicos').where('contrato_id', '==', chave).limit(20).get(),
        carregarPops(db),
    ]);
    const c = cli?.exists ? cli.data() || {} : {};
    const servicos = servs.docs.map((s) => ({ id: s.id, ...semInternos(s.data()) }));
    const lista = [...new Set(servicos.filter((s) => s.ativo !== false && s.login).map((s) => String(s.login)))];
    const popId = k.pop_id !== undefined && k.pop_id !== null ? String(k.pop_id) : null;
    const comOnu = servicos.some((s) => s.onu?.serial);
    const semCopia = { disponivel: false, motivo: 'cadastro_proprio' };
    const { criacao: _c, ...contrato } = semInternos(k);
    return {
        origem: 'cadastro_proprio',
        cliente: idCliente ? {
            id: idCliente, nome: c.nome ?? null, nome_social: c.nome_social ?? null, tipo: c.tipo ?? null, cpfcnpj: c.cpfcnpj ?? null,
            contatos: c.contatos ?? null, endereco: c.endereco ?? null, origem: c.origem ?? null,
        } : null,
        contrato: {
            ...contrato, id: chave,
            pop: (popId && mapaDePops(pops).get(popId)) || null,
            plano: k.plano_nome ?? null, status: k.status ?? null,
            login: lista[0] || null, logins: lista,
        },
        servicos,
        outros_contratos: [],
        cobrado_pelo_painel: k.cobrado_pelo_painel === true,
        financeiro: semCopia,
        conexao: semCopia,
        tipo: comOnu ? 'fibra' : 'cabo',
        onu: comOnu ? semCopia : null,
        onu_sgp: null,
    };
}

async function fichaCliente(db, id, deps = {}) {
    const sgp = deps.sgp || require('../sgpService');
    const olt = deps.olt || require('../oltHuawei');

    const chave = String(id ?? '').trim();
    if (!ID_SEGURO.test(chave)) return { erro: 'id_invalido' };

    const achado = await acharContrato(db, chave);
    if (!achado) return (await fichaCadastroProprio(db, chave)) || { erro: 'nao_encontrado' };
    const { docId, contrato, outros } = achado;

    let cliente = achado.cliente || null;
    const idCliente = idDe(contrato, ['id_cliente']);
    if (!cliente && idCliente && ID_SEGURO.test(idCliente)) {
        const doc = await db.collection('sgp_clientes').doc(idCliente).get();
        cliente = doc.exists ? doc.data() : null;
    }
    const entrada = (cliente?.contratos || []).find((k) => idDe(k, ['id_contrato', 'id']) === docId) || null;

    const pops = await carregarPops(db);
    const popId = idDe(contrato, ['pop_id']) || idDe(entrada, ['pop_id']);
    const planos = new Map();
    const planoId = idDe((entrada?.servicos || [])[0]?.plano) || idDe(contrato, ['plano_id', 'planointid']);
    if (planoId && ID_SEGURO.test(planoId)) {
        const p = await db.collection('sgp_planos').doc(planoId).get();
        if (p.exists) planos.set(planoId, p.data()?.nome ?? null);
    }
    const plano = nomeDoPlano(contrato, entrada, planos);
    const lista = logins(entrada, contrato);
    const flag = contrato?.cobrado_pelo_painel ?? cliente?.cobrado_pelo_painel;

    const [financeiro, conexao, onusSgp] = await Promise.all([
        lerBoletos(sgp, cliente, docId),
        lerConexao(db, lista),
        acharOnu(db, lista),
    ]);

    // Fibra x cabo: ter ONU cadastrada no SGP e a prova mais forte (418 das 474
    // conexoes sao cabo). Sem ONU, so o texto do plano/servico pode dizer "fibra".
    const textoTipo = [plano, (entrada?.servicos || []).map((s) => `${s?.plano?.nome || ''} ${s?.tipo || ''} ${s?.tecnologia || ''}`).join(' ')].join(' ');
    let tipo = 'cabo';
    let onu = null;
    let onuSgp = null;
    if (onusSgp.length || FIBRA.test(textoTipo)) {
        tipo = 'fibra';
        if (onusSgp.length === 0) onu = { disponivel: false, motivo: 'onu_nao_encontrada' };
        else if (onusSgp.length > 1) onu = { disponivel: false, motivo: 'onu_ambigua' };
        else {
            onuSgp = semInternos(onusSgp[0]);
            onu = await lerOlt(olt, onusSgp[0]);
        }
    }

    return {
        cliente: semInternos(cliente, ['contratos']),
        contrato: {
            ...semInternos(contrato),
            id: docId,
            pop: (popId && mapaDePops(pops).get(popId)) || null,
            plano,
            status: statusDoContrato(contrato, entrada),
            login: lista[0] || null,
            logins: lista,
        },
        outros_contratos: outros,
        cobrado_pelo_painel: flag === true,
        financeiro,
        conexao,
        tipo,
        onu,
        onu_sgp: onuSgp,
    };
}

module.exports = {
    listarClientes,
    contagemClientes,
    agruparClientes,
    limparCacheContagem,
    fichaCliente,
    listarPops,
    LIMITE_PADRAO,
    LIMITE_MAX,
    MAX_LOTES_BUSCA,
    STATUS_ATIVO,
    // Reusados pela coleta de sessoes (services/redeOnline.js) e pelas rotas de rede.
    carregarPops,
    logins,
    enderecoDe,
    idDe,
    semAcento,
};
