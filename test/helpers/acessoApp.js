// test/helpers/acessoApp.js
// App HTTP com a MESMA porta do index.js (config/httpApp.js) e, no lugar dos
// handlers reais, um stub por rota registrada (lista tirada do router de
// verdade). Serve para provar a porta de permissao rota a rota sem rodar
// WhatsApp, SGP, OLT nem Efi. O banco e o Firestore falso em memoria.
'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const METODOS = ['get', 'post', 'put', 'patch', 'delete'];

// Rotas registradas direto no index.js (fora do routes/index.js).
const ROTAS_INDEX = [
    { metodo: 'get', caminho: '/api/whatsapp/qr' },
    { metodo: 'get', caminho: '/api/status-stream' },
    { metodo: 'get', caminho: '/api/status' },
];

function coringa() {
    const alvo = function () {};
    return new Proxy(alvo, {
        get: (_, p) => (p === 'then' || typeof p === 'symbol' ? undefined : coringa()),
        apply: () => coringa(),
        construct: () => coringa(),
    });
}
const ctxFalso = (db) => new Proxy({ fs, path, db }, {
    get: (t, p) => (p in t ? t[p] : coringa()),
});

function listarRotas(app) {
    const rotas = [];
    for (const layer of app.router.stack) {
        if (!layer.route) continue;
        for (const caminho of [].concat(layer.route.path)) {
            for (const metodo of Object.keys(layer.route.methods)) {
                if (METODOS.includes(metodo)) rotas.push({ metodo, caminho });
            }
        }
    }
    return rotas;
}

/** Todas as rotas do app de verdade (routes/index.js + index.js), sem repetir. */
function rotasReais(db) {
    const { configurarHttp } = require('../../config/httpApp');
    const app = express();
    configurarHttp(app, { db });
    require('../../routes/index')(app, ctxFalso(db));
    const vistas = new Set();
    return [...listarRotas(app), ...ROTAS_INDEX].filter((r) => {
        const k = `${r.metodo} ${r.caminho}`;
        if (vistas.has(k)) return false;
        vistas.add(k);
        return true;
    });
}

/**
 * App com a porta real e um stub em cada rota. `handlers` sobrepoe o stub de
 * uma rota: { 'post /api/x': (req, res) => ... }. `reais` monta modulos de
 * rota de verdade (ex.: ['auth', 'usuarios']) ANTES dos stubs.
 */
function montarApp(db, { handlers = {}, reais = [] } = {}) {
    const { configurarHttp, tratarErros } = require('../../config/httpApp');
    const app = express();
    configurarHttp(app, { db });
    const ctx = ctxFalso(db);
    for (const nome of reais) require(`../../routes/${nome}`)(app, ctx);
    const chamadas = [];
    for (const { metodo, caminho } of rotasReais(db)) {
        const k = `${metodo} ${caminho}`;
        app[metodo](caminho, handlers[k] || ((req, res) => {
            chamadas.push(k);
            res.json({ chegou: true, rota: k });
        }));
    }
    tratarErros(app);
    app.chamadas = chamadas;
    return app;
}

let seq = 0;
const novoIp = () => `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${++seq & 255}`;
const req = (app, metodo, caminho) => request(app)[metodo](caminho).set('X-Forwarded-For', novoIp());
const concreto = (caminho) => caminho.replace(/:[A-Za-z0-9_]+\??/g, '1');

const assinar = (payload, opcoes = {}) => jwt.sign(payload, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h', ...opcoes });
const tokenLegado = () => assinar({ role: 'admin' });
const tokenEmergencia = () => assinar({ sub: 'emergencia', emergencia: true, papeis: ['emergencia'] });
const tokenPessoa = (u) => assinar({ tipo: 'pessoa', sub: u.id || u.login, nome: u.nome, papeis: u.papeis, pops: u.pops, v: u.versao_token ?? 1 });

/** Grava um usuario direto no Firestore falso (sem passar pela API). */
async function gravarUsuario(db, { login, papeis, extras = [], negadas = [], pops = ['*'], limites = {}, ativo = true, versao_token = 1, trocar_senha = false, senha_hash = null, nome = null }) {
    const doc = { login, nome: nome || login, papeis, extras, negadas, pops, limites, ativo, versao_token, trocar_senha, senha_hash };
    await db.collection('usuarios').doc(login).set(doc);
    require('../../services/usuarios').limparCache(login);
    return { id: login, ...doc };
}

/** :ref do ciclo atual (MM-AAAA) de quem vence no dia `dia`, e o de `meses` antes. */
function refCiclo(dia = 10, meses = 0) {
    const { getCicloAtual } = require('../../services/statusService');
    const c = getCicloAtual(dia);
    const total = c.anoRef * 12 + (c.mesRef - 1) - meses;
    return `${String((total % 12) + 1).padStart(2, '0')}-${Math.floor(total / 12)}`;
}

module.exports = { montarApp, rotasReais, req, novoIp, concreto, assinar, tokenLegado, tokenEmergencia, tokenPessoa, gravarUsuario, refCiclo, ROTAS_INDEX };
