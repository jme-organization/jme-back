// services/fttxService.js
// =====================================================
// FTTH do SGP — as ONUs da OLT, lidas e operadas pelo painel.
//
// Irmao do `sgpService.js`, e NAO reusa o cliente HTTP dele de proposito: aquele
// sempre faz POST com JSON, e as rotas /api/fttx/ sao GET **com corpo**
// form-urlencoded. Medido contra producao em 07/09/2026.
//
// Onde a credencial viaja: SEMPRE no corpo. Nao e preferencia — no teste, a
// mesma rota com `?app=&token=` na querystring respondeu 403 e no corpo
// respondeu 200. De quebra o token nao entra em log de proxy nem de acesso.
//
// O que a instalacao tem (07/09/2026):
//   OLT id 2  — MA5680T (Huawei), 414 ONUs, 16 PONs   <- a unica em uso
//   OLT id 1  — OLT-OURONET (C-DATA), 0 ONUs
//
// Rotas e tempos medidos:
//   GET /api/fttx/onu/list/          200 · 1,0 a 1,7 s · 286 KB · 414 ONUs
//   GET /api/fttx/olt/list/          200 · rapido
//   GET /api/fttx/olt/{id}/pon/list/ 200 · rapido
//   GET /api/fttx/olt/{id}/unauth/   200 · 12,8 s  <- fala com a OLT na hora
//   GET /api/fttx/onu/{id}/          200
//   GET /api/fttx/onutype/list/      403 · bloqueio do proprio SGP (ver o plano)
//
// Plano e as duas rodadas de revisao adversarial: .specs/planos/fttx-onu-painel.md
// =====================================================
'use strict';

const sgpGate = require('./sgpGate');

// A unica OLT em uso. Se a OLT-OURONET entrar em operacao um dia, isto vira
// parametro — hoje seria uma tela de escolha com uma opcao so.
const OLT_ID = 2;

// O que a autorizacao usa por padrao, tirado do que a base PROVA e do form do
// proprio SGP (lido no select da tela "ONU Editar" em 07/09/2026):
//
//   onutype    — a documentacao do Postman diz "integer" e MENTE: o form manda a
//                string 'ONU-1'. Foi por isso que a caca pelo id numerico nunca
//                achou nada, e por isso o 403 em /api/fttx/onutype/list/ deixou
//                de importar. As 414 ONUs da base sao todas ONU-1.
//   onutemplate— 3 = TEMPLATE HUAWEI NE, o usado na MA5680T. (4 = Huawei/Nokia,
//                1 e 2 = C-DATA, que nao esta em uso.)
//   vlan       — 100 em 414 de 414.
const ONU_TYPE = 'ONU-1';
const ONU_TEMPLATE_HUAWEI = 3;
const VLAN_PADRAO = 100;

// BRIDGE = 1; PPPOE = 2; BRIDGE_WAN = 3; DHCP = 4 — valores fixos, documentados.
// A rota que os lista responde 403, e nao faz falta.
const MODOS = { bridge: 1, pppoe: 2, bridge_wan: 3, dhcp: 4 };

// 45s, e nao os 20s do sgpService: o `unauth` ja mediu 12,8s e depende da OLT
// estar de bom humor. Nao da pra esticar o timeout de la, que e o da cobranca.
const TIMEOUT_MS = 45000;

// A copia da lista de ONU vive este tanto. A tela abre instantanea e o dado
// nunca passa de um minuto. Confirmacao de operacao NAO usa esta copia — ver
// `listarOnus({ fresco: true })`.
const CACHE_MS = 60 * 1000;

const HOST_PERMITIDO = /(^|\.)sgp\.tsmx\.com\.br$/i;

let urlValidada = null;

function urlBase() {
    if (urlValidada !== null) return urlValidada;
    const bruta = String(process.env.SGP_URL || '').trim().replace(/\/+$/, '');
    if (!bruta) {
        console.error('⚠️ SGP_URL nao definida — FTTX desligado');
        urlValidada = '';
        return urlValidada;
    }
    try {
        const u = new URL(bruta);
        if (u.protocol !== 'https:' || !HOST_PERMITIDO.test(u.hostname)) {
            console.error('⚠️ SGP_URL invalida pro FTTX — integracao desligada');
            urlValidada = '';
        } else {
            urlValidada = u.origin;
        }
    } catch (_) {
        urlValidada = '';
    }
    return urlValidada;
}

function fttxAtivo() {
    return Boolean(process.env.SGP_APP && process.env.SGP_TOKEN && urlBase());
}

// A escrita (deauth, reset, auth) nasce DESLIGADA. O dono liga so pra sessao de
// teste combinada, quando o protocolo de cada rota for provado com ele olhando.
// Ver "Como se prova que ficou pronto" no plano.
function escritaHabilitada() {
    return process.env.FTTX_ESCRITA_HABILITADA === 'true';
}

// POR QUE `https.request` E NAO `fetch`
//
// As rotas /api/fttx/ sao GET e so autenticam com `app`+`token` NO CORPO — em
// querystring o SGP responde 403 (medido). Ou seja: GET com corpo.
//
// O `fetch` do Node recusa isso na cara: "Request with GET/HEAD method cannot
// have body" — e a especificacao do Fetch, nao um bug. O `curl` faz, o `fetch`
// nao. Isso derrubou a primeira versao deste servico em producao, em 07/09/2026.
// O modulo `https` nativo nao tem essa proibicao.
//
// Nao adianta trocar por POST: as mesmas rotas respondem 405 (medido).
const https = require('node:https');

function requisicaoBruta(url, metodo, corpo, timeoutMs) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.request({
            hostname: u.hostname,
            port: u.port || 443,
            path: u.pathname + u.search,
            method: metodo,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(corpo),
            },
        }, resp => {
            let texto = '';
            resp.setEncoding('utf8');
            resp.on('data', pedaco => { texto += pedaco; });
            resp.on('end', () => resolve({ status: resp.statusCode, texto }));
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
        });
        req.on('error', reject);
        req.write(corpo);
        req.end();
    });
}

// Nenhum log daqui imprime corpo: ali moram `app`, `token`, login e senha PPPoE.
// Log tem caminho, status e tempo.
async function chamarFttx(caminho, { metodo = 'GET', campos = {} } = {}) {
    const base = urlBase();
    const app = process.env.SGP_APP;
    const token = process.env.SGP_TOKEN;
    if (!base || !app || !token) return null;

    const corpo = new URLSearchParams({ app, token });
    for (const [k, v] of Object.entries(campos)) {
        if (v !== undefined && v !== null && v !== '') corpo.append(k, String(v));
    }

    const comecou = Date.now();
    try {
        const { status, texto } = await requisicaoBruta(
            `${base}${caminho}`, metodo, corpo.toString(), TIMEOUT_MS
        );
        const ms = Date.now() - comecou;

        if (status < 200 || status >= 300) {
            console.error(`⚠️ FTTX ${metodo} ${caminho} HTTP ${status} em ${ms}ms`);
            return { _httpErro: status, _texto: texto.slice(0, 300) };
        }
        if (ms > 5000) console.log(`🐌 FTTX ${caminho} levou ${(ms / 1000).toFixed(1)}s`);
        if (!texto.trim()) return { _vazio: true, _status: status };
        try { return JSON.parse(texto); } catch (_) { return { _naoJson: true, _status: status }; }
    } catch (e) {
        console.error(`⚠️ FTTX ${caminho} falhou: ${e.name === 'TimeoutError' ? 'timeout' : e.name}`);
        return null;
    }
}

// ─────────────────────────────────────────────────────
// Lista de ONU, com a copia de 60s
// ─────────────────────────────────────────────────────

let cache = { em: 0, onus: null };

/**
 * As ONUs da OLT. Por padrao devolve a copia (ate 60s de idade).
 *
 * `fresco: true` ignora a copia e vai no SGP — e o que a confirmacao de job usa.
 * Decidir sobre dado de 60s atras daria "confirmado" falso: a leitura poderia
 * ser anterior ao proprio comando.
 */
// A lista do SGP traz, por ONU, a senha do PPPoE (`password`), as do Wi-Fi
// (`wifi_password`, `wifi_password5`) e o acesso de gerencia (`onu_login`,
// `onu_password`, `onu_cmd`). Nada aqui usa isso, e a lista vai pro navegador
// de quem tem rede.ver: sai antes de entrar na copia. Medido em 07/12/2026.
const SEGREDO_ONU = /passw|senha|secret|token|psk/i;
const SEGREDO_ONU_EXATO = new Set(['onu_login', 'onu_cmd', 'onu_tl1_cmd']);

function semSegredo(onu) {
    if (!onu || typeof onu !== 'object') return onu;
    const limpa = {};
    for (const [k, v] of Object.entries(onu)) {
        if (SEGREDO_ONU_EXATO.has(k) || SEGREDO_ONU.test(k)) continue;
        limpa[k] = v;
    }
    return limpa;
}

async function listarOnus({ fresco = false } = {}) {
    if (!fttxAtivo()) return null;

    const idade = Date.now() - cache.em;
    if (!fresco && cache.onus && idade < CACHE_MS) {
        return { onus: cache.onus, idadeMs: idade, doCache: true };
    }

    // Coalesce: tres cliques em "atualizar agora" viram uma viagem so.
    const dados = await sgpGate.coalescer('fttx:onu/list', () => chamarFttx('/api/fttx/onu/list/'));
    if (!dados || dados._httpErro || !Array.isArray(dados)) return null;

    const onus = dados.map(semSegredo);
    cache = { em: Date.now(), onus };
    return { onus, idadeMs: 0, doCache: false };
}

/**
 * Uma ONU pela chave dupla id + phy_addr.
 *
 * O `id` sozinho nao basta: ele e chave do banco do SGP e pode ser reciclado
 * quando uma ONU sai e outra entra. O `phy_addr` e o serial do equipamento. Se
 * o que o painel viu na tela nao for mais o que esta la, a operacao e recusada
 * em vez de acertar a ONU errada.
 */
async function acharOnu(id, phyAddr, { fresco = true } = {}) {
    const lista = await listarOnus({ fresco });
    if (!lista) return { erro: 'sgp_indisponivel' };

    const onu = lista.onus.find(o => String(o.id) === String(id));
    if (!onu) return { erro: 'nao_encontrada' };

    const vistoNaTela = String(phyAddr || '').trim().toUpperCase();
    const naOlt = String(onu.phy_addr || '').trim().toUpperCase();
    if (!vistoNaTela || vistoNaTela !== naOlt) {
        return { erro: 'serial_divergente', onu };
    }
    return { onu };
}

// ─────────────────────────────────────────────────────
// Topologia e ONUs esperando autorizacao
// ─────────────────────────────────────────────────────

async function listarOlts() {
    if (!fttxAtivo()) return null;
    const d = await sgpGate.coalescer('fttx:olt/list', () => chamarFttx('/api/fttx/olt/list/'));
    return Array.isArray(d) ? d : null;
}

async function listarPons() {
    if (!fttxAtivo()) return null;
    const d = await sgpGate.coalescer('fttx:pon/list',
        () => chamarFttx(`/api/fttx/olt/${OLT_ID}/pon/list/`));
    return Array.isArray(d) ? d : null;
}

/**
 * ONUs plugadas e esperando autorizacao.
 *
 * Custa 12,8s medidos, porque vai perguntar pra OLT na hora. Por isso roda SO
 * quando o dono aperta o botao — nunca em timer. Um poll de 13s batendo na OLT
 * o dia inteiro e candidato a ser uma das causas da lentidao que motivou tudo.
 */
async function listarNaoAutorizadas() {
    if (!fttxAtivo()) return null;
    const d = await sgpGate.coalescer('fttx:unauth',
        () => chamarFttx(`/api/fttx/olt/${OLT_ID}/unauth/`));
    return Array.isArray(d) ? d : null;
}

/**
 * Autoriza uma ONU que esta esperando na OLT.
 *
 * Escreve na fibra: a partir daqui existe cliente ligado que antes nao existia.
 * Quem chama e a fila (`fttxJobs`), que ja checou a flag de escrita.
 *
 * `slot`, `pon` e `serial` vem da linha do `unauth` — sao dados da OLT, nao do
 * navegador. O resto e montado aqui: o painel nao escolhe VLAN nem tipo de ONU.
 */
async function autorizarOnu({ serial, slot, pon, modo, descricao, contratoId, pppoeLogin, pppoeSenha }) {
    const campos = {
        id: serial,
        slot,
        pon,
        onutype: ONU_TYPE,
        onutemplate: ONU_TEMPLATE_HUAWEI,
        vlan: VLAN_PADRAO,
        mode: MODOS[modo] || MODOS.pppoe,
        description: descricao,
    };
    // Campos que so vao quando existem: mandar vazio e diferente de nao mandar,
    // e o SGP guarda o vazio.
    if (contratoId) campos.contrato = contratoId;
    if (pppoeLogin) { campos.service = pppoeLogin; campos.pppoe_login = pppoeLogin; }
    if (pppoeSenha) campos.pppoe_password = pppoeSenha;

    return chamarFttx(`/api/fttx/olt/${OLT_ID}/auth/`, { metodo: 'POST', campos });
}

module.exports = {
    semSegredo,
    OLT_ID,
    CACHE_MS,
    ONU_TYPE,
    ONU_TEMPLATE_HUAWEI,
    VLAN_PADRAO,
    MODOS,
    autorizarOnu,
    fttxAtivo,
    escritaHabilitada,
    chamarFttx,
    listarOnus,
    acharOnu,
    listarOlts,
    listarPons,
    listarNaoAutorizadas,
};
