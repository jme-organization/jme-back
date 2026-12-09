// test/efiCliente.test.js — issue #39
// Cliente da API de Cobrancas da Efi, SEMPRE com fetch falso (nunca toca a Efi real).
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const efi = require('../services/efi');

const SEGREDO = 'segredo-super-secreto-123';
const ENV = {
    EFI_ENABLED: 'true',
    EFI_AMBIENTE: 'homologacao',
    EFI_CLIENT_ID: 'Client_Id_abc',
    EFI_CLIENT_SECRET: SEGREDO,
};

function resp(status, corpo) {
    return { ok: status >= 200 && status < 300, status, json: async () => corpo };
}

// fetch falso: roteia por "METODO url-sufixo"
function criarFetch(rotas, chamadas = []) {
    const f = async (url, init = {}) => {
        chamadas.push({ url, ...init });
        const caminho = url.replace(/^https:\/\/[^/]+/, '');
        const chave = `${init.method || 'GET'} ${caminho}`;
        const h = rotas[chave] || rotas[`${init.method || 'GET'} *`];
        if (!h) throw new Error(`rota nao prevista: ${chave}`);
        return typeof h === 'function' ? h(url, init) : h;
    };
    f.chamadas = chamadas;
    return f;
}

const tokenOk = () => resp(200, { access_token: 'tok-1', expires_in: 600, token_type: 'Bearer' });

const carneValido = () => ({
    itens: [{ nome: 'Internet 100MB', valorCentavos: 9990 }],
    cliente: { nome: 'Fulano de Tal', cpf: '123.456.789-09', telefone: '(11) 98888-7777', email: 'f@x.com' },
    primeiroVencimento: '2026-12-10',
    parcelas: 3,
    customId: 'res-abc',
    mensagem: 'Obrigado',
    multa: 200,
    juros: 33,
    pix: true,
});

const respCarne = () => resp(200, {
    code: 200,
    data: {
        carnet_id: 77,
        status: 'up_to_date',
        link: 'https://l',
        cover: 'https://capa',
        pdf: { carnet: 'https://pdf', cover: 'https://pdfcapa' },
        charges: [
            { charge_id: 1, parcel: 1, status: 'waiting', value: 9990, expire_at: '2026-12-10', url: 'https://u1', barcode: '111', pix: { qrcode: 'cola', qrcode_image: 'img' } },
            { charge_id: 2, parcel: 2, status: 'waiting', value: 9990, expire_at: '2027-01-10', url: 'https://u2', barcode: '222' },
        ],
    },
});

describe('efi/cliente', () => {
    beforeEach(() => efi._resetarToken());

    test('desligada: nao chama a rede', async () => {
        const f = criarFetch({});
        await assert.rejects(efi.criarCarne(carneValido(), { fetch: f, env: { ...ENV, EFI_ENABLED: 'false' } }),
            (e) => e.codigo === 'efi_desligada');
        assert.equal(f.chamadas.length, 0);
    });

    test('sem credencial: nao chama a rede', async () => {
        const f = criarFetch({});
        await assert.rejects(efi.consultarCarne(1, { fetch: f, env: { ...ENV, EFI_CLIENT_SECRET: '' } }),
            (e) => e.codigo === 'efi_sem_configuracao');
        assert.equal(f.chamadas.length, 0);
    });

    test('ambiente: padrao homologacao; producao so quando pedido', () => {
        assert.match(efi.baseUrl({}), /cobrancas-h\./);
        assert.match(efi.baseUrl({ EFI_AMBIENTE: 'producao' }), /^https:\/\/cobrancas\.api/);
    });

    test('token: Basic, cacheado e dividido entre chamadas simultaneas', async () => {
        const f = criarFetch({
            'POST /v1/authorize': async () => { await new Promise((r) => setTimeout(r, 10)); return tokenOk(); },
            'GET /v1/carnet/1': resp(200, { data: { carnet_id: 1, charges: [] } }),
        });
        const deps = { fetch: f, env: ENV, agora: () => 1000 };
        await Promise.all([efi.consultarCarne(1, deps), efi.consultarCarne(1, deps), efi.consultarCarne(1, deps)]);
        await efi.consultarCarne(1, deps);
        const auth = f.chamadas.filter((c) => c.url.endsWith('/v1/authorize'));
        assert.equal(auth.length, 1);
        assert.equal(auth[0].headers.Authorization, `Basic ${Buffer.from(`Client_Id_abc:${SEGREDO}`).toString('base64')}`);
        assert.deepEqual(JSON.parse(auth[0].body), { grant_type: 'client_credentials' });
    });

    test('token renovado depois de vencer (600 s menos folga)', async () => {
        let t = 0;
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET /v1/carnet/1': resp(200, { data: { carnet_id: 1, charges: [] } }),
        });
        const deps = { fetch: f, env: ENV, agora: () => t };
        await efi.consultarCarne(1, deps);
        t = 530 * 1000; // ainda dentro de 540 s
        await efi.consultarCarne(1, deps);
        assert.equal(f.chamadas.filter((c) => c.url.endsWith('/authorize')).length, 1);
        t = 545 * 1000; // passou da folga
        await efi.consultarCarne(1, deps);
        assert.equal(f.chamadas.filter((c) => c.url.endsWith('/authorize')).length, 2);
    });

    test('criarCarne: mapeia campos da Efi e normaliza a resposta', async () => {
        const f = criarFetch({ 'POST /v1/authorize': tokenOk, 'POST /v1/carnet': respCarne });
        const r = await efi.criarCarne(carneValido(), { fetch: f, env: ENV });
        const envio = f.chamadas.find((c) => c.url.endsWith('/v1/carnet'));
        assert.equal(envio.headers.Authorization, 'Bearer tok-1');
        assert.deepEqual(JSON.parse(envio.body), {
            items: [{ name: 'Internet 100MB', value: 9990, amount: 1 }],
            customer: { name: 'Fulano de Tal', cpf: '12345678909', phone_number: '11988887777', email: 'f@x.com' },
            expire_at: '2026-12-10',
            repeats: 3,
            split_items: false,
            metadata: { custom_id: 'res-abc' },
            configurations: { fine: 200, interest: 33 },
            message: 'Obrigado',
        });
        assert.equal(r.carnetId, 77);
        assert.equal(r.link, 'https://l');
        assert.equal(r.pdf, 'https://pdf');
        assert.equal(r.capa, 'https://capa');
        assert.equal(r.parcelas.length, 2);
        assert.deepEqual(r.parcelas[0], {
            parcela: 1, chargeId: 1, status: 'waiting', valorCentavos: 9990, vencimento: '2026-12-10',
            url: 'https://u1', codigoBarras: '111', pix: { copiaECola: 'cola', qrcodeImagem: 'img' },
        });
        assert.equal(r.parcelas[1].pix, undefined);
    });

    test('criarCarne: email opcional e telefone com 55 aceito', async () => {
        const f = criarFetch({ 'POST /v1/authorize': tokenOk, 'POST /v1/carnet': respCarne });
        const p = carneValido();
        delete p.cliente.email;
        p.cliente.telefone = '+55 11 98888-7777';
        await efi.criarCarne(p, { fetch: f, env: ENV });
        const corpo = JSON.parse(f.chamadas.find((c) => c.url.endsWith('/v1/carnet')).body);
        assert.equal(corpo.customer.email, undefined);
        assert.equal(corpo.customer.phone_number, '11988887777');
    });

    test('criarCarne: validacao local, sem rede', async () => {
        const f = criarFetch({});
        const deps = { fetch: f, env: ENV };
        const casos = [
            (p) => { p.parcelas = 1; },
            (p) => { p.parcelas = 13; },
            (p) => { p.parcelas = 2.5; },
            (p) => { p.itens[0].valorCentavos = 99.9; },
            (p) => { p.itens[0].valorCentavos = 0; },
            (p) => { p.primeiroVencimento = '10/12/2026'; },
            (p) => { p.primeiroVencimento = '2026-02-31'; },
            (p) => { p.cliente.cpf = '123'; },
            (p) => { p.cliente.telefone = '123'; },
            (p) => { p.cliente.nome = ' '; },
            (p) => { p.customId = ''; },
            (p) => { p.mensagem = 'x'.repeat(81); },
        ];
        for (const mut of casos) {
            const p = carneValido();
            mut(p);
            await assert.rejects(efi.criarCarne(p, deps), (e) => e.codigo === 'validacao');
        }
        assert.equal(f.chamadas.length, 0);
    });

    test('timeout em criacao: incerto e fetch de criacao chamado uma unica vez', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'POST /v1/carnet': () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; },
        });
        await assert.rejects(efi.criarCarne(carneValido(), { fetch: f, env: ENV }), (e) => e.codigo === 'incerto');
        assert.equal(f.chamadas.filter((c) => c.url.endsWith('/v1/carnet')).length, 1);
    });

    test('5xx em criacao: incerto, sem retry', async () => {
        const f = criarFetch({ 'POST /v1/authorize': tokenOk, 'POST /v1/carnet': resp(502, {}) });
        await assert.rejects(efi.criarCarne(carneValido(), { fetch: f, env: ENV }), (e) => e.codigo === 'incerto');
        assert.equal(f.chamadas.filter((c) => c.url.endsWith('/v1/carnet')).length, 1);
    });

    test('4xx: recusado com detalhe da Efi', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'POST /v1/carnet': resp(400, { code: 3500034, error: 'validation_error', error_description: { property: 'customer.cpf', message: 'cpf invalido' } }),
        });
        await assert.rejects(efi.criarCarne(carneValido(), { fetch: f, env: ENV }),
            (e) => e.codigo === 'recusado' && /customer\.cpf: cpf invalido/.test(e.message));
    });

    test('GET repete uma vez em erro de rede; segunda falha vira rede', async () => {
        let n = 0;
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET /v1/carnet/5': () => { n += 1; if (n === 1) throw new Error('reset'); return resp(200, { data: { carnet_id: 5, charges: [] } }); },
        });
        const r = await efi.consultarCarne(5, { fetch: f, env: ENV });
        assert.equal(r.carnetId, 5);
        assert.equal(n, 2);
        const f2 = criarFetch({ 'POST /v1/authorize': tokenOk, 'GET /v1/carnet/5': () => { throw new Error('reset'); } });
        await assert.rejects(efi.consultarCarne(5, { fetch: f2, env: ENV }), (e) => e.codigo === 'rede');
        assert.equal(f2.chamadas.filter((c) => c.url.endsWith('/carnet/5')).length, 2);
    });

    test('401 renova o token e repete uma vez', async () => {
        let n = 0;
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET /v1/carnet/5': () => { n += 1; return n === 1 ? resp(401, {}) : resp(200, { data: { carnet_id: 5, charges: [] } }); },
        });
        const r = await efi.consultarCarne(5, { fetch: f, env: ENV });
        assert.equal(r.carnetId, 5);
        assert.equal(f.chamadas.filter((c) => c.url.endsWith('/authorize')).length, 2);
    });

    test('cancelar parcela e carne: metodo e rota', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'PUT /v1/carnet/9/parcel/2/cancel': resp(200, { code: 200 }),
            'PUT /v1/carnet/9/cancel': resp(200, { code: 200 }),
        });
        const deps = { fetch: f, env: ENV };
        assert.deepEqual(await efi.cancelarParcela(9, 2, deps), { ok: true });
        assert.deepEqual(await efi.cancelarCarne(9, deps), { ok: true });
    });

    test('liquidar: parcela de carne e boleto avulso; ja pago vira ja_pago', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'PUT /v1/carnet/9/parcel/1/settle': resp(200, { code: 200 }),
            'PUT /v1/charge/55/settle': resp(400, { error: 'validation_error', error_description: 'Cobranca ja esta paga' }),
            'PUT /v1/charge/56/settle': resp(400, { error: 'validation_error', error_description: 'status invalido' }),
        });
        const deps = { fetch: f, env: ENV };
        assert.deepEqual(await efi.liquidarParcela(9, 1, deps), { ok: true });
        await assert.rejects(efi.liquidarCobranca(55, deps), (e) => e.codigo === 'ja_pago');
        await assert.rejects(efi.liquidarCobranca(56, deps), (e) => e.codigo === 'recusado');
    });

    test('liquidar: resposta real da homologacao (HTTP 500 code 3500038) vira ja_pago; carne finalizado nao', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'PUT /v1/carnet/9/parcel/1/settle': resp(500, { code: 3500038, error: 'charge_is_not_waiting_nor_unpaid', error_description: 'Apenas transações com status [waiting] ou [unpaid] podem ser atualizadas.' }),
            'PUT /v1/carnet/10/parcel/1/settle': resp(500, { code: 3500083, error: 'carnet_is_finished', error_description: 'Carnês com status [finished] não podem ser atualizados.' }),
        });
        const deps = { fetch: f, env: ENV };
        await assert.rejects(efi.liquidarParcela(9, 1, deps), (e) => e.codigo === 'ja_pago');
        await assert.rejects(efi.liquidarParcela(10, 1, deps), (e) => e.codigo === 'efi_indisponivel');
    });

    test('buscarPorCustomId: vencimento vem de payment.<metodo> no formato real', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET *': resp(200, { code: 200, data: [{ id: 45143954, carnet_id: 101379, total: 9990, status: 'settled', custom_id: 'k1', payment: { payment_method: 'carnet', carnet: { parcel: 1, expire_at: '2027-01-10 12:00:00' } } }] }),
        });
        const r = await efi.buscarPorCustomId('k1', { inicio: '2026-12-01', fim: '2026-12-31' }, { fetch: f, env: ENV });
        assert.equal(r[0].vencimento, '2027-01-10 12:00:00');
        assert.equal(r[0].chargeId, 45143954);
    });

    test('criarCobranca: boleto avulso mapeado e normalizado', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'POST /v1/charge/one-step': resp(200, { code: 200, data: { barcode: '999', link: 'https://b', pdf: { charge: 'https://p' }, expire_at: '2026-12-20', charge_id: 31, status: 'waiting', total: 15000 } }),
        });
        const r = await efi.criarCobranca({
            item: { nome: 'Taxa de instalacao', valorCentavos: 15000 },
            cliente: carneValido().cliente,
            vencimento: '2026-12-20',
            customId: 'inst-1',
        }, { fetch: f, env: ENV });
        const corpo = JSON.parse(f.chamadas.find((c) => c.url.endsWith('one-step')).body);
        assert.equal(corpo.payment.banking_billet.expire_at, '2026-12-20');
        assert.equal(corpo.payment.banking_billet.customer.cpf, '12345678909');
        assert.equal(corpo.metadata.custom_id, 'inst-1');
        assert.deepEqual(r, { chargeId: 31, status: 'waiting', link: 'https://b', pdf: 'https://p', codigoBarras: '999', valorCentavos: 15000, vencimento: '2026-12-20' });
    });

    test('criarCobranca: timeout vira incerto', async () => {
        const f = criarFetch({ 'POST /v1/authorize': tokenOk, 'POST /v1/charge/one-step': () => { throw new Error('x'); } });
        await assert.rejects(efi.criarCobranca({
            item: { nome: 'Taxa', valorCentavos: 100 }, cliente: carneValido().cliente, vencimento: '2026-12-20', customId: 'a',
        }, { fetch: f, env: ENV }), (e) => e.codigo === 'incerto');
    });

    test('buscarPorCustomId: monta a consulta e filtra', async () => {
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET *': resp(200, { code: 200, data: [{ id: 1, carnet_id: 4, status: 'waiting', total: 100, expire_at: '2026-12-10', custom_id: 'res-1' }, { id: 2, custom_id: 'outro' }] }),
        });
        const r = await efi.buscarPorCustomId('res-1', { inicio: '2026-12-01', fim: '2026-12-31' }, { fetch: f, env: ENV });
        const url = f.chamadas.find((c) => c.url.includes('/v1/charges')).url;
        assert.match(url, /custom_id=res-1/);
        assert.match(url, /charge_type=carnet/);
        assert.equal(r.length, 1);
        assert.equal(r[0].chargeId, 1);
    });

    test('segredo e token nunca aparecem em mensagem de erro', async () => {
        const casos = [
            { 'POST /v1/authorize': resp(401, { error: 'invalid_client', error_description: SEGREDO }) },
            { 'POST /v1/authorize': () => { throw new Error(`falha com ${SEGREDO}`); } },
            { 'POST /v1/authorize': tokenOk, 'POST /v1/carnet': resp(400, { error_description: 'erro simples' }) },
            { 'POST /v1/authorize': tokenOk, 'POST /v1/carnet': () => { throw new Error(`boom tok-1 ${SEGREDO}`); } },
        ];
        for (const rotas of casos) {
            efi._resetarToken();
            try {
                await efi.criarCarne(carneValido(), { fetch: criarFetch(rotas), env: ENV });
                assert.fail('deveria falhar');
            } catch (e) {
                assert.ok(e instanceof efi.ErroEfi);
                assert.ok(!e.message.includes(SEGREDO), e.message);
                assert.ok(!e.message.includes('tok-1'), e.message);
            }
        }
    });
});

describe('#55 buscarPorCustomId: so custom_id exato', () => {
    test('cobranca sem custom_id (ou com outro) fica de fora', async () => {
        efi._resetarToken();
        const f = criarFetch({
            'POST /v1/authorize': tokenOk,
            'GET *': resp(200, { code: 200, data: [
                { id: 1, carnet_id: 4, status: 'waiting', custom_id: 'res-1' },
                { id: 2, carnet_id: 5, status: 'waiting' },
                { id: 3, carnet_id: 6, status: 'waiting', custom_id: null },
                { id: 4, carnet_id: 7, status: 'waiting', custom_id: 'res-10' },
            ] }),
        });
        const r = await efi.buscarPorCustomId('res-1', { inicio: '2026-12-01', fim: '2026-12-31' }, { fetch: f, env: ENV });
        assert.deepStrictEqual(r.map((x) => x.chargeId), [1]);
    });
});
