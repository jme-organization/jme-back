// test/segurancaLogs.test.js — issue #5
//
// Roda fluxos que tocam dado de cliente (cobranca com boleto/PIX do SGP, chamadas
// ao SGP, login) com dados FALSOS e confere que nada do que foi impresso no
// console contem token, senha, CPF nem codigo PIX.
'use strict';

const { criarDbFalso, instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');

const CPF = '529.982.247-25';
const CPF_DIGITOS = '52998224725';
const PIX_COPIA_E_COLA = '00020126580014br.gov.bcb.pix0136a1b2c3d4-FAKE-pix-0000-0000000000005204000053039865802BR5909JME NET6009RECIFE62070503***6304ABCD';
const LINK_BOLETO = 'https://pagamento.exemplo.test/boleto/FAKE-LINK-TOKEN-8842';

const dbFalso = criarDbFalso({
    'sgp/titulo_aberto': {
        lido_em: new Date().toISOString(),
        quantidade: 1, vencidos: 1, total: 79.9,
        maisAntigo: { id: 'T-1', valor: 79.9, vencimento: '2026-01-10', link: LINK_BOLETO, pix: PIX_COPIA_E_COLA },
        cpf: CPF,
    },
});
instalarFirebaseFalso(dbFalso);

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const request = require('supertest');

const SEGREDOS = {
    'token do SGP': process.env.SGP_TOKEN,
    'senha do painel': process.env.ADMIN_SENHA,
    'segredo do JWT': process.env.JWT_SECRET,
    'CPF formatado': CPF,
    'CPF so digitos': CPF_DIGITOS,
    'codigo PIX copia e cola': PIX_COPIA_E_COLA,
    'trecho do codigo PIX': 'br.gov.bcb.pix',
};

function semSegredos(texto, onde) {
    for (const [nome, valor] of Object.entries(SEGREDOS)) {
        assert.ok(!texto.includes(valor), `${nome} apareceu no log (${onde})`);
    }
    // Qualquer JWT (tres blocos base64url) tambem nao pode ir pro log.
    assert.doesNotMatch(texto, /eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/, `JWT apareceu no log (${onde})`);
}

let log;
beforeEach(() => { log = capturarConsole(); });
afterEach(() => log.restaurar());

describe('logs sem dado sensivel', () => {
    test('cobranca com boleto e PIX do SGP (lista aprovada, envio real simulado)', async () => {
        const { dispararCobrancaReal } = require('../services/cobrancaService');
        const enviadas = [];
        const client = {
            getNumberId: async (n) => ({ _serialized: `${n}@c.us` }),
            sendMessage: async (id, texto) => { enviadas.push({ id, texto }); },
        };
        const cliente = {
            id: 'cli-1', nome: 'MARIA DA SILVA', status: 'pendente', cpf: CPF,
            telefone: '81999990000', dia_vencimento: 10, plano: { valor: 79.9 },
        };
        // Esperas anti-ban do disparo (3s + intervalo entre clientes) nao sao o objeto do teste.
        const setTimeoutOriginal = global.setTimeout;
        global.setTimeout = (fn, ms, ...a) => setTimeoutOriginal(fn, ms >= 1000 ? 0 : ms, ...a);
        let total;
        try {
            total = await dispararCobrancaReal(client, dbFalso, '10', 'atraso', [cliente], [], false);
        } finally { global.setTimeout = setTimeoutOriginal; }
        const saida = log.linhas();
        log.restaurar();

        assert.ok(enviadas.length >= 1, 'o fluxo precisa ter chegado ao envio, senao o teste nao prova nada');
        assert.ok(enviadas[0].texto.includes(LINK_BOLETO), 'a mensagem ao cliente leva o link do boleto (controle)');
        assert.ok(saida.length > 0);
        semSegredos(saida, 'dispararCobrancaReal');
        assert.ok(!saida.includes(LINK_BOLETO), 'link do boleto nao deve ir pro log');
        assert.ok(total === undefined || total >= 0);
    });

    test('chamadas ao SGP: sucesso, HTTP de erro e excecao de rede nao logam corpo, CPF nem token', async () => {
        const sgp = require('../services/sgpService');
        const fetchOriginal = global.fetch;
        const corpos = [];
        try {
            // 1) sucesso com payload cheio de dado sensivel
            global.fetch = async (url, init) => {
                corpos.push(init.body);
                return { ok: true, status: 200, text: async () => JSON.stringify({
                    clientes: [{ nome: 'MARIA', cpfcnpj: CPF_DIGITOS }],
                    titulos: [{ id: 1, pix: PIX_COPIA_E_COLA, link: LINK_BOLETO, status: 'aberto' }],
                }) };
            };
            await sgp.buscarCliente(CPF);
            await sgp.listarTitulos(CPF);
            // 2) HTTP 401 do SGP (token recusado)
            global.fetch = async () => ({ ok: false, status: 401, text: async () => `token ${process.env.SGP_TOKEN} invalido` });
            await sgp.buscarCliente(CPF);
            // 3) excecao de rede cuja mensagem carrega o corpo da requisicao
            global.fetch = async (url, init) => {
                const e = new Error(`falha ao enviar ${init.body}`);
                e.name = 'FetchError';
                throw e;
            };
            await sgp.buscarCliente(CPF);
            await sgp.listarTitulos(CPF);
        } finally { global.fetch = fetchOriginal; }

        const saida = log.linhas();
        log.restaurar();
        assert.ok(corpos.some(c => c.includes(process.env.SGP_TOKEN)), 'controle: o token realmente viaja no corpo da chamada');
        assert.match(saida, /SGP .* respondeu HTTP 401/, 'controle: o erro foi logado');
        semSegredos(saida, 'sgpService');
    });

    test('login (senha errada e certa) nao registra a senha nem o token emitido', async () => {
        const jwt = require('jsonwebtoken');
        const { configurarHttp, tratarErros } = require('../config/httpApp');
        const app = express();
        configurarHttp(app);
        require('../routes/auth')(app, {});
        tratarErros(app);
        let n = 0;
        const ip = () => `192.0.2.${++n}`;

        const errada = await request(app).post('/api/auth/login').set('X-Forwarded-For', ip()).send({ senha: 'TentativaErrada#77' });
        assert.strictEqual(errada.status, 401);
        const certa = await request(app).post('/api/auth/login').set('X-Forwarded-For', ip()).send({ senha: process.env.ADMIN_SENHA });
        assert.strictEqual(certa.status, 200);
        const token = certa.body.token;
        assert.ok(jwt.verify(token, process.env.JWT_SECRET), 'controle: o token emitido e valido');
        // uso do token numa rota protegida tambem nao pode logar o Bearer
        await request(app).get('/api/auth/verificar').set('X-Forwarded-For', ip()).set('Authorization', `Bearer ${token}`);

        const saida = log.linhas();
        log.restaurar();
        assert.match(saida, /Login recusado/, 'controle: a tentativa recusada foi logada');
        assert.ok(!saida.includes('TentativaErrada#77'), 'senha digitada apareceu no log');
        assert.ok(!saida.includes(token), 'token emitido apareceu no log');
        semSegredos(saida, 'login');
    });
});
