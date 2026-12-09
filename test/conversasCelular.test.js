// test/conversasCelular.test.js — mensagem que o dono manda pelo celular entra na
// conversa do painel, sem duplicar o que o proprio sistema enviou; e apagar uma
// mensagem do historico (so do nosso banco).
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const RAIZ = fs.mkdtempSync(path.join(os.tmpdir(), 'jme-conv-cel-'));
process.env.MIDIA_DIR = RAIZ;
process.env.ADMIN_PHONE = '5581900000001';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const express = require('express');
const request = require('supertest');

instalarFirebaseFalso(criarFirestoreTx());

// ── motor: socket falso no lugar do Baileys ─────────────
let sockFalso;
const baileysPath = require.resolve('@whiskeysockets/baileys');
const baileysReal = require('@whiskeysockets/baileys');
require.cache[baileysPath].exports = {
    ...baileysReal,
    default: () => sockFalso,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1] }),
};
const authPath = require.resolve('../services/whatsappEngine/baileysAuthState');
require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true, children: [], paths: [],
    exports: { useFirestoreAuthState: async () => ({ state: {}, saveCreds() {} }), apagarAuthState: async () => {} },
};
const { criarClient } = require('../services/whatsappEngine/baileysEngine');
const atendimento = require('../services/atendimentoService');
const midia = require('../services/midiaAtendimento');

function novoSock() {
    const s = new EventEmitter();
    s.ev = s;
    s.user = { id: '5581999990000:1@s.whatsapp.net' };
    s.enviadas = [];
    s.sendMessage = async (jid, conteudo, opcoes) => {
        const msg = { key: { id: opcoes?.messageId || 'SEMID', remoteJid: jid, fromMe: true }, message: { conversation: conteudo.text } };
        s.enviadas.push(msg);
        return msg;
    };
    return s;
}
const upsert = (sock, messages, type = 'notify') => sock.emit('messages.upsert', { messages, type });
const nossa = (id, jid, texto, extra = {}) => ({ key: { id, remoteJid: jid, fromMe: true }, message: { conversation: texto }, messageTimestamp: 1_800_000_000, ...extra });
const tick = () => new Promise((r) => setImmediate(r));

let silencio;
before(() => { silencio = capturarConsole(); });
after(() => { silencio.restaurar(); fs.rmSync(RAIZ, { recursive: true, force: true }); });

describe('motor: eco fromMe', () => {
    async function iniciar() {
        sockFalso = novoSock();
        const client = criarClient();
        const proprias = [];
        const recebidas = [];
        client.on('mensagem_propria', (m) => proprias.push(m));
        client.on('mensagem', (m) => recebidas.push(m));
        await client.initialize();
        return { client, proprias, recebidas };
    }

    test('fromMe que o sistema NAO enviou vira mensagem_propria', async () => {
        const { proprias, recebidas } = await iniciar();
        upsert(sockFalso, [nossa('CEL1', '5581988887777@s.whatsapp.net', 'ja resolvi aqui')]);
        await tick();
        assert.strictEqual(recebidas.length, 0);
        assert.strictEqual(proprias.length, 1);
        assert.strictEqual(proprias[0].numero, '5581988887777');
        assert.strictEqual(proprias[0].texto, 'ja resolvi aqui');
        assert.strictEqual(proprias[0].id, 'CEL1');
        assert.strictEqual(proprias[0].midia, null);
    });

    test('eco do que o sistema enviou NAO vira mensagem_propria, mesmo chegando antes do sendMessage resolver', async () => {
        const { client, proprias } = await iniciar();
        // O eco chega DENTRO do sendMessage, antes da promise resolver.
        sockFalso.sendMessage = async (jid, conteudo, opcoes) => {
            const msg = nossa(opcoes.messageId, jid, conteudo.text);
            upsert(sockFalso, [msg]);
            await tick();
            return msg;
        };
        const r = await client.sendMessage('5581988887777@c.us', 'cobranca');
        assert.ok(r.key.id);
        assert.strictEqual(proprias.length, 0);
    });

    test('append (historico/offline), grupo e broadcast ficam de fora', async () => {
        const { proprias } = await iniciar();
        upsert(sockFalso, [nossa('H1', '5581988887777@s.whatsapp.net', 'velha')], 'append');
        upsert(sockFalso, [nossa('G1', '120363@g.us', 'grupo'), nossa('B1', 'status@broadcast', 'story')]);
        await tick();
        assert.strictEqual(proprias.length, 0);
    });

    test('fromMe em LID usa o telefone do remoteJidAlt; mensagem de cliente segue como recebida', async () => {
        const { proprias, recebidas } = await iniciar();
        upsert(sockFalso, [nossa('L1', '100000000000001@lid', 'oi', { key: { id: 'L1', remoteJid: '100000000000001@lid', remoteJidAlt: '5581977776666@s.whatsapp.net', fromMe: true } })]);
        upsert(sockFalso, [{ key: { id: 'C1', remoteJid: '5581977776666@s.whatsapp.net', fromMe: false }, message: { conversation: 'valeu' }, pushName: 'Ana' }]);
        await tick();
        assert.strictEqual(proprias[0].numero, '5581977776666');
        assert.strictEqual(proprias[0].nomeContato, null, 'pushName do fromMe e o nosso nome');
        assert.strictEqual(recebidas.length, 1);
        assert.strictEqual(recebidas[0].nomeContato, 'Ana');
    });

    test('reacao, apagar-para-todos, edicao, chave e so-contexto nao viram balao (nossa e do cliente)', async () => {
        const { proprias, recebidas } = await iniciar();
        const jid = '5581988887777@s.whatsapp.net';
        const controles = [
            { reactionMessage: { text: '👍' } },
            { protocolMessage: { type: 0 } },
            { editedMessage: { message: { conversation: 'x' } } },
            { senderKeyDistributionMessage: { groupId: 'g' } },
            { protocolMessage: { type: 3 }, messageContextInfo: { deviceListMetadata: {} } },
            { messageContextInfo: { deviceListMetadata: {} } },
        ];
        controles.forEach((message, i) => {
            upsert(sockFalso, [{ key: { id: `K${i}`, remoteJid: jid, fromMe: true }, message }]);
            upsert(sockFalso, [{ key: { id: `R${i}`, remoteJid: jid, fromMe: false }, message }]);
        });
        // texto de verdade junto de uma chave de grupo continua passando
        upsert(sockFalso, [{ key: { id: 'OK1', remoteJid: jid, fromMe: true }, message: { conversation: 'oi', senderKeyDistributionMessage: {} } }]);
        await tick();
        assert.deepStrictEqual(proprias.map(m => m.id), ['OK1']);
        assert.strictEqual(recebidas.length, 0);
    });

    test('mensagem de midia do celular: so tipo/legenda, sem fila de download', async () => {
        const { proprias } = await iniciar();
        upsert(sockFalso, [{ key: { id: 'M1', remoteJid: '5581988887777@s.whatsapp.net', fromMe: true }, message: { imageMessage: { caption: 'o boleto', mimetype: 'image/jpeg' } } }]);
        await tick();
        assert.strictEqual(proprias[0].tipo, 'imagem');
        assert.strictEqual(proprias[0].texto, 'o boleto');
        assert.strictEqual(proprias[0].midia, null);
    });
});

describe('atendimento: registrarEnviadaDoCelular', () => {
    const NUM = '5581988887777';
    const msg = (extra = {}) => ({ id: 'CEL1', numero: NUM, jid: `${NUM}@s.whatsapp.net`, texto: 'fechado, obrigado', tipo: 'texto', recebidoEm: 1_800_000_000_000, ...extra });
    const ctxDe = (db) => { const avisos = []; return { ctx: { db, sseService: { notificar: (r) => avisos.push(r) } }, avisos }; };
    const semVinculo = () => criarFirestoreTx({ [`conversas/${NUM}`]: { numero: NUM, cliente_id: 'c1', nao_lidas: 3 } });

    test('grava como saida do celular, zera nao_lidas e avisa o SSE', async () => {
        const db = semVinculo();
        const { ctx, avisos } = ctxDe(db);
        const r = await atendimento.registrarEnviadaDoCelular(ctx, msg());
        assert.strictEqual(r.duplicada, false);
        const m = db.ler(`conversas/${NUM}/mensagens/CEL1`);
        assert.strictEqual(m.direcao, 'saida');
        assert.strictEqual(m.autor, 'celular');
        assert.strictEqual(m.texto, 'fechado, obrigado');
        assert.ok(m.retencao_em);
        const c = db.ler(`conversas/${NUM}`);
        assert.strictEqual(c.ultima_direcao, 'saida');
        assert.strictEqual(c.ultima_mensagem, 'fechado, obrigado');
        assert.strictEqual(c.nao_lidas, 0);
        assert.ok(avisos.includes('conversas'));
    });

    test('reentrega do mesmo id nao duplica', async () => {
        const db = semVinculo();
        const { ctx } = ctxDe(db);
        await atendimento.registrarEnviadaDoCelular(ctx, msg());
        const r2 = await atendimento.registrarEnviadaDoCelular(ctx, msg());
        assert.strictEqual(r2.duplicada, true);
        assert.strictEqual(db.caminhos(`conversas/${NUM}/mensagens/`).length, 1);
    });

    test('o que o painel enviou (doc com o wa_id) nao duplica se o eco passar como celular', async () => {
        const db = semVinculo();
        const { ctx } = ctxDe(db);
        await atendimento.registrarEnviada(ctx, NUM, 'resposta do painel', 'painel', 'PAINEL1');
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/PAINEL1`).autor, 'painel');
        const r = await atendimento.registrarEnviadaDoCelular(ctx, msg({ id: 'PAINEL1' }));
        assert.strictEqual(r.duplicada, true);
        assert.strictEqual(db.caminhos(`conversas/${NUM}/mensagens/`).length, 1);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/PAINEL1`).autor, 'painel');
    });

    test('numero interno (ADMIN_PHONE) nao vira conversa', async () => {
        const db = criarFirestoreTx();
        const { ctx } = ctxDe(db);
        const r = await atendimento.registrarEnviadaDoCelular(ctx, msg({ numero: '5581900000001' }));
        assert.strictEqual(r, null);
        assert.strictEqual(db.caminhos('conversas/').length, 0);
    });
});

describe('apagar: nao lidas, tombstone, concorrencia e midia', () => {
    const NUM = '5581988887777';
    const ctxDe = (db) => ({ db, sseService: { notificar() {} } });
    const dados = (extra = {}) => ({
        [`conversas/${NUM}`]: { numero: NUM, cliente_id: 'c1', nao_lidas: 1, ...extra },
        [`conversas/${NUM}/mensagens/velha`]: { direcao: 'entrada', texto: 'velha', tipo: 'texto', criado_em: '2026-12-08T10:00:00.000Z' },
        [`conversas/${NUM}/mensagens/nova`]: { direcao: 'entrada', texto: 'nova', tipo: 'texto', criado_em: '2026-12-08T12:00:00.000Z' },
    });

    test('mensagem ja lida: nao_lidas nao cai; ainda nao lida: cai; nunca abaixo de zero', async () => {
        const lida = criarFirestoreTx(dados({ lida_em: '2026-12-08T11:00:00.000Z' }));
        await atendimento.apagarMensagem(ctxDe(lida), NUM, 'velha');
        assert.strictEqual(lida.ler(`conversas/${NUM}`).nao_lidas, 1, 'velha ja estava lida');
        await atendimento.apagarMensagem(ctxDe(lida), NUM, 'nova');
        assert.strictEqual(lida.ler(`conversas/${NUM}`).nao_lidas, 0, 'nova era nao lida');

        const zerada = criarFirestoreTx(dados({ nao_lidas: 0 }));
        await atendimento.apagarMensagem(ctxDe(zerada), NUM, 'nova');
        assert.strictEqual(zerada.ler(`conversas/${NUM}`).nao_lidas, 0);
    });

    test('marcarLida e resposta gravam lida_em', async () => {
        const db = criarFirestoreTx(dados());
        await atendimento.marcarLida(db, NUM);
        assert.ok(db.ler(`conversas/${NUM}`).lida_em);
        assert.strictEqual(db.ler(`conversas/${NUM}`).nao_lidas, 0);
    });

    test('apagada vira tombstone: reentrega nao ressuscita, lista nao mostra, 2a exclusao = 404', async () => {
        const db = criarFirestoreTx(dados());
        const ctx = ctxDe(db);
        await atendimento.apagarMensagem(ctx, NUM, 'nova');
        const stub = db.ler(`conversas/${NUM}/mensagens/nova`);
        assert.ok(stub.apagada_em && stub.retencao_em);
        assert.strictEqual(stub.texto, undefined, 'o conteudo some');
        assert.strictEqual(stub.criado_em, undefined);

        const r = await atendimento.registrarRecebida(ctx, { id: 'nova', numero: NUM, texto: 'nova', tipo: 'texto', jid: `${NUM}@s.whatsapp.net` });
        assert.strictEqual(r.duplicada, true);
        const c = await atendimento.registrarEnviadaDoCelular(ctx, { id: 'nova', numero: NUM, texto: 'nova' });
        assert.strictEqual(c.duplicada, true);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/nova`).texto, undefined);

        assert.deepStrictEqual((await atendimento.listarMensagens(db, NUM)).map(m => m.id), ['velha']);
        assert.strictEqual(await atendimento.apagarMensagem(ctx, NUM, 'nova'), null);
        assert.strictEqual(db.ler(`conversas/${NUM}`).ultima_mensagem, 'velha');
    });

    test('resumo e exclusao na mesma transacao', async () => {
        const db = criarFirestoreTx(dados());
        const antes = db.transacoes;
        await atendimento.apagarMensagem(ctxDe(db), NUM, 'nova');
        assert.strictEqual(db.transacoes, antes + 1);
    });

    test('anexarMidia em mensagem apagada ou inexistente nao cria fantasma e apaga o arquivo baixado', async () => {
        const db = criarFirestoreTx(dados());
        const ctx = ctxDe(db);
        const rel = `2026-12/${'cd'.repeat(16)}.jpg`;
        fs.mkdirSync(path.join(RAIZ, '2026-12'), { recursive: true });
        const registro = { midia_id: 'cd'.repeat(16), midia_caminho: rel, midia_mime: 'image/jpeg', midia_bytes: 1 };

        await atendimento.apagarMensagem(ctx, NUM, 'nova');
        fs.writeFileSync(path.join(RAIZ, rel), 'x');
        assert.strictEqual(await atendimento.anexarMidia(ctx, NUM, 'nova', registro), false);
        assert.strictEqual(fs.existsSync(path.join(RAIZ, rel)), false);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/nova`).midia_id, undefined);

        fs.writeFileSync(path.join(RAIZ, rel), 'x');
        assert.strictEqual(await atendimento.anexarMidia(ctx, NUM, 'naoexiste', registro), false);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/naoexiste`), undefined);

        fs.writeFileSync(path.join(RAIZ, rel), 'x');
        assert.strictEqual(await atendimento.anexarMidia(ctx, NUM, 'velha', registro), true);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/velha`).midia_id, 'cd'.repeat(16));
        assert.strictEqual(fs.existsSync(path.join(RAIZ, rel)), true);
    });
});

describe('rota: apagar mensagem', () => {
    const NUM = '5581988887777';
    function montar(dados) {
        const db = criarFirestoreTx(dados);
        const app = express();
        app.use(express.json());
        const avisos = [];
        require('../routes/conversas')(app, { db, sseService: { notificar: (r) => avisos.push(r) } });
        return { app, db, avisos };
    }
    const base = () => ({
        [`conversas/${NUM}`]: { numero: NUM, nao_lidas: 2, ultima_mensagem: 'c', ultima_direcao: 'entrada' },
        [`conversas/${NUM}/mensagens/a`]: { direcao: 'entrada', texto: 'a', tipo: 'texto', criado_em: '2026-12-08T10:00:00Z' },
        [`conversas/${NUM}/mensagens/b`]: { direcao: 'entrada', texto: 'b', tipo: 'texto', criado_em: '2026-12-08T10:01:00Z' },
    });

    test('apaga so a mensagem pedida, atualiza o resumo e avisa as abas', async () => {
        const { app, db, avisos } = montar(base());
        const r = await request(app).delete(`/api/conversas/${NUM}/mensagens/b`);
        assert.strictEqual(r.status, 200);
        assert.ok(db.ler(`conversas/${NUM}/mensagens/b`).apagada_em);
        assert.ok(db.ler(`conversas/${NUM}/mensagens/a`).texto);
        const c = db.ler(`conversas/${NUM}`);
        assert.strictEqual(c.ultima_mensagem, 'a');
        assert.strictEqual(c.nao_lidas, 1);
        assert.ok(avisos.includes('conversas'));
    });

    test('mensagem inexistente = 404; id invalido = 400', async () => {
        const { app } = montar(base());
        assert.strictEqual((await request(app).delete(`/api/conversas/${NUM}/mensagens/zzz`)).status, 404);
        assert.strictEqual((await request(app).delete(`/api/conversas/${NUM}/mensagens/a..b%2F`)).status >= 400, true);
    });

    test('apagar a unica mensagem deixa o resumo vazio sem apagar a conversa', async () => {
        const dados = base();
        delete dados[`conversas/${NUM}/mensagens/a`];
        const { app, db } = montar(dados);
        await request(app).delete(`/api/conversas/${NUM}/mensagens/b`);
        const c = db.ler(`conversas/${NUM}`);
        assert.strictEqual(c.ultima_mensagem, '');
        assert.strictEqual(c.ultima_direcao, null);
    });

    test('apaga tambem o arquivo de midia da mensagem', async () => {
        const rel = `2026-12/${'ab'.repeat(16)}.jpg`;
        fs.mkdirSync(path.join(RAIZ, '2026-12'), { recursive: true });
        fs.writeFileSync(path.join(RAIZ, rel), 'x');
        const dados = base();
        dados[`conversas/${NUM}/mensagens/b`] = { ...dados[`conversas/${NUM}/mensagens/b`], midia_id: 'ab'.repeat(16), midia_caminho: rel, midia_mime: 'image/jpeg' };
        const { app, db } = montar(dados);
        const r = await request(app).delete(`/api/conversas/${NUM}/mensagens/b`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.arquivoApagado, true);
        assert.strictEqual(fs.existsSync(midia.caminhoAbsoluto(rel)), false);
        assert.strictEqual(db.ler(`conversas/${NUM}/mensagens/b`).midia_caminho, undefined);
    });
});

describe('permissao e auditoria da rota de apagar', () => {
    const { catalogo, PAPEIS } = require('../config/papeis');
    const { casarRota } = require('../config/permissoesRotas');

    test('permissao existe, nao e pedivel e nenhum papel parcial a recebe', () => {
        const p = catalogo().permissoes.find((x) => x.id === 'conversa.apagar_mensagem');
        assert.ok(p);
        assert.strictEqual(p.pedivel, false);
        for (const [nome, papel] of Object.entries(PAPEIS)) {
            if (papel.permissoes !== '*') assert.ok(!papel.permissoes.includes('conversa.apagar_mensagem'), nome);
        }
    });

    test('a rota casa com a permissao (e nao com atendimento.operar)', () => {
        assert.strictEqual(casarRota('DELETE', '/api/conversas/5581/mensagens/abc').regra.perm, 'conversa.apagar_mensagem');
    });
});
