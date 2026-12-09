// services/efi/cliente.js
// =====================================================
// Cliente fino da API de Cobrancas da Efi (boleto/carne), sem SDK, com fetch nativo.
//
// Nasce DESLIGADO: so liga com EFI_ENABLED=true. Desligado ou sem credencial,
// NENHUMA chamada de rede e feita (ErroEfi 'efi_desligada' / 'efi_sem_configuracao').
// Variaveis (no .env da VPS, nunca no repo): EFI_ENABLED, EFI_AMBIENTE
// (homologacao|producao, padrao homologacao), EFI_CLIENT_ID, EFI_CLIENT_SECRET.
//
// Regras:
// - A Efi NAO tem chave de idempotencia. Em criacao (carne, boleto avulso), timeout,
//   erro de rede ou 5xx viram ErroEfi('incerto') e NUNCA sao repetidos aqui: quem
//   chama decide (procurando antes por custom_id). 4xx vira 'recusado'.
// - So GET repete (1 vez, so em erro de rede). 401 renova o token e repete 1 vez
//   (a Efi rejeitou antes de processar, entao e seguro).
// - Token OAuth (600 s) fica em memoria ate ~60 s antes de vencer; chamadas
//   simultaneas dividem UMA requisicao de token.
// - client_secret e access_token nunca entram em log nem em mensagem de erro.
// - Valores sempre em centavos inteiros; datas AAAA-MM-DD.
// =====================================================
'use strict';

const BASES = {
    producao: 'https://cobrancas.api.efipay.com.br',
    homologacao: 'https://cobrancas-h.api.efipay.com.br',
};
const TIMEOUT_PADRAO_MS = 20000;
const FOLGA_TOKEN_MS = 60 * 1000;

class ErroEfi extends Error {
    constructor(codigo, mensagem, extra) {
        super(mensagem || codigo);
        this.name = 'ErroEfi';
        this.codigo = codigo;
        if (extra && extra.status !== undefined) this.status = extra.status;
    }
}

// ---------- configuracao ----------
function habilitada(env = process.env) {
    return String(env.EFI_ENABLED || '').trim().toLowerCase() === 'true';
}
function configCompleta(env = process.env) {
    return Boolean(String(env.EFI_CLIENT_ID || '').trim() && String(env.EFI_CLIENT_SECRET || '').trim());
}
function ambiente(env = process.env) {
    return String(env.EFI_AMBIENTE || '').trim().toLowerCase() === 'producao' ? 'producao' : 'homologacao';
}
function baseUrl(env = process.env) {
    return BASES[ambiente(env)];
}
function exigirConfig(env) {
    if (!habilitada(env)) throw new ErroEfi('efi_desligada', 'Efi desligada (EFI_ENABLED != true).');
    if (!configCompleta(env)) throw new ErroEfi('efi_sem_configuracao', 'Efi sem EFI_CLIENT_ID/EFI_CLIENT_SECRET.');
}

function resolverDeps(deps = {}) {
    return {
        fetch: deps.fetch || globalThis.fetch,
        agora: deps.agora || (() => Date.now()),
        env: deps.env || process.env,
        timeoutMs: deps.timeoutMs || TIMEOUT_PADRAO_MS,
    };
}

// ---------- token ----------
// { chave, token, venceEm, emVoo }
let cacheToken = { chave: null, token: null, venceEm: 0, emVoo: null };

function _resetarToken() {
    cacheToken = { chave: null, token: null, venceEm: 0, emVoo: null };
}

async function obterToken(d) {
    const chave = `${ambiente(d.env)}|${d.env.EFI_CLIENT_ID}`;
    if (cacheToken.chave !== chave) cacheToken = { chave, token: null, venceEm: 0, emVoo: null };
    if (cacheToken.token && d.agora() < cacheToken.venceEm) return cacheToken.token;
    if (cacheToken.emVoo) return cacheToken.emVoo;

    const emVoo = (async () => {
        const basic = Buffer.from(`${d.env.EFI_CLIENT_ID}:${d.env.EFI_CLIENT_SECRET}`).toString('base64');
        let resp;
        try {
            resp = await d.fetch(`${baseUrl(d.env)}/v1/authorize`, {
                method: 'POST',
                headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ grant_type: 'client_credentials' }),
                signal: AbortSignal.timeout(d.timeoutMs),
            });
        } catch (e) {
            throw new ErroEfi('rede', 'Falha de rede ao autenticar na Efi.');
        }
        if (!resp.ok) throw new ErroEfi('auth_falhou', `Efi recusou a autenticacao (HTTP ${resp.status}).`, { status: resp.status });
        const corpo = await lerJson(resp);
        if (!corpo || !corpo.access_token) throw new ErroEfi('auth_falhou', 'Resposta de autenticacao da Efi sem access_token.');
        const duracaoMs = (Number(corpo.expires_in) || 600) * 1000;
        cacheToken.token = corpo.access_token;
        cacheToken.venceEm = d.agora() + Math.max(0, duracaoMs - FOLGA_TOKEN_MS);
        return cacheToken.token;
    })();
    cacheToken.emVoo = emVoo;
    try {
        return await emVoo;
    } finally {
        if (cacheToken.emVoo === emVoo) cacheToken.emVoo = null;
    }
}

async function lerJson(resp) {
    try {
        return await resp.json();
    } catch (e) {
        return null;
    }
}

// Extrai um texto legivel do corpo de erro da Efi, sem eco de credenciais.
function detalheDoErro(corpo) {
    if (!corpo) return '';
    const partes = [];
    if (typeof corpo.error_description === 'string') partes.push(corpo.error_description);
    else if (corpo.error_description && typeof corpo.error_description === 'object') {
        const { property, message } = corpo.error_description;
        partes.push([property, message].filter(Boolean).join(': '));
    }
    if (typeof corpo.mensagem === 'string') partes.push(corpo.mensagem);
    if (typeof corpo.message === 'string') partes.push(corpo.message);
    if (!partes.length && typeof corpo.error === 'string') partes.push(corpo.error);
    return partes.filter(Boolean).join(' | ').slice(0, 300);
}

// opcoes: { criacao: bool (sem retry, falha ambigua = 'incerto'), repetirRede: bool (so GET) }
async function requisitar(metodo, caminho, corpo, deps, opcoes = {}) {
    const d = resolverDeps(deps);
    exigirConfig(d.env);

    let renovou = false;
    let tentativasRede = 0;
    for (;;) {
        const token = await obterToken(d);
        let resp;
        try {
            resp = await d.fetch(`${baseUrl(d.env)}${caminho}`, {
                method: metodo,
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: corpo === undefined ? undefined : JSON.stringify(corpo),
                signal: AbortSignal.timeout(d.timeoutMs),
            });
        } catch (e) {
            if (opcoes.criacao) {
                throw new ErroEfi('incerto', 'Sem resposta da Efi (timeout/rede): o resultado e incerto, confira antes de tentar de novo.');
            }
            if (opcoes.repetirRede && tentativasRede < 1) {
                tentativasRede += 1;
                continue;
            }
            throw new ErroEfi('rede', 'Falha de rede ao falar com a Efi.');
        }

        if (resp.status === 401 && !renovou) {
            renovou = true;
            cacheToken.token = null;
            cacheToken.venceEm = 0;
            continue;
        }
        const json = await lerJson(resp);
        if (resp.ok) return json;

        // Conferido na homologacao (07/12/2026): baixa de item ja baixado volta
        // HTTP 500 com code 3500038 'charge_is_not_waiting_nor_unpaid'. Sem
        // isto caia em efi_indisponivel. Carne cancelado/finalizado tem outro
        // code (3500083 carnet_is_finished) e segue como erro.
        if (opcoes.detectarJaPago && json && (json.code === 3500038 || json.error === 'charge_is_not_waiting_nor_unpaid')) {
            throw new ErroEfi('ja_pago', `Efi informa que ja esta pago/baixado: ${detalheDoErro(json)}`, { status: resp.status });
        }

        if (resp.status >= 500) {
            if (opcoes.criacao) {
                throw new ErroEfi('incerto', `Efi respondeu ${resp.status}: o resultado e incerto, confira antes de tentar de novo.`, { status: resp.status });
            }
            throw new ErroEfi('efi_indisponivel', `Efi indisponivel (HTTP ${resp.status}).`, { status: resp.status });
        }
        const detalhe = detalheDoErro(json);
        if (opcoes.detectarJaPago && /pag|paid|settled|liquid|baixa/i.test(detalhe)) {
            throw new ErroEfi('ja_pago', `Efi informa que ja esta pago/baixado: ${detalhe}`, { status: resp.status });
        }
        throw new ErroEfi('recusado', `Efi recusou (HTTP ${resp.status})${detalhe ? `: ${detalhe}` : ''}`, { status: resp.status });
    }
}

// ---------- validacao ----------
function soDigitos(v) {
    return String(v === undefined || v === null ? '' : v).replace(/\D/g, '');
}
function centavosValidos(v) {
    return Number.isInteger(v) && v > 0;
}
function dataValida(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const dt = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === s;
}
function invalido(msg) {
    return new ErroEfi('validacao', msg);
}

function montarCliente(cliente) {
    if (!cliente || typeof cliente !== 'object') throw invalido('cliente obrigatorio.');
    const nome = String(cliente.nome || '').trim();
    if (!nome) throw invalido('cliente.nome obrigatorio.');
    const cpf = soDigitos(cliente.cpf);
    if (cpf.length !== 11) throw invalido('cliente.cpf deve ter 11 digitos.');
    let tel = soDigitos(cliente.telefone);
    if ((tel.length === 12 || tel.length === 13) && tel.startsWith('55')) tel = tel.slice(2);
    if (tel.length < 10 || tel.length > 11) throw invalido('cliente.telefone deve ter DDD + 8/9 digitos.');
    const out = { name: nome, cpf, phone_number: tel };
    // CONFERIR NA HOMOLOGACAO: a doc nao marca e-mail como obrigatorio; so enviado quando existe.
    const email = String(cliente.email || '').trim();
    if (email) out.email = email;
    return out;
}

function montarItens(itens) {
    if (!Array.isArray(itens) || !itens.length) throw invalido('itens obrigatorios.');
    return itens.map((it, i) => {
        const nome = String((it && it.nome) || '').trim();
        if (!nome) throw invalido(`itens[${i}].nome obrigatorio.`);
        if (!centavosValidos(it.valorCentavos)) throw invalido(`itens[${i}].valorCentavos deve ser inteiro > 0 (centavos).`);
        return { name: nome, value: it.valorCentavos, amount: 1 };
    });
}

function montarConfiguracoes({ multa, juros } = {}) {
    const cfg = {};
    // CONFERIR NA HOMOLOGACAO: unidade de fine/interest. Pelos exemplos da doc,
    // fine 200 = 2% e interest 33 = 0,033% ao dia (inteiros, 2 casas implicitas).
    if (multa !== undefined && multa !== null) {
        if (!Number.isInteger(multa) || multa < 0) throw invalido('multa deve ser inteiro >= 0.');
        cfg.fine = multa;
    }
    if (juros !== undefined && juros !== null) {
        if (!Number.isInteger(juros) || juros < 0) throw invalido('juros deve ser inteiro >= 0.');
        cfg.interest = juros;
    }
    return Object.keys(cfg).length ? cfg : undefined;
}

function exigirCustomId(customId) {
    if (!customId || typeof customId !== 'string' || customId.length > 255) {
        throw invalido('customId obrigatorio (texto de ate 255 caracteres).');
    }
}

// ---------- normalizacao ----------
function normalizarPix(pix) {
    if (!pix || (!pix.qrcode && !pix.qrcode_image)) return undefined;
    return { copiaECola: pix.qrcode || null, qrcodeImagem: pix.qrcode_image || null };
}

function normalizarParcela(c) {
    const out = {
        parcela: c.parcel,
        chargeId: c.charge_id,
        status: c.status,
        valorCentavos: c.value,
        vencimento: c.expire_at,
        url: c.url || c.parcel_link || null,
        codigoBarras: c.barcode || null,
    };
    const pix = normalizarPix(c.pix);
    if (pix) out.pix = pix;
    return out;
}

function normalizarCarne(resposta) {
    const data = (resposta && resposta.data) || resposta || {};
    const pdf = data.pdf || {};
    return {
        carnetId: data.carnet_id,
        status: data.status,
        link: data.link || data.carnet_link || null,
        pdf: pdf.carnet || null,
        capa: data.cover || pdf.cover || null,
        customId: data.custom_id,
        parcelas: (data.charges || []).map(normalizarParcela),
    };
}

function normalizarCobranca(resposta) {
    const data = (resposta && resposta.data) || resposta || {};
    const out = {
        chargeId: data.charge_id,
        status: data.status,
        link: data.link || data.billet_link || null,
        pdf: (data.pdf && data.pdf.charge) || null,
        codigoBarras: data.barcode || null,
        valorCentavos: data.total,
        vencimento: data.expire_at,
    };
    const pix = normalizarPix(data.pix);
    if (pix) out.pix = pix;
    return out;
}

// ---------- operacoes ----------
async function criarCarne(params, deps) {
    const p = params || {};
    const items = montarItens(p.itens);
    const customer = montarCliente(p.cliente);
    if (!Number.isInteger(p.parcelas) || p.parcelas < 2 || p.parcelas > 12) throw invalido('parcelas deve ser inteiro de 2 a 12.');
    if (!dataValida(p.primeiroVencimento)) throw invalido('primeiroVencimento deve ser AAAA-MM-DD valido.');
    exigirCustomId(p.customId);
    if (p.mensagem !== undefined && p.mensagem !== null && String(p.mensagem).length > 80) throw invalido('mensagem tem no maximo 80 caracteres.');
    const configurations = montarConfiguracoes(p);

    const corpo = {
        items,
        customer,
        expire_at: p.primeiroVencimento,
        repeats: p.parcelas,
        split_items: false,
        metadata: { custom_id: p.customId },
    };
    if (configurations) corpo.configurations = configurations;
    if (p.mensagem) corpo.message = String(p.mensagem);
    // CONFERIR NA HOMOLOGACAO: a doc de POST /v1/carnet nao lista campo para ligar o PIX (Bolix);
    // a resposta so traz `pix` quando a conta/aplicacao tem Bolix. Nenhum campo e enviado por p.pix.

    const resp = await requisitar('POST', '/v1/carnet', corpo, deps, { criacao: true });
    return normalizarCarne(resp);
}

async function consultarCarne(carnetId, deps) {
    if (!carnetId) throw invalido('carnetId obrigatorio.');
    const resp = await requisitar('GET', `/v1/carnet/${encodeURIComponent(carnetId)}`, undefined, deps, { repetirRede: true });
    return normalizarCarne(resp);
}

function exigirParcela(parcela) {
    if (!Number.isInteger(parcela) || parcela < 1 || parcela > 12) throw invalido('parcela deve ser inteiro de 1 a 12.');
}

async function cancelarParcela(carnetId, parcela, deps) {
    if (!carnetId) throw invalido('carnetId obrigatorio.');
    exigirParcela(parcela);
    await requisitar('PUT', `/v1/carnet/${encodeURIComponent(carnetId)}/parcel/${parcela}/cancel`, undefined, deps);
    return { ok: true };
}

async function cancelarCarne(carnetId, deps) {
    if (!carnetId) throw invalido('carnetId obrigatorio.');
    await requisitar('PUT', `/v1/carnet/${encodeURIComponent(carnetId)}/cancel`, undefined, deps);
    return { ok: true };
}

// Baixa manual de UMA PARCELA de carne (sem tarifa, sem movimento financeiro na Efi).
// A doc manda usar o endpoint do carne para parcelas (settleCarnetParcel), nao /v1/charge/:id/settle.
async function liquidarParcela(carnetId, parcela, deps) {
    if (!carnetId) throw invalido('carnetId obrigatorio.');
    exigirParcela(parcela);
    // Ja paga: HTTP 500 code 3500038 (conferido na homologacao); 4xx com palavra de pago segue valendo.
    await requisitar('PUT', `/v1/carnet/${encodeURIComponent(carnetId)}/parcel/${parcela}/settle`, undefined, deps, { detectarJaPago: true });
    return { ok: true };
}

// Baixa manual de boleto AVULSO (PUT /v1/charge/:id/settle).
async function liquidarCobranca(chargeId, deps) {
    if (!chargeId) throw invalido('chargeId obrigatorio.');
    await requisitar('PUT', `/v1/charge/${encodeURIComponent(chargeId)}/settle`, undefined, deps, { detectarJaPago: true });
    return { ok: true };
}

async function criarCobranca(params, deps) {
    const p = params || {};
    const items = montarItens([p.item]);
    const customer = montarCliente(p.cliente);
    if (!dataValida(p.vencimento)) throw invalido('vencimento deve ser AAAA-MM-DD valido.');
    exigirCustomId(p.customId);

    const corpo = {
        items,
        metadata: { custom_id: p.customId },
        payment: { banking_billet: { expire_at: p.vencimento, customer } },
    };
    // CONFERIR NA HOMOLOGACAO: a doc de one-step nao lista campo para Bolix (PIX no boleto);
    // endereco no customer pode ser exigido em boleto avulso (exemplos da doc sempre enviam).
    const resp = await requisitar('POST', '/v1/charge/one-step', corpo, deps, { criacao: true });
    return normalizarCobranca(resp);
}

// Procura cobrancas pelo custom_id (GET /v1/charges, BETA, com limite diario).
// Serve para conferir um 'incerto' antes de qualquer nova tentativa.
async function buscarPorCustomId(customId, { tipo = 'carnet', inicio, fim } = {}, deps) {
    exigirCustomId(customId);
    if (!dataValida(inicio) || !dataValida(fim)) throw invalido('inicio e fim (AAAA-MM-DD) obrigatorios.');
    // Conferido na homologacao: charge_type aceita 'carnet' e 'billet' ('banking_billet' = 400);
    // custom_id filtra por igualdade (o filtro abaixo fica como garantia).
    const q = new URLSearchParams({ charge_type: tipo, begin_date: inicio, end_date: fim, custom_id: customId });
    const resp = await requisitar('GET', `/v1/charges?${q.toString()}`, undefined, deps, { repetirRede: true });
    const lista = (resp && resp.data) || [];
    return (Array.isArray(lista) ? lista : [])
        // So o custom_id EXATO (#55): cobranca sem custom_id ou com outro nao e
        // desta chave, mesmo que a Efi ignore o filtro da consulta.
        .filter((c) => c && c.custom_id === customId)
        .map((c) => ({
            chargeId: c.id || c.charge_id,
            carnetId: c.carnet_id,
            status: c.status,
            valorCentavos: c.total !== undefined ? c.total : c.value,
            // Conferido na homologacao: em GET /v1/charges o vencimento vem
            // dentro de payment.<metodo>.expire_at, nao na raiz.
            vencimento: c.expire_at || c.payment?.carnet?.expire_at || c.payment?.banking_billet?.expire_at,
            customId: c.custom_id,
        }));
}

module.exports = {
    ErroEfi,
    habilitada,
    configCompleta,
    ambiente,
    baseUrl,
    criarCarne,
    consultarCarne,
    cancelarParcela,
    cancelarCarne,
    liquidarParcela,
    liquidarCobranca,
    criarCobranca,
    buscarPorCustomId,
    _resetarToken,
};
