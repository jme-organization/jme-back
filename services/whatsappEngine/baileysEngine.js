// Fachada que imita o subconjunto do Client do whatsapp-web.js que este projeto
// realmente usa (sendMessage, getNumberId, getChatById, logout, initialize,
// destroy + eventos qr/ready/disconnected) — assim index.js, watchdog e
// whatsappService.js não precisam saber qual motor está por baixo.
const EventEmitter = require('events');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { DisconnectReason, downloadMediaMessage, fetchLatestWaWebVersion, generateMessageIDV2 } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { mimePermitido } = require('../midiaAtendimento');
const { db: firebaseDb } = require('../../config/firebase');
const { useFirestoreAuthState, apagarAuthState } = require('./baileysAuthState');

const SESSION_ID = 'jme-bot';

// connectionLost e timedOut compartilham o mesmo codigo (408) no Baileys —
// so uma entrada por codigo faz sentido aqui, senao a ultima sobrescreve a
// primeira em silencio.
const MOTIVO_DESCONEXAO = {
    [DisconnectReason.badSession]: 'sessao invalida',
    [DisconnectReason.connectionClosed]: 'conexao fechada',
    [DisconnectReason.connectionReplaced]: 'sessao substituida em outro lugar',
    [DisconnectReason.loggedOut]: 'logout',
    [DisconnectReason.restartRequired]: 'restart necessario',
    [DisconnectReason.timedOut]: 'timeout ou conexao perdida',
    // Codigos que so existem a partir do Baileys 7.x — sem eles o log
    // imprimia "codigo 403" cru e a causa ficava por adivinhar.
    [DisconnectReason.forbidden]: 'proibido (conta bloqueada ou banida)',
    [DisconnectReason.multideviceMismatch]: 'multidevice incompativel — precisa parear de novo',
    [DisconnectReason.unavailableService]: 'servico do WhatsApp indisponivel',
};

// Versao do protocolo do WhatsApp Web anunciada no handshake. A que vem fixa na
// lib envelhece, e o WhatsApp passa a recusar com 405 ANTES de emitir QR — o bot
// ficou ~5 dias fora em dez/2026 e nem reiniciar nem regenerar QR resolvia.
// Busca a atual no boot e guarda por 6h (o loop de reconexao roda a cada 30s e
// nao precisa bater no servidor a cada volta). Se a busca falhar, usa a ultima
// conhecida ou, sem nenhuma, o default da lib.
const VERSAO_TTL_MS = 6 * 60 * 60 * 1000;
let versaoCache = null; // { version, em }

async function versaoWaWeb() {
    if (versaoCache && Date.now() - versaoCache.em < VERSAO_TTL_MS) return versaoCache.version;
    try {
        const r = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
        if (Array.isArray(r?.version) && r.version.length === 3) {
            versaoCache = { version: r.version, em: Date.now() };
            console.log(`📱 Versao WA Web: ${r.version.join('.')}`);
            return r.version;
        }
    } catch (e) {
        console.warn(`⚠️ fetchLatestWaWebVersion falhou (${e.message}) — usando ${versaoCache ? 'a ultima conhecida' : 'o default da lib'}`);
    }
    return versaoCache?.version;
}

// Esquece a versao guardada: a proxima conexao rebusca no servidor. Chamado quando
// o WhatsApp recusa o handshake (405) varias vezes seguidas e no reset de sessao.
function invalidarVersaoCache() {
    versaoCache = null;
}

// Ids das mensagens que ESTE sistema mandou (painel, cobranca, avisos). O eco
// delas volta pelo `messages.upsert` como fromMe, e nao e "mensagem do celular".
// O id e sorteado ANTES do envio: o eco pode chegar antes da promise do
// sendMessage resolver, e registrar so depois perderia essa corrida.
const ENVIADOS_TTL_MS = 10 * 60 * 1000;

// Mensagens de protocolo/controle chegam como mensagem "normal" no upsert mas
// nao sao fala de ninguem: reacao, apagar-para-todos, edicao, aviso de mensagem
// temporaria, chaves de grupo. Gravar viraria balao fantasma "mensagem". Vale
// para os dois lados (nossa pelo celular e do cliente).
const SO_CONTROLE = ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'editedMessage', 'messageContextInfo'];
function ehMensagemDeControle(conteudo) {
    // So e controle se NAO sobrou nenhum conteudo de verdade (texto vem junto de
    // senderKeyDistributionMessage em conversa real, e isso tem que passar).
    return !Object.keys(conteudo || {}).some(k => conteudo[k] != null && !SO_CONTROLE.includes(k));
}

class BaileysClientFacade extends EventEmitter {
    constructor() {
        super();
        this.enviadosPorMim = new Map(); // id -> expira_em
        this.sock = null;
        this.estadoConexao = 'close'; // espelha update.connection: 'open' | 'connecting' | 'close'
    }

    async initialize() {
        const { state, saveCreds } = await useFirestoreAuthState(firebaseDb, SESSION_ID);
        const version = await versaoWaWeb();
        const sock = makeWASocket({
            auth: state,
            ...(version ? { version } : {}),
            logger: pino({ level: 'silent' }),
            browser: ['JME.NET', 'Chrome', '1.0.0'],
        });
        this.sock = sock;

        sock.ev.on('creds.update', saveCreds);

        // Não reconecta sozinha aqui — só emite 'disconnected'. Quem reconecta é
        // o loop de 30s que já existe em index.js, mesma razão do lado wwebjs:
        // evita duas chains de reconexão concorrentes disputando o mesmo socket.
        // Mensagem RECEBIDA. O projeto nunca escutou isto: o bot so falava, e a
        // resposta do cliente morria no celular do dono. Aqui ela vira evento
        // 'mensagem' e quem grava e o atendimentoService — NAO ha resposta
        // automatica em lugar nenhum, e essa e a regra que separa uma caixa de
        // entrada do chatbot que foi removido de proposito em 2026.
        //
        // `type` so e 'notify' pra mensagem que chega AGORA. O 'append' que o
        // Baileys emite ao sincronizar historico traria meses de conversa velha
        // pro Firestore no primeiro boot — de graca, e sem ninguem ter pedido.
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' || !Array.isArray(messages)) return;
            for (const m of messages) {
                try {
                    const jid = m.key?.remoteJid || '';
                    // Grupo nao e atendimento, e status@broadcast e propaganda do
                    // proprio WhatsApp.
                    if (!jid) continue;
                    if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid === 'status@broadcast') continue;
                    // fromMe: o que o proprio sistema mandou e eco (ja gravado por
                    // quem enviou, ou automatico e fora da caixa). O que sobra foi
                    // o dono digitando no celular — vira evento 'mensagem_propria'.
                    const minha = Boolean(m.key?.fromMe);
                    if (minha && this._foiEnviadaPorMim(m.key?.id)) continue;

                    const conteudo = m.message || {};
                    if (ehMensagemDeControle(conteudo)) continue;
                    const texto = conteudo.conversation
                        || conteudo.extendedTextMessage?.text
                        || conteudo.imageMessage?.caption
                        || conteudo.videoMessage?.caption
                        || conteudo.documentMessage?.caption
                        || '';

                    let tipo = 'texto';
                    if (conteudo.imageMessage) tipo = 'imagem';
                    else if (conteudo.audioMessage) tipo = conteudo.audioMessage.ptt ? 'audio' : 'audio_arquivo';
                    else if (conteudo.videoMessage) tipo = 'video';
                    else if (conteudo.documentMessage || conteudo.documentWithCaptionMessage) tipo = 'documento';
                    else if (conteudo.stickerMessage) tipo = 'figurinha';
                    else if (conteudo.locationMessage) tipo = 'localizacao';
                    else if (conteudo.contactMessage || conteudo.contactsArrayMessage) tipo = 'contato';
                    else if (!texto) tipo = 'outro';

                    // LID: no WhatsApp novo o remetente chega como
                    // '100000000000001@lid' em vez do telefone. Foi o que
                    // aconteceu no primeiro teste real (06/09/2026): a conversa
                    // entrou com o LID no lugar do numero e nao casou com
                    // cliente nenhum — apareceu "fora da base" pro proprio dono.
                    //
                    // `remoteJidAlt` traz o telefone quando o WhatsApp manda; o
                    // mapa do Baileys resolve o resto. Sem nenhum dos dois, a
                    // conversa e gravada pelo LID mesmo, marcada como tal, em
                    // vez de sumir.
                    const ehLid = jid.endsWith('@lid');
                    let jidTelefone = m.key?.remoteJidAlt || null;
                    if (ehLid && !jidTelefone) {
                        try {
                            jidTelefone = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid) || null;
                        } catch (_) { /* sem mapa: segue com o LID */ }
                    }

                    const soDigitos = (valor) => String(valor || '').split('@')[0].split(':')[0];
                    const numero = jidTelefone ? soDigitos(jidTelefone) : soDigitos(jid);

                    // Anexo de imagem/audio: o motor NAO baixa aqui. Este laco
                    // e serie — um audio lento seguraria todas as mensagens
                    // seguintes da caixa de entrada. O que sai daqui e so a
                    // funcao que abre o stream; quem baixa e a fila
                    // (services/filaMidia.js), fora do laco, depois que a
                    // mensagem ja esta gravada.
                    //
                    // Video, documento, figurinha, localizacao e contato ficam
                    // de fora de proposito (plano): continuam etiqueta.
                    const anexo = conteudo.imageMessage || conteudo.audioMessage || null;
                    let midia = null;
                    // Midia nossa (pelo celular): so o tipo/legenda entram; nao
                    // baixa o arquivo (a fila de midia e para o que o cliente manda).
                    if (!minha && anexo && (tipo === 'imagem' || tipo === 'audio' || tipo === 'audio_arquivo')
                        && mimePermitido(anexo.mimetype)) {
                        midia = {
                            mimetype: anexo.mimetype,
                            // O stream so e aberto quando a fila chamar.
                            abrirStream: () => downloadMediaMessage(
                                m, 'stream', {},
                                { reuploadRequest: sock.updateMediaMessage.bind(sock), logger: pino({ level: 'silent' }) },
                            ),
                        };
                    }

                    this.emit(minha ? 'mensagem_propria' : 'mensagem', {
                        id: m.key?.id || null,
                        // `jid` e por onde a resposta sai: quando so existe LID,
                        // e o LID que enderaça de volta.
                        jid: jidTelefone || jid,
                        lid: ehLid ? jid : null,
                        numero,
                        ehLid: ehLid && !jidTelefone,
                        texto,
                        tipo,
                        midia,
                        // pushName de mensagem fromMe e o NOSSO nome, nao o do cliente.
                        nomeContato: minha ? null : (m.pushName || null),
                        // timestamp do Baileys vem em segundos (as vezes como Long)
                        recebidoEm: Number(m.messageTimestamp) ? Number(m.messageTimestamp) * 1000 : Date.now(),
                    });
                } catch (_) {
                    // Uma mensagem malformada nao pode derrubar o listener das outras.
                }
            }
        });

        sock.ev.on('connection.update', (update) => {
            const { connection, qr, lastDisconnect } = update;
            if (qr) this.emit('qr', qr);
            if (connection) this.estadoConexao = connection;
            if (connection === 'open') this.emit('ready');
            if (connection === 'close') {
                const codigo = lastDisconnect?.error?.output?.statusCode;
                const motivo = MOTIVO_DESCONEXAO[codigo] || `codigo ${codigo ?? 'desconhecido'}`;
                this.emit('disconnected', motivo, codigo);
            }
        });
    }

    async getState() {
        return this.estadoConexao === 'open' ? 'CONNECTED' : 'DISCONNECTED';
    }

    async getNumberId(numero) {
        if (!this.sock) return null;
        try {
            // No Baileys 7.x onWhatsApp pode devolver undefined (nao apenas lista
            // vazia). Desestruturar direto lançaria TypeError, e o catch abaixo
            // transformaria falha transitoria da consulta em "numero nao existe" —
            // com isso enviarMensagemSegura aborta o envio pelo motivo errado.
            const resposta = await this.sock.onWhatsApp(numero);
            const resultado = Array.isArray(resposta) ? resposta[0] : null;
            return resultado?.exists ? { _serialized: resultado.jid } : null;
        } catch (_) {
            return null;
        }
    }

    async getChatById(chatId) {
        const sock = this.sock;
        return {
            sendStateTyping: () => sock?.sendPresenceUpdate('composing', chatId).catch(() => {}),
        };
    }

    // opts.linkPreview:false é o padrão de hoje (evita cartão de preview, ex.:
    // chave PIX por e-mail virando link do gmail.com). Baileys não gera preview
    // por padrão a menos que generateLinkPreview seja passado explicitamente,
    // então não precisa de opção equivalente aqui — só não habilitar.
    async sendMessage(jid, content, _opts = {}) {
        const jidBaileys = jid.endsWith('@c.us') ? jid.replace('@c.us', '@s.whatsapp.net') : jid;
        const messageId = this._reservarId();
        const opcoes = messageId ? { messageId } : undefined;
        try {
            if (content && typeof content === 'object' && content.data) {
                return await this.sock.sendMessage(jidBaileys, {
                    document: Buffer.from(content.data, 'base64'),
                    mimetype: content.mimetype,
                    fileName: content.filename,
                }, opcoes);
            }
            return await this.sock.sendMessage(jidBaileys, { text: content }, opcoes);
        } catch (e) {
            if (messageId) this.enviadosPorMim.delete(messageId);
            throw e;
        }
    }

    _reservarId() {
        let id = null;
        try { id = generateMessageIDV2(this.sock?.user?.id); } catch (_) { return null; }
        const agora = Date.now();
        for (const [k, expira] of this.enviadosPorMim) if (expira < agora) this.enviadosPorMim.delete(k);
        this.enviadosPorMim.set(id, agora + ENVIADOS_TTL_MS);
        return id;
    }

    _foiEnviadaPorMim(id) {
        const expira = id ? this.enviadosPorMim.get(id) : null;
        return Boolean(expira && expira >= Date.now());
    }

    sendPresenceAvailable() {
        return this.sock?.sendPresenceUpdate('available').catch(() => {}) ?? Promise.resolve();
    }

    async logout() {
        return this.sock?.logout();
    }

    async destroy() {
        try { this.sock?.end(undefined); } catch (_) {}
        this.sock = null;
    }
}

function criarClient() {
    return new BaileysClientFacade();
}

module.exports = { ehMensagemDeControle, criarClient, apagarAuthState, invalidarVersaoCache, SESSION_ID };
