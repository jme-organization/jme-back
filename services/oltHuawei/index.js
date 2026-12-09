// services/oltHuawei/index.js
// =====================================================
// Ponto de entrada do modulo da OLT Huawei MA5680T (SOMENTE LEITURA).
//
// Nasce DESLIGADO: so liga com OLT_ENABLED=true. Nao ha timer nem boot
// automatico — a OLT so e tocada quando uma rota GET /api/olt/* e chamada.
// Variaveis (no .env, nunca no repo): OLT_HOST, OLT_PORT, OLT_USER, OLT_PASS,
// OLT_ENABLED.
// =====================================================
'use strict';

const { Operador } = require('./operador');
const { criarLeituras } = require('./leituras');

const TTL = { estado: 60 * 1000, sinal: 60 * 1000, alarmes: 30 * 1000 };

function habilitada(env = process.env) {
    return String(env.OLT_ENABLED || '').trim().toLowerCase() === 'true';
}

function configDoAmbiente(env = process.env) {
    return {
        host: env.OLT_HOST,
        port: Number(env.OLT_PORT) || 22,
        user: env.OLT_USER,
        pass: env.OLT_PASS,
    };
}

function configCompleta(env = process.env) {
    const c = configDoAmbiente(env);
    return Boolean(c.host && c.user && c.pass);
}

// Cache com TTL + dedupe de chamadas simultaneas: a tela nunca dispara coleta
// por clique; varias abas pedindo a mesma coisa viram UM comando na OLT.
function criarCache(agora = () => Date.now()) {
    const itens = new Map();
    return async function lembrar(chave, ttlMs, buscar) {
        const hit = itens.get(chave);
        if (hit && hit.expira > agora()) return hit.promessa;
        const promessa = Promise.resolve().then(buscar);
        itens.set(chave, { expira: agora() + ttlMs, promessa });
        promessa.catch(() => { if (itens.get(chave) && itens.get(chave).promessa === promessa) itens.delete(chave); });
        return promessa;
    };
}

let operador = null;
let leituras = null;
const lembrar = criarCache();

// Cria sob demanda (so quando uma rota precisa). Nunca no boot.
function obterLeituras() {
    if (!leituras) {
        operador = new Operador(configDoAmbiente());
        leituras = criarLeituras(operador);
    }
    return leituras;
}

function encerrar() {
    if (operador) operador.fechar();
    operador = null;
    leituras = null;
}

module.exports = { habilitada, configDoAmbiente, configCompleta, obterLeituras, encerrar, criarCache, lembrar, TTL };
