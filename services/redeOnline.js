// services/redeOnline.js
// =====================================================
// Online quase ao vivo e quedas (Fase B). SO LEITURA na rede e no SGP.
//
// A cada 5 min le as sessoes PPPoE ativas (`POST /ws/radius/radacct/list`, uma
// chamada, pelo `sgpGate`) e compara com a rodada boa anterior:
//   - sumiu numa rodada boa         -> `ausente` (com `visto_por_ultimo`);
//   - segue sumido na rodada boa seguinte -> QUEDA CONFIRMADA (evento);
//   - reapareceu                    -> evento aberto ganha `voltou_em`.
//
// Regras anti alarme falso (plano .specs/planos/online-e-quedas.md, item 6):
//   - rodada falha (null, HTTP, nao-JSON, formato, espera no portao) nao mexe em
//     NADA alem de `falhas_seguidas`; ausente so envelhece com rodada BOA;
//   - lista vazia ou queda de mais de 40%: le de novo 60 s depois; so aceita se as
//     duas leituras baterem;
//   - buraco (ultima rodada boa ha mais de 20 min): a rodada vira linha de base,
//     ninguem e dado como caido pelo tempo do buraco;
//   - oscilacao: cair de novo ate 30 min depois de voltar reabre o MESMO evento;
//   - em massa: >= 5 confirmacoes na mesma PON, ou > 40% do POP, no mesmo
//     instante -> `em_massa:true`. Rua NAO e grupo (decisao do dono, 08/12/2026:
//     o endereco do cadastro erra muito); a rua so aparece como `rua_provavel` da
//     PON — o logradouro que mais se repete entre TODOS os clientes dela no mapa.
//
// Aviso no WhatsApp (decisao do dono, 06/12/2026): queda em massa confirmada manda
// UMA mensagem aos admins (ADMIN_PHONE), com os clientes/PPPoE fora, e outra
// quando >= 80% do grupo volta (com o tempo fora). Tecnicos (REDE_ALERTA_TECNICOS)
// so com REDE_ALERTA_TECNICOS_ZAP=true (08/12/2026: zap da casa e so pros admins).
// Um aviso por grupo por queda; nunca de rodada falha nem de linha de base.
// Flag propria `REDE_ALERTA_ZAP_ENABLED`, alem de `REDE_ONLINE_ENABLED`.
//
// Estado em memoria; o Firestore so espelha (`sessoes_agora/atual`, 1 leitura no
// boot). Nenhuma leitura de banco por rodada, fora o mapa login -> POP/PON/rua
// (montado da copia do SGP 1x por dia).
// =====================================================
'use strict';

const sgp = require('./sgpService');
const sgpGate = require('./sgpGate');
const { sanear, diaBRT, loginsAtivos, extrairLista } = require('./sgpEspelho');
const { comTimeout } = require('./whatsappService');
const gestaoClientes = require('./gestao/clientes');

const { idDe, semAcento } = gestaoClientes;

// ─────────────────────────────────────────────────────
// Constantes (o plano fixa os valores; recalibrar depois de 2 semanas medindo)
// ─────────────────────────────────────────────────────

const MIN = 60 * 1000;
const INTERVALO_MS = 5 * MIN;
const PRIMEIRA_RODADA_MS = 2 * MIN;
const ESPERA_PORTAO_MAX_MS = 2 * MIN;
const REPETIR_LEITURA_MS = 60 * 1000;
const BURACO_MS = 20 * MIN;
const JANELA_OSCILACAO_MS = 30 * MIN;
const FRACAO_QUEDA_BRUSCA = 0.4;
const MASSA_MIN = 5;
const MASSA_FRACAO_POP = 0.4;
const FRACAO_VOLTOU = 0.8;
const ALERTA_EXPIRA_MS = 24 * 60 * MIN;          // so aviso que NAO saiu (avisado:false)
const ALERTA_CARENCIA_MS = 60 * MIN;             // depois do "voltou", o grupo nao avisa de novo
const AVISOS_MAX_CHAVE_DIA = 6;                  // mensagens por grupo por dia (BRT)
const AVISOS_MAX_DIA = 20;                       // mensagens no total por dia (BRT)
const FRACAO_SOBREPOSICAO = 0.5;                 // grupo novo que ja esta num aviso aberto
const EVENTO_ABERTO_EXPIRA_MS = 7 * 24 * 60 * MIN;
const MAPA_CONFERIR_MS = 60 * MIN;
const MAPA_VALIDADE_MS = 24 * 60 * MIN;
const LOTE_ESCRITA = 400;
const LOTE_LEITURA = 500;
const TETO_LOTES = 20;
const LISTA_AVISO = 6;
const LISTA_CLIENTES = 15;                        // clientes nomeados por mensagem
const QUEDA_RAPIDA_MIN = 15;                      // volta ate aqui = "foi so uma queda rapida"

const RETENCAO = { sessoes_eventos: 180, sessoes_serie: 90, onu_sinal_hist: 365 };
const LOTE_RETENCAO = 500;

const COL_AGORA = 'sessoes_agora';
const DOC_AGORA = 'atual';
const COL_SERIE = 'sessoes_serie';
const COL_EVENTOS = 'sessoes_eventos';
const ROTA_SESSOES = '/ws/radius/radacct/list';

// ─────────────────────────────────────────────────────
// Flags (nascem desligadas)
// ─────────────────────────────────────────────────────

const habilitado = () => process.env.REDE_ONLINE_ENABLED === 'true';
const alertaHabilitado = () => habilitado() && process.env.REDE_ALERTA_ZAP_ENABLED === 'true';

// ─────────────────────────────────────────────────────
// Utilidades de tempo (BRT, sem DST)
// ─────────────────────────────────────────────────────

const iso = (ms) => new Date(ms).toISOString();
const horaBRT = (ms) => new Date(ms - 3 * 60 * MIN).toISOString().slice(11, 16);

/** Balde de 5 min (HHMM, BRT) de um instante. */
function baldeBRT(ms) {
    const d = new Date(ms - 3 * 60 * MIN);
    const m = Math.floor(d.getUTCMinutes() / 5) * 5;
    return `${String(d.getUTCHours()).padStart(2, '0')}${String(m).padStart(2, '0')}`;
}

function diasAntes(dia, n) {
    const d = new Date(`${dia}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().split('T')[0];
}

// ─────────────────────────────────────────────────────
// Leitura do SGP (so leitura)
// ─────────────────────────────────────────────────────

/**
 * Le as sessoes pelo portao do SGP. Se a vez no portao demorar mais de 2 min a
 * rodada e descartada: dado velho nao entra. `sgp.chamar` dentro do portao e
 * reentrante (nao pede a vez de novo).
 */
async function lerSessoesSgp() {
    const pedido = Date.now();
    return sgpGate.entrar('rede-online radacct', async () => {
        if (Date.now() - pedido > ESPERA_PORTAO_MAX_MS) return { _esperaPortao: true };
        return sgp.chamar(ROTA_SESSOES, {});
    });
}

/** Resposta crua do SGP -> { ok, sessoes } ou { ok:false, motivo }. */
function interpretarResposta(dados) {
    if (!dados) return { ok: false, motivo: 'sem_resposta' };
    if (dados._esperaPortao) return { ok: false, motivo: 'espera_no_portao' };
    if (dados._httpErro) return { ok: false, motivo: `http_${dados._httpErro}` };
    if (dados._naoJson) return { ok: false, motivo: 'nao_json' };
    if (dados._vazio) return { ok: false, motivo: 'resposta_vazia' };
    const lista = extrairLista(dados, ['sessoes', 'radacct', 'results']);
    if (!Array.isArray(lista)) return { ok: false, motivo: 'formato_inesperado' };
    // A rodada pede tudo numa chamada (sem offset, como o espelho em
    // `sgpEspelho.COLETORES_PADRAO.sessoes`). Se o SGP paginar e devolver so a
    // 1a pagina, o resto viraria "caiu": lista parcial e rodada falha.
    const total = dados?.paginacao?.total;
    if (typeof total === 'number' && total > lista.length) return { ok: false, motivo: 'lista_parcial' };
    return { ok: true, sessoes: lista };
}

// O `mapa-sgp.md` diz que a sessao traz o POP; o nome do campo nao foi medido.
// Tolerante: so aceita texto nao numerico (id de POP nao e nome). Sem campo, o
// POP vem do mapa da copia.
const CAMPOS_POP_SESSAO = ['pop', 'pop_nome', 'nome_pop', 'popnome'];
function popDaSessao(s) {
    for (const k of CAMPOS_POP_SESSAO) {
        const v = s?.[k];
        if (typeof v === 'string' && v.trim() && !/^\d+$/.test(v.trim())) return v.trim();
    }
    return null;
}

function resumirLeitura(sessoes) {
    const logins = loginsAtivos(sessoes);
    const popSessao = new Map();
    for (const s of sessoes) {
        const parou = s?.acctstoptime ?? s?.acct_stop_time ?? s?.stop ?? s?.data_fim;
        if (parou) continue;
        const login = typeof s?.username === 'string' ? s.username.trim().toLowerCase() : '';
        const pop = popDaSessao(s);
        if (login && pop) popSessao.set(login, pop);
    }
    return { logins, popSessao };
}

// ─────────────────────────────────────────────────────
// Mapa login -> { contrato_id, pop, pon, rua, bairro } (da copia, 1x por dia)
// ─────────────────────────────────────────────────────

async function lerColecao(db, colecao) {
    const docs = [];
    let cursor = null;
    for (let i = 0; i < TETO_LOTES; i++) {
        let q = db.collection(colecao).orderBy('__name__');
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(LOTE_LEITURA).get();
        docs.push(...snap.docs);
        if (snap.size < LOTE_LEITURA) break;
        cursor = snap.docs[snap.docs.length - 1].id;
    }
    return docs;
}

/**
 * Monta o mapa a partir de `sgp_pops`, `sgp_contratos`, `sgp_clientes` e
 * `sgp_onus` (leitura paginada, sempre com limit; ~2 mil leituras).
 */
async function carregarMapaRede(db) {
    const { logins, enderecoDe } = gestaoClientes;
    const popsSnap = await db.collection('sgp_pops').limit(50).get();
    const nomePop = new Map();
    for (const d of popsSnap.docs) {
        const p = d.data() || {};
        const nome = String(p.pop ?? p.nome ?? d.id);
        nomePop.set(String(p.id ?? d.id), nome);
        nomePop.set(String(d.id), nome);
    }
    const contratos = new Map();
    for (const d of await lerColecao(db, 'sgp_contratos')) contratos.set(String(d.id), d.data() || {});

    const ponDoLogin = new Map();
    for (const d of await lerColecao(db, 'sgp_onus')) {
        const o = d.data() || {};
        const login = typeof o.login === 'string' ? o.login.trim().toLowerCase() : '';
        if (!login || ponDoLogin.has(login)) continue;
        const partes = [o.olt_name, o.slot, o.pon].filter((v) => v !== null && v !== undefined && v !== '');
        if (partes.length) ponDoLogin.set(login, partes.join('/'));
    }

    const mapa = new Map();
    const registrar = (lista, docId, contrato, entrada, cliente) => {
        const popId = idDe(contrato, ['pop_id']) || idDe(entrada, ['pop_id']);
        const end = enderecoDe(contrato, entrada, cliente);
        for (const l of lista) {
            const login = l.trim().toLowerCase();
            if (!login || mapa.has(login)) continue;
            const status = contrato?.status ?? entrada?.status ?? contrato?.status_contrato;
            mapa.set(login, {
                contrato_id: docId || null,
                pop: (popId && nomePop.get(popId)) || null,
                pon: ponDoLogin.get(login) || null,
                rua: end?.logradouro ? String(end.logradouro).trim() : null,
                bairro: end?.bairro ? String(end.bairro).trim() : null,
                status: status === undefined || status === null ? null : status,
                // Nome so para a lista do aviso no WhatsApp (dono e tecnicos).
                nome: cliente?.nome ?? contrato?.nome ?? contrato?.cliente_nome ?? null,
            });
        }
    };
    const vistos = new Set();
    for (const d of await lerColecao(db, 'sgp_clientes')) {
        const cliente = d.data() || {};
        for (const entrada of cliente.contratos || []) {
            const docId = idDe(entrada, ['id_contrato', 'id']);
            const contrato = (docId && contratos.get(docId)) || {};
            if (docId) vistos.add(docId);
            registrar(logins(entrada, contrato), docId, contrato, entrada, cliente);
        }
    }
    // Contrato que nao aparece dentro de nenhum cliente: so o login central.
    for (const [docId, contrato] of contratos) {
        if (vistos.has(docId)) continue;
        registrar(logins(null, contrato), docId, contrato, null, null);
    }
    return mapa;
}

/**
 * Contrato inativo (bloqueado/suspenso/cancelado no SGP): o bloqueio em lote do
 * SGP derruba a sessao PPPoE de todos de uma vez e pareceria queda em massa.
 * Sem status na copia (null) conta como ativo: sem prova, nao se esconde queda.
 */
function contratoInativo(info) {
    const s = info?.status;
    if (s === undefined || s === null || s === '') return false;
    const n = String(s).trim().toLowerCase();
    return n !== 'ativo' && n !== '1';
}

// ─────────────────────────────────────────────────────
// Aviso no WhatsApp
// ─────────────────────────────────────────────────────

/**
 * Envio aos admins com `comTimeout`. WhatsApp desconectado: pula e loga, nunca
 * lanca. Devolve { enviado, enviados?, motivo? }.
 */
function criarEnvioAdmins({ admins = [], getClient, online = () => true } = {}) {
    return async function enviarAdmins(texto) {
        if (!admins.length) {
            console.warn('⚠️ rede: aviso de queda nao enviado — ADMIN_PHONE vazio');
            return { enviado: false, motivo: 'sem_admins' };
        }
        let client = null;
        try { client = online() ? getClient?.() : null; } catch (_) { client = null; }
        if (!client) {
            console.warn('⚠️ rede: WhatsApp desconectado — aviso de queda nao enviado');
            return { enviado: false, motivo: 'whatsapp_offline' };
        }
        // Em paralelo: com tecnicos na lista, o envio em serie somava 30 s de
        // timeout por numero dentro da rodada de coleta.
        const r = await Promise.allSettled(
            admins.map((adm) => comTimeout(client.sendMessage(adm, texto), 30000, 'rede-alerta')),
        );
        for (const x of r) {
            if (x.status === 'rejected') console.error('⚠️ rede: aviso de queda falhou para um destino —', x.reason?.message);
        }
        const enviados = r.filter((x) => x.status === 'fulfilled').length;
        if (enviados > 0) return { enviado: true, enviados };
        // Nada saiu: diz por que. Todas por timeout = "talvez enviado" (o
        // comTimeout nao prova que a mensagem nao saiu); quem chama decide.
        const todasTimeout = r.every((x) => /^Timeout/.test(String(x.reason?.message)));
        return { enviado: false, enviados: 0, motivo: todasTimeout ? 'timeout' : 'erro' };
    };
}

/**
 * Quem recebe o aviso de queda: os admins (ADMIN_PHONE, ja no formato do zap).
 * Os tecnicos de REDE_ALERTA_TECNICOS (lista separada por virgula, com ou sem 55)
 * so entram com REDE_ALERTA_TECNICOS_ZAP=true — decisao do dono, 08/12/2026:
 * mensagem do bot para gente da casa vai SO para o ADMIN_PHONE. Sem repetir numero.
 */
function destinosAlerta(admins = [], tecnicosEnv = process.env.REDE_ALERTA_TECNICOS || '',
    tecnicosLigado = process.env.REDE_ALERTA_TECNICOS_ZAP === 'true') {
    if (!tecnicosLigado) return [...new Set(admins)];
    // 10-11 digitos = DDD + numero (ganha o 55); 12-13 com 55 = ja tem o pais.
    // Assim DDD 55 (RS) com 10-11 digitos nao e confundido com o codigo do pais.
    const tecnicos = String(tecnicosEnv).split(',')
        .map((n) => n.replace(/\D/g, ''))
        .map((n) => (n.length === 10 || n.length === 11 ? `55${n}`
            : (n.length === 12 || n.length === 13) && n.startsWith('55') ? n : null))
        .filter(Boolean)
        .map((n) => `${n}@c.us`);
    return [...new Set([...admins, ...tecnicos])];
}

const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

function rotuloGrupo(g) {
    if (g.tipo === 'pop') return `POP ${g.nome}`;
    if (g.tipo === 'pon') return `PON ${g.nome}${g.pop ? ` (${g.pop})` : ''}`;
    return `${g.nome}${g.pop ? ` — ${g.pop}` : ''}`;
}

// Lista "- Nome (login)" dos logins, no maximo LISTA_CLIENTES; o resto vira
// "e mais N". `nomeDe(login)` vem do mapa da copia do SGP (pode faltar).
function linhasClientes(logins, nomeDe = () => null) {
    const unicos = [...new Set(logins)];
    const linhas = unicos.slice(0, LISTA_CLIENTES).map((l) => {
        // Nome do SGP sem tamanho garantido e com * _ ~ ` que viram formatacao no zap.
        const nome = nomeDe(l) ? String(nomeDe(l)).replace(/[*_~`]/g, '').trim().slice(0, 60) : '';
        return nome ? `- ${nome} (${l})` : `- ${l}`;
    });
    if (unicos.length > LISTA_CLIENTES) linhas.push(`- e mais ${unicos.length - LISTA_CLIENTES} — ver o painel`);
    return linhas;
}

// "— maioria cadastrada na Rua X (Bairro)" quando a rua provavel e mais da
// metade da PON; "— mais comum: Rua X (8 de 31)" quando so se repete.
function trechoRua(g) {
    if (!g.rua_provavel || !g.rua_fracao) return '';
    const { qtd, total } = g.rua_fracao;
    const nome = String(g.rua_provavel).replace(/[*_~`]/g, '').slice(0, 80);
    return qtd * 2 > total ? ` — maioria cadastrada na ${nome}` : ` — mais comum: ${nome} (${qtd} de ${total})`;
}

function textoAvisoQueda(grupos, caiuEmMs, confirmadoMs, nomeDe) {
    const ordem = { pop: 0, pon: 1, rua: 2 };
    const lista = [...grupos].sort((a, b) => (ordem[a.tipo] ?? 3) - (ordem[b.tipo] ?? 3) || b.logins.length - a.logins.length);
    const linhas = lista.slice(0, LISTA_AVISO).map((g) => {
        if (g.tipo === 'pon') {
            return `• ${rotuloGrupo(g)} caiu: ${plural(g.logins.length, 'cliente', 'clientes')}${trechoRua(g)}`;
        }
        const extra = g.tipo === 'pop' && g.base ? ` (${Math.round((g.logins.length / g.base) * 100)}% do POP)` : '';
        return `• ${rotuloGrupo(g)}: ${plural(g.logins.length, 'cliente caiu', 'clientes caíram')}${extra}`;
    });
    if (lista.length > LISTA_AVISO) linhas.push(`• e mais ${lista.length - LISTA_AVISO} grupo(s) — ver o painel`);
    return [
        '🚨 *Queda em massa na rede*',
        ...linhas,
        `Caíram por volta das ${horaBRT(caiuEmMs)}; confirmado às ${horaBRT(confirmadoMs)} (horário de Brasília).`,
        '',
        '*Clientes/PPPoE fora:*',
        ...linhasClientes(lista.flatMap((g) => g.logins), nomeDe),
    ].join('\n');
}

// "fora por 12 min" a partir do caiu_em do aviso; sem data, nada.
function duracaoFora(g, agoraMs) {
    const caiu = Date.parse(g.caiu_em || '');
    return Number.isFinite(caiu) ? Math.max(1, Math.round((agoraMs - caiu) / MIN)) : null;
}

function fmtDuracao(min) {
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

// `faltam` (opcional em cada grupo) = logins que ainda nao voltaram.
function textoAvisoVolta(grupos, agoraMs, nomeDe) {
    const duracoes = grupos.map((g) => duracaoFora(g, agoraMs)).filter((d) => d !== null);
    const faltam = grupos.flatMap((g) => g.faltam || []);
    // "Rapida" so com o tempo de TODOS os grupos e ninguem mais fora.
    const rapida = duracoes.length === grupos.length && duracoes.length > 0
        && Math.max(...duracoes) <= QUEDA_RAPIDA_MIN && faltam.length === 0;
    const linhas = grupos.slice(0, LISTA_AVISO).map((g) => {
        const d = duracaoFora(g, agoraMs);
        return `• ${rotuloGrupo(g)}: ${g.voltaram} de ${g.logins.length} de volta${d !== null ? ` — fora por ${fmtDuracao(d)}` : ''}`;
    });
    if (grupos.length > LISTA_AVISO) linhas.push(`• e mais ${grupos.length - LISTA_AVISO} grupo(s)`);
    return [
        rapida ? '✅ *Rede voltou — foi só uma queda rápida*' : '✅ *Rede voltou*',
        ...linhas,
        `Às ${horaBRT(agoraMs)} (horário de Brasília).`,
        ...(faltam.length ? ['', '*Ainda fora:*', ...linhasClientes(faltam, nomeDe)] : []),
    ].join('\n');
}

// ─────────────────────────────────────────────────────
// Deteccao de massa
// ─────────────────────────────────────────────────────

function maisComum(valores) {
    const n = new Map();
    for (const v of valores) if (v) n.set(v, (n.get(v) || 0) + 1);
    let melhor = null;
    for (const [v, q] of n) if (!melhor || q > melhor[1]) melhor = [v, q];
    return melhor ? melhor[0] : null;
}

// ─────────────────────────────────────────────────────
// Rua provavel da PON
// ─────────────────────────────────────────────────────

// Prefixo do logradouro escrito de varios jeitos no cadastro ("R.", "RUA", "Av").
const PREFIXOS_RUA = [
    [/^(r|rua)\b/, 'rua'],
    [/^(av|avd|avda|avenida)\b/, 'avenida'],
    [/^(tv|trav|travessa)\b/, 'travessa'],
    [/^(estr|est|estrada)\b/, 'estrada'],
    [/^(cj|conj|conjunto)\b/, 'conjunto'],
    [/^(pc|pca|praca)\b/, 'praca'],
];

/** Logradouro normalizado para comparar: sem acento, caixa, pontuacao, numero. */
function normalizarRua(rua) {
    let n = semAcento(rua).split(',')[0];
    n = n.replace(/\b(n|no|nº|numero)\s*\d+.*$/, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    for (const [re, pre] of PREFIXOS_RUA) if (re.test(n)) { n = n.replace(re, pre); break; }
    return n.trim();
}
const normalizarBairro = (b) => semAcento(b).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const cacheRuaPon = new WeakMap();   // mapa -> Map(ponKey -> { rua_provavel, rua_fracao })

/**
 * Para cada PON do mapa, o logradouro (com bairro) que mais se repete entre TODOS
 * os clientes dela — nao so os caidos. `rua_provavel` e null quando nenhuma rua
 * se repete (menos de 2 clientes no mesmo logradouro). `rua_fracao` = { qtd, total },
 * total = clientes da PON no mapa. Calculado uma vez por mapa (1x por dia).
 */
function ruasPorPon(mapa) {
    if (!mapa || typeof mapa.entries !== 'function') return new Map();
    if (cacheRuaPon.has(mapa)) return cacheRuaPon.get(mapa);
    const porPon = new Map();   // ponKey -> { total, ruas: Map(chave -> { qtd, nomes: Map, bairros: Map }) }
    for (const info of mapa.values()) {
        if (!info?.pon) continue;
        const k = semAcento(info.pon);
        if (!porPon.has(k)) porPon.set(k, { total: 0, ruas: new Map() });
        const p = porPon.get(k);
        p.total++;
        const rua = info.rua ? normalizarRua(info.rua) : '';
        if (!rua) continue;
        const chave = `${rua}|${normalizarBairro(info.bairro)}`;
        if (!p.ruas.has(chave)) p.ruas.set(chave, { qtd: 0, nomes: new Map(), bairros: new Map() });
        const r = p.ruas.get(chave);
        r.qtd++;
        const nome = String(info.rua).trim();
        r.nomes.set(nome, (r.nomes.get(nome) || 0) + 1);
        if (info.bairro) {
            const b = String(info.bairro).trim();
            r.bairros.set(b, (r.bairros.get(b) || 0) + 1);
        }
    }
    const topo = (m) => { let melhor = null; for (const [v, q] of m) if (!melhor || q > melhor[1]) melhor = [v, q]; return melhor?.[0] ?? null; };
    const saida = new Map();
    for (const [k, p] of porPon) {
        let melhor = null;
        for (const r of p.ruas.values()) if (!melhor || r.qtd > melhor.qtd) melhor = r;
        if (!melhor || melhor.qtd < 2) { saida.set(k, { rua_provavel: null, rua_fracao: null }); continue; }
        const rua = topo(melhor.nomes);
        const bairro = topo(melhor.bairros);
        saida.set(k, { rua_provavel: bairro ? `${rua} (${bairro})` : rua, rua_fracao: { qtd: melhor.qtd, total: p.total } });
    }
    cacheRuaPon.set(mapa, saida);
    return saida;
}

/** `rua_provavel`/`rua_fracao` da PON de um login (ou nulos). */
function ruaDaPon(mapa, pon) {
    const r = pon ? ruasPorPon(mapa).get(semAcento(pon)) : null;
    return r || { rua_provavel: null, rua_fracao: null };
}

/**
 * Grupos em massa entre as quedas confirmadas NESTE instante: PON (>= 5) e POP
 * (> 40% e >= 5). Rua nao e mais grupo (08/12/2026). Grupo de PON leva
 * `rua_provavel`/`rua_fracao`. `presentes`: logins online agora; `popDe(login)`: POP.
 */
function gruposEmMassa(confirmados, mapa, presentes, popDe) {
    const porPon = new Map();
    const porPop = new Map();
    const juntar = (m, k, nome, login) => {
        if (!m.has(k)) m.set(k, { nome, logins: [] });
        m.get(k).logins.push(login);
    };
    for (const login of confirmados) {
        const info = mapa.get(login) || {};
        if (info.pon) juntar(porPon, semAcento(info.pon), info.pon, login);
        const pop = popDe(login);
        if (pop && pop !== 'nao_identificado') juntar(porPop, pop, pop, login);
    }
    const grupos = [];
    for (const [k, g] of porPon) {
        if (g.logins.length >= MASSA_MIN) {
            grupos.push({ tipo: 'pon', chave: `pon:${k}`, nome: g.nome, pop: maisComum(g.logins.map(popDe)), logins: g.logins, ...ruaDaPon(mapa, g.nome) });
        }
    }
    if (porPop.size) {
        const onlinePorPop = new Map();
        for (const l of presentes) {
            const p = popDe(l);
            if (porPop.has(p)) onlinePorPop.set(p, (onlinePorPop.get(p) || 0) + 1);
        }
        for (const [pop, g] of porPop) {
            const base = (onlinePorPop.get(pop) || 0) + g.logins.length;
            if (g.logins.length >= MASSA_MIN && g.logins.length / base > MASSA_FRACAO_POP) {
                grupos.push({ tipo: 'pop', chave: `pop:${semAcento(pop)}`, nome: pop, pop, logins: g.logins, base });
            }
        }
    }
    return grupos;
}

// ─────────────────────────────────────────────────────
// O coletor
// ─────────────────────────────────────────────────────

function idEvento(login, caiuEm) {
    const seguro = String(login).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
    return `${seguro}_${String(caiuEm).replace(/[^0-9]/g, '').slice(0, 14)}`;
}

/**
 * Cria um coletor. deps:
 *   db                   Firestore
 *   lerSessoes()         resposta CRUA do SGP (padrao: radacct/list pelo portao)
 *   carregarMapa(db)     Map login -> info (padrao: copia do SGP)
 *   enviarAdmins(texto)  { enviado } (padrao: nao envia)
 *   alertaLigado()       padrao: REDE_ALERTA_ZAP_ENABLED
 *   agora()              ms (testes)
 *   esperar(ms)          pausa da dupla leitura (testes)
 */
function criarColetor(deps = {}) {
    const db = deps.db;
    const lerSessoes = deps.lerSessoes || lerSessoesSgp;
    const carregarMapa = deps.carregarMapa || carregarMapaRede;
    const enviarAdmins = deps.enviarAdmins || (async () => ({ enviado: false, motivo: 'sem_envio' }));
    const alertaLigado = deps.alertaLigado || alertaHabilitado;
    const agora = deps.agora || Date.now;
    const esperar = deps.esperar || ((ms) => new Promise((r) => setTimeout(r, ms)));

    const est = {
        carregado: false,
        anteriores: null,               // Set de logins da ultima rodada boa
        porPop: {},
        ausentes: new Map(),            // login -> visto_por_ultimo (ISO)
        brusca: new Set(),              // ausentes nascidos de queda brusca confirmada
        eventos: new Map(),             // login -> { id, caiu_em, voltou_em, oscilacoes }
        alertas: {},                    // chave do grupo -> estado do aviso
        voltouAlerta: {},               // chave do grupo -> ISO do "voltou" (carencia)
        avisosDia: { dia: null, total: 0, por_chave: {} },   // teto diario de mensagens
        popSessao: new Map(),           // login -> POP visto na sessao
        ultimaOkMs: null,
        falhas: 0,
        ultimaFalha: null,
        gravacoes: 0,
        gravacoesDia: null,
        serie: null,                    // { dia, doc }
        mapa: null,
        mapaChave: null,
        mapaMontadoMs: 0,
        mapaConferidoMs: 0,
    };
    let rodando = false;

    const popDe = (login) => est.popSessao.get(login) || est.mapa?.get(login)?.pop || 'nao_identificado';
    const nomeDe = (login) => est.mapa?.get(login)?.nome || null;

    /**
     * 1 leitura no boot. Devolve false se a leitura falhou: a rodada vira falha
     * e tenta de novo na proxima — nunca parte de estado vazio (que viraria
     * linha de base e regravaria `atual` apagando avisos, eventos e ausentes).
     */
    async function carregarEstado() {
        if (est.carregado) return true;
        est.carregado = true;
        try {
            const doc = await db.collection(COL_AGORA).doc(DOC_AGORA).get();
            if (!doc.exists) return true;
            const d = doc.data() || {};
            if (Array.isArray(d.logins) && d.ultima_ok_em) {
                est.anteriores = new Set(d.logins.map(String));
                est.ultimaOkMs = Date.parse(d.ultima_ok_em) || null;
            }
            est.porPop = d.por_pop || {};
            for (const [l, v] of Object.entries(d.ausentes || {})) est.ausentes.set(l, v);
            for (const l of d.ausentes_brusca || []) est.brusca.add(l);
            for (const [l, e] of Object.entries(d.eventos || {})) {
                if (e && e.id) est.eventos.set(l, { id: e.id, caiu_em: e.caiu_em, voltou_em: e.voltou_em ?? null, oscilacoes: e.oscilacoes || 0 });
            }
            est.alertas = d.alertas || {};
            est.voltouAlerta = d.alertas_voltou || {};
            if (d.avisos_dia && typeof d.avisos_dia === 'object') {
                est.avisosDia = { dia: d.avisos_dia.dia || null, total: d.avisos_dia.total || 0, por_chave: { ...(d.avisos_dia.por_chave || {}) } };
            }
            est.falhas = d.falhas_seguidas || 0;
            est.ultimaFalha = d.ultima_falha || null;
            est.gravacoes = d.gravacoes_hoje || 0;
            est.gravacoesDia = d.gravacoes_dia || null;
            return true;
        } catch (e) {
            console.error('⚠️ rede: nao consegui recarregar o estado —', e.message);
            // Volta ao zero: a proxima rodada le de novo.
            est.carregado = false;
            est.anteriores = null;
            est.ultimaOkMs = null;
            est.ausentes.clear();
            est.brusca.clear();
            est.eventos.clear();
            est.alertas = {};
            est.voltouAlerta = {};
            return false;
        }
    }

    async function garantirMapa(ms) {
        if (est.mapa && ms - est.mapaConferidoMs < MAPA_CONFERIR_MS) return est.mapa;
        est.mapaConferidoMs = ms;
        try {
            const r = await db.collection('sgp_espelho').doc('ultima_rodada').get();
            const chave = (r.exists && r.data()?.concluida_em) || 'sem_rodada';
            if (est.mapa && est.mapaChave === chave && ms - est.mapaMontadoMs < MAPA_VALIDADE_MS) return est.mapa;
            est.mapa = await carregarMapa(db);
            est.mapaChave = chave;
            est.mapaMontadoMs = ms;
        } catch (e) {
            console.error('⚠️ rede: mapa login -> POP/PON nao montado —', e.message);
            if (!est.mapa) est.mapa = new Map();
        }
        return est.mapa;
    }

    function contarGravacoes(n, ms) {
        const dia = diaBRT(ms);
        if (est.gravacoesDia !== dia) { est.gravacoesDia = dia; est.gravacoes = 0; }
        est.gravacoes += n;
    }

    async function lerValidado() {
        let dados;
        try { dados = await lerSessoes(); } catch (e) { return { ok: false, motivo: 'erro_leitura' }; }
        const r = interpretarResposta(dados);
        if (!r.ok) return r;
        return { ok: true, ...resumirLeitura(r.sessoes) };
    }

    const ehBrusca = (n, ref) => n === 0 || (ref !== null && ref > 0 && n < ref * (1 - FRACAO_QUEDA_BRUSCA));
    const batem = (a, b) => (a === 0 && b === 0) || Math.abs(a - b) <= Math.max(3, Math.round(0.1 * Math.max(a, b)));

    async function registrarFalha(motivo, ms, { semGravar = false } = {}) {
        est.falhas++;
        est.ultimaFalha = { em: iso(ms), motivo };
        console.warn(`⚠️ rede: rodada descartada (${motivo}), ${est.falhas} falha(s) seguida(s)`);
        // Estado nao lido: os contadores em memoria estao zerados e regravariam
        // por cima dos do banco. Nao grava nada.
        if (semGravar) return { ok: false, motivo, falhas_seguidas: est.falhas };
        contarGravacoes(1, ms);
        try {
            await db.collection(COL_AGORA).doc(DOC_AGORA).set({
                falhas_seguidas: est.falhas,
                ultima_falha: est.ultimaFalha,
                gravacoes_hoje: est.gravacoes,
                gravacoes_dia: est.gravacoesDia,
            }, { merge: true });
        } catch (e) {
            console.error('⚠️ rede: nao gravei a falha —', e.message);
        }
        return { ok: false, motivo, falhas_seguidas: est.falhas };
    }

    function contarPorPop(presentes) {
        const por = {};
        for (const l of presentes) { const p = popDe(l); por[p] = (por[p] || 0) + 1; }
        return por;
    }

    async function serieDoDia(dia) {
        if (est.serie && est.serie.dia === dia) return est.serie.doc;
        let doc = null;
        try {
            const d = await db.collection(COL_SERIE).doc(dia).get();
            doc = d.exists ? d.data() : null;
        } catch (_) { doc = null; }
        const base = { dia, b: {}, quedas: 0, quedas_por_pop: {} };
        est.serie = { dia, doc: doc ? { ...base, ...doc, b: { ...(doc.b || {}) }, quedas_por_pop: { ...(doc.quedas_por_pop || {}) } } : base };
        return est.serie.doc;
    }

    function docAtual(ms) {
        const eventos = {};
        for (const [l, e] of est.eventos) eventos[l] = { id: e.id, caiu_em: e.caiu_em, voltou_em: e.voltou_em, oscilacoes: e.oscilacoes };
        return {
            logins: [...est.anteriores].sort(),
            total: est.anteriores.size,
            por_pop: est.porPop,
            // Mapas chaveados por login (identificador, nao segredo). Nao passam
            // pelo `sanear`: o filtro de chave cortaria login com "token"/"pwd".
            ausentes: Object.fromEntries(est.ausentes),
            ausentes_brusca: [...est.brusca],
            eventos,
            alertas: structuredClone(est.alertas),
            alertas_voltou: { ...est.voltouAlerta },
            avisos_dia: structuredClone(est.avisosDia),
            lido_em: iso(ms),
            ultima_ok_em: iso(ms),
            falhas_seguidas: 0,
            ultima_falha: est.ultimaFalha,
            gravacoes_hoje: est.gravacoes,
            gravacoes_dia: est.gravacoesDia,
        };
    }

    /** Grava eventos, serie e foto. `ops` = [{ ref, dados, merge }]. */
    async function gravar(ops, ms) {
        const serieRef = db.collection(COL_SERIE).doc(est.serie.dia);
        const agoraRef = db.collection(COL_AGORA).doc(DOC_AGORA);
        const todas = [...ops, { ref: serieRef, dados: est.serie.doc }];
        contarGravacoes(todas.length + 1, ms);
        // `mergeFields`: cada campo do coletor e regravado INTEIRO (mapa que
        // perdeu chave perde de verdade, o que `merge:true` nao faz), e campo
        // que o coletor nao conhece fica como esta no banco.
        const atual = docAtual(ms);
        todas.push({ ref: agoraRef, dados: atual, campos: Object.keys(atual) });
        for (let i = 0; i < todas.length; i += LOTE_ESCRITA) {
            const batch = db.batch();
            for (const op of todas.slice(i, i + LOTE_ESCRITA)) {
                if (op.campos) batch.set(op.ref, op.dados, { mergeFields: op.campos });
                else if (op.merge) batch.set(op.ref, op.dados, { merge: true });
                else batch.set(op.ref, op.dados);
            }
            await batch.commit();
        }
        return todas.length;
    }

    /** Contador de mensagens do dia BRT (zera na virada). */
    function avisosDoDia(ms) {
        const dia = diaBRT(ms);
        if (est.avisosDia.dia !== dia) est.avisosDia = { dia, total: 0, por_chave: {} };
        return est.avisosDia;
    }

    /**
     * Manda uma mensagem com os grupos que ainda cabem no teto do dia (6 por
     * grupo, 20 no total). Passou do teto: so loga. Devolve { r, cabem:Set }.
     */
    async function enviarComTeto(grupos, texto, ms) {
        const cont = avisosDoDia(ms);
        const cabem = cont.total >= AVISOS_MAX_DIA ? [] : grupos.filter((g) => (cont.por_chave[g.chave] || 0) < AVISOS_MAX_CHAVE_DIA);
        if (!cabem.length) {
            console.warn(`⚠️ rede: teto de avisos do dia atingido — nao enviado (${grupos.map((g) => g.chave).join(', ')})`);
            return { r: { enviado: false, motivo: 'teto_diario' }, cabem: new Set() };
        }
        if (cabem.length < grupos.length) {
            console.warn(`⚠️ rede: ${grupos.length - cabem.length} grupo(s) fora do aviso pelo teto diario`);
        }
        const r = await enviarAdmins(texto(cabem)).catch(() => ({ enviado: false, motivo: 'erro' }));
        if (r?.enviado) {
            cont.total++;
            for (const g of cabem) cont.por_chave[g.chave] = (cont.por_chave[g.chave] || 0) + 1;
        }
        return { r, cabem: new Set(cabem.map((g) => g.chave)) };
    }

    async function processarAvisos(grupos, presentes, ms, caiuEmMs) {
        const avisos = { queda: null, volta: null };
        const juntar = (a, logins) => { a.logins = [...new Set([...(a.logins || []), ...logins])]; };
        const aindaCaido = (l) => est.ausentes.has(l) || Boolean(est.eventos.get(l) && !est.eventos.get(l).voltou_em);

        // 0. Carencia vencida (60 min depois do "voltou") sai.
        for (const [chave, em] of Object.entries(est.voltouAlerta)) {
            if (ms - (Date.parse(em) || 0) > ALERTA_CARENCIA_MS) delete est.voltouAlerta[chave];
        }
        const emCarencia = (chave) => Boolean(est.voltouAlerta[chave]);

        // 1. Quem ja tinha aviso: voltou (>= 80%)? expirou? carencia acabou?
        const voltaram = [];
        const adiadosVencidos = [];
        for (const [chave, a] of Object.entries(est.alertas)) {
            const logins = a.logins || [];
            const de_volta = logins.filter((l) => presentes.has(l)).length;
            if (logins.length && de_volta / logins.length >= FRACAO_VOLTOU) {
                if (a.avisado) voltaram.push({ ...a, chave, voltaram: de_volta, faltam: logins.filter((l) => !presentes.has(l)) });
                delete est.alertas[chave];
            } else if (!a.avisado) {
                // Aviso que nao saiu (WhatsApp fora, teto, carencia) expira em 24 h.
                if (ms - (Date.parse(a.em) || 0) > ALERTA_EXPIRA_MS) delete est.alertas[chave];
                else if (a.adiado && !emCarencia(chave)) adiadosVencidos.push({ ...a, chave });
            } else if (!logins.some(aindaCaido)) {
                // Aviso enviado fica ate a volta; so sai calado quando nenhum login
                // tem mais queda aberta (evento expirado em 7 dias).
                delete est.alertas[chave];
            }
        }

        // 2. Grupos novos: um aviso por grupo por queda.
        const novos = [];
        const adiar = [];
        for (const g of grupos) {
            if (est.alertas[g.chave]) { juntar(est.alertas[g.chave], g.logins); continue; }
            // A mesma ocorrencia confirmada em duas rodadas (ex.: PON agora, POP
            // depois): >= 50% dos logins ja num aviso aberto -> junta, nao manda.
            const dono = Object.values(est.alertas).find((a) => {
                const ja = new Set(a.logins || []);
                return g.logins.filter((l) => ja.has(l)).length / g.logins.length >= FRACAO_SOBREPOSICAO;
            });
            if (dono) { juntar(dono, g.logins); continue; }
            // Grupo que "voltou" ha menos de 60 min: PON instavel. Guarda calado;
            // se ainda estiver caido quando a carencia acabar, avisa entao.
            if (emCarencia(g.chave)) { adiar.push(g); continue; }
            novos.push(g);
        }
        const registrar = (g, caiuMs, avisado, extra = {}) => {
            est.alertas[g.chave] = sanear({
                tipo: g.tipo, nome: g.nome, pop: g.pop || null, logins: g.logins,
                ...(g.rua_provavel ? { rua_provavel: g.rua_provavel, rua_fracao: g.rua_fracao } : {}),
                em: g.em || iso(ms), caiu_em: g.caiu_em || iso(caiuMs), avisado, ...extra,
            });
        };
        for (const g of adiar) registrar(g, caiuEmMs, false, { adiado: true });

        const queda = [...adiadosVencidos, ...novos];
        if (queda.length) {
            const caiuQueda = Math.min(...queda.map((g) => (g.caiu_em ? Date.parse(g.caiu_em) : caiuEmMs)));
            const { r, cabem } = await enviarComTeto(queda, (lista) => textoAvisoQueda(lista, caiuQueda, ms, nomeDe), ms);
            avisos.queda = { grupos: queda.length, enviado: Boolean(r?.enviado), motivo: r?.motivo || null };
            // Adiado tenta uma vez so (enviado ou nao), como o aviso normal: nada sai atrasado depois.
            for (const g of queda) registrar(g, caiuEmMs, Boolean(r?.enviado) && cabem.has(g.chave));
        }
        if (voltaram.length) {
            for (const g of voltaram) est.voltouAlerta[g.chave] = iso(ms);
            const { r } = await enviarComTeto(voltaram, (lista) => textoAvisoVolta(lista, ms, nomeDe), ms);
            avisos.volta = { grupos: voltaram.length, enviado: Boolean(r?.enviado), motivo: r?.motivo || null };
        }
        return avisos;
    }

    /**
     * Fora da memoria: evento fechado ha > 30 min (nao reabre mais) e evento
     * ABERTO ha > 7 dias (login cancelado/sumido que nunca volta; sem isso o
     * doc `atual` cresce para sempre e o painel conta como "caido agora"). O doc
     * do evento fica no banco com `fechado_por:'expirou'` e `voltou_em:null`.
     */
    function podarEventos(ms, ops) {
        for (const [login, e] of est.eventos) {
            if (e.voltou_em) {
                if (ms - Date.parse(e.voltou_em) > JANELA_OSCILACAO_MS) est.eventos.delete(login);
            } else if (ms - (Date.parse(e.caiu_em) || ms) > EVENTO_ABERTO_EXPIRA_MS) {
                est.eventos.delete(login);
                ops.push({ ref: db.collection(COL_EVENTOS).doc(e.id), merge: true, dados: { fechado_por: 'expirou' } });
            }
        }
    }

    async function linhaDeBase(leitura, ms) {
        const presentes = new Set(leitura.logins);
        const ops = [];
        est.ausentes.clear();
        est.brusca.clear();
        // Evento aberto de quem esta de volta fecha agora (a volta pode ter sido
        // durante o buraco: `volta_apos_buraco` marca a duracao como teto).
        for (const [login, e] of est.eventos) {
            if (e.voltou_em || !presentes.has(login)) continue;
            e.voltou_em = iso(ms);
            ops.push({
                ref: db.collection(COL_EVENTOS).doc(e.id), merge: true,
                dados: { voltou_em: e.voltou_em, duracao_min: Math.max(0, Math.round((ms - Date.parse(e.caiu_em)) / MIN)), volta_apos_buraco: true },
            });
        }
        podarEventos(ms, ops);
        est.anteriores = presentes;
        est.porPop = contarPorPop(presentes);
        est.ultimaOkMs = ms;
        est.falhas = 0;
        const serie = await serieDoDia(diaBRT(ms));
        serie.b[baldeBRT(ms)] = { t: presentes.size, p: est.porPop };
        const gravadas = await gravar(ops, ms);
        return { ok: true, linha_de_base: true, total: presentes.size, novas_quedas: 0, gravacoes: gravadas };
    }

    async function rodadaNormal(leitura, ms, brusca) {
        const presentes = new Set(leitura.logins);
        const mapa = est.mapa || new Map();
        const vistoAntes = iso(est.ultimaOkMs);
        const ops = [];
        const resultado = { ok: true, total: presentes.size, novos_ausentes: 0, novas_quedas: 0, reabertas: 0, voltaram: 0, em_massa: 0 };

        // 1. Ausentes da rodada passada: voltaram (reconexao curta) ou confirmam.
        const confirmar = [];
        for (const [login, visto] of est.ausentes) {
            if (!presentes.has(login)) confirmar.push({ login, caiu_em: visto, brusca: est.brusca.has(login) });
        }
        est.ausentes.clear();
        est.brusca = new Set();

        // 2. Quem sumiu agora vira ausente.
        for (const login of est.anteriores) {
            if (presentes.has(login)) continue;
            est.ausentes.set(login, vistoAntes);
            if (brusca) est.brusca.add(login);
            resultado.novos_ausentes++;
        }

        // 3. Volta: evento aberto de quem reapareceu.
        for (const [login, e] of est.eventos) {
            if (e.voltou_em || !presentes.has(login)) continue;
            e.voltou_em = iso(ms);
            ops.push({
                ref: db.collection(COL_EVENTOS).doc(e.id), merge: true,
                dados: { voltou_em: e.voltou_em, duracao_min: Math.max(0, Math.round((ms - Date.parse(e.caiu_em)) / MIN)) },
            });
            resultado.voltaram++;
        }

        // 4. Massa, no instante da confirmacao. Contrato inativo (bloqueio em
        // lote do SGP derruba a sessao) fica fora da massa e do aviso; vira
        // evento individual com `contrato_inativo:true`.
        const inativo = (login) => contratoInativo(mapa.get(login));
        const grupos = gruposEmMassa(confirmar.filter((c) => !inativo(c.login)).map((c) => c.login), mapa, presentes, popDe);
        const emMassa = new Set(grupos.flatMap((g) => g.logins));
        for (const c of confirmar) if (c.brusca && !inativo(c.login)) emMassa.add(c.login);

        // 5. Confirmacao: evento novo ou oscilacao (reabre o mesmo).
        const serie = await serieDoDia(diaBRT(ms));
        let caiuMin = null;
        for (const c of confirmar) {
            const massa = emMassa.has(c.login);
            const caiuMs = Date.parse(c.caiu_em);
            if (caiuMin === null || caiuMs < caiuMin) caiuMin = caiuMs;
            const ev = est.eventos.get(c.login);
            if (ev && ev.voltou_em && caiuMs - Date.parse(ev.voltou_em) <= JANELA_OSCILACAO_MS) {
                ev.voltou_em = null;
                ev.oscilacoes++;
                ops.push({
                    ref: db.collection(COL_EVENTOS).doc(ev.id), merge: true,
                    dados: { voltou_em: null, duracao_min: null, oscilacoes: ev.oscilacoes, ...(massa ? { em_massa: true } : {}) },
                });
                resultado.reabertas++;
                continue;
            }
            const info = mapa.get(c.login) || {};
            const id = idEvento(c.login, c.caiu_em);
            const pop = popDe(c.login);
            const ruaPon = ruaDaPon(mapa, info.pon);
            ops.push({
                ref: db.collection(COL_EVENTOS).doc(id),
                dados: sanear({
                    login: c.login,
                    contrato_id: info.contrato_id ?? null,
                    pop,
                    pon: info.pon ?? null,
                    rua: info.rua ?? null,
                    bairro: info.bairro ?? null,
                    // Rua mais comum da PON inteira (nao do cliente): o painel
                    // mostra no grupo da PON em /api/gestao/rede/quedas.
                    rua_provavel: ruaPon.rua_provavel,
                    rua_fracao: ruaPon.rua_fracao,
                    dia: diaBRT(caiuMs),
                    caiu_em: c.caiu_em,
                    confirmada_em: iso(ms),
                    voltou_em: null,
                    duracao_min: null,
                    oscilacoes: 0,
                    em_massa: massa,
                    ...(inativo(c.login) ? { contrato_inativo: true } : {}),
                }),
            });
            est.eventos.set(c.login, { id, caiu_em: c.caiu_em, voltou_em: null, oscilacoes: 0 });
            serie.quedas = (serie.quedas || 0) + 1;
            serie.quedas_por_pop[pop] = (serie.quedas_por_pop[pop] || 0) + 1;
            resultado.novas_quedas++;
            if (massa) resultado.em_massa++;
        }

        // 6. Fechados ha > 30 min e abertos ha > 7 dias saem da memoria.
        podarEventos(ms, ops);

        est.anteriores = presentes;
        est.porPop = contarPorPop(presentes);
        est.ultimaOkMs = ms;
        est.falhas = 0;
        serie.b[baldeBRT(ms)] = { t: presentes.size, p: est.porPop };

        // 7. Aviso no WhatsApp (so de rodada boa e normal).
        if (alertaLigado()) {
            resultado.avisos = await processarAvisos(grupos, presentes, ms, caiuMin ?? ms);
        }

        resultado.gravacoes = await gravar(ops, ms);
        return resultado;
    }

    async function executar() {
        const inicio = agora();
        if (!(await carregarEstado())) return registrarFalha('estado_nao_lido', inicio, { semGravar: true });
        let leitura = await lerValidado();
        if (!leitura.ok) return registrarFalha(leitura.motivo, inicio);

        const ref = est.anteriores ? est.anteriores.size : null;
        let brusca = false;
        if (ehBrusca(leitura.logins.length, ref)) {
            await esperar(REPETIR_LEITURA_MS);
            const segunda = await lerValidado();
            if (!segunda.ok || !ehBrusca(segunda.logins.length, ref) || !batem(leitura.logins.length, segunda.logins.length)) {
                return registrarFalha(segunda.ok ? 'queda_brusca_nao_confirmada' : segunda.motivo, agora());
            }
            leitura = segunda;
            brusca = ref !== null && ref > 0;
        }

        const ms = agora();
        await garantirMapa(ms);
        est.popSessao = leitura.popSessao;

        try {
            const buraco = !est.anteriores || est.ultimaOkMs === null || ms - est.ultimaOkMs > BURACO_MS;
            const r = buraco ? await linhaDeBase(leitura, ms) : await rodadaNormal(leitura, ms, brusca);
            if (brusca) r.queda_brusca = true;
            if (r.novas_quedas || r.voltaram || r.linha_de_base) {
                console.log(`📶 rede: ${r.total} online${r.linha_de_base ? ' (linha de base)' : ''}, ${r.novas_quedas || 0} queda(s) nova(s), ${r.voltaram || 0} voltaram`);
            }
            return r;
        } catch (e) {
            console.error('⚠️ rede: rodada boa nao gravada —', e.message);
            return { ok: true, erro_gravacao: String(e.message || e).slice(0, 200) };
        }
    }

    async function rodada() {
        if (rodando) return { pulada: 'em_execucao' };
        rodando = true;
        try { return await executar(); } finally { rodando = false; }
    }

    return {
        rodada,
        carregarEstado,
        mapa: () => est.mapa,
        garantirMapa: () => garantirMapa(agora()),
        _estado: est,
    };
}

// ─────────────────────────────────────────────────────
// Instancia unica (timer)
// ─────────────────────────────────────────────────────

let instancia = null;

function iniciarColeta(db, deps = {}) {
    if (!instancia) instancia = criarColetor({ db, ...deps });
    return instancia;
}

const coletorAtual = () => instancia;

/**
 * Logins com queda aberta agora (ausente da ultima rodada ou evento sem
 * `voltou_em`), da memoria do coletor deste processo. null = coletor parado.
 */
function loginsCaidosAgora() {
    const est = instancia?._estado;
    if (!est || !est.anteriores) return null;
    const caidos = new Set(est.ausentes.keys());
    for (const [l, e] of est.eventos) if (e && !e.voltou_em) caidos.add(l);
    return caidos;
}

// ─────────────────────────────────────────────────────
// Retencao (limpeza das 03h): sempre `where` + `limit`
// ─────────────────────────────────────────────────────

async function limparRetencao(db, agoraMs = Date.now()) {
    const hoje = diaBRT(agoraMs);
    const apagados = {};
    for (const [colecao, dias] of Object.entries(RETENCAO)) {
        try {
            const corte = diasAntes(hoje, dias);
            const snap = await db.collection(colecao).where('dia', '<', corte).limit(LOTE_RETENCAO).get();
            apagados[colecao] = snap.size;
            if (!snap.size) continue;
            const batch = db.batch();
            snap.docs.forEach((d) => batch.delete(d.ref || db.collection(colecao).doc(d.id)));
            await batch.commit();
            console.log(`   🗑️ ${snap.size} registros antigos de ${colecao}`);
        } catch (e) {
            console.error(`⚠️ retencao ${colecao}:`, e.message);
        }
    }
    return apagados;
}

module.exports = {
    habilitado,
    alertaHabilitado,
    criarColetor,
    iniciarColeta,
    coletorAtual,
    loginsCaidosAgora,
    criarEnvioAdmins,
    destinosAlerta,
    carregarMapaRede,
    interpretarResposta,
    gruposEmMassa,
    ruasPorPon,
    ruaDaPon,
    normalizarRua,
    limparRetencao,
    baldeBRT,
    diasAntes,
    textoAvisoQueda,
    textoAvisoVolta,
    INTERVALO_MS,
    PRIMEIRA_RODADA_MS,
    REPETIR_LEITURA_MS,
    BURACO_MS,
    RETENCAO,
    COL_AGORA,
    DOC_AGORA,
    COL_SERIE,
    COL_EVENTOS,
};
