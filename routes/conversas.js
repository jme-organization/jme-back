// routes/conversas.js — a caixa de entrada do WhatsApp.
//
// Nenhuma rota aqui responde sozinha: quem responde e o dono, apertando um
// botao. E a linha que separa isto do chatbot que foi removido do projeto.
const { falhou } = require('../helpers/erroHttp');
const { enviarMensagemSegura, comTimeout } = require('../services/whatsappService');
const atendimento = require('../services/atendimentoService');
const midia = require('../services/midiaAtendimento');
const fs = require('fs');

const LIMITE_RESPOSTA = 4000;

module.exports = function setupConversasRoutes(app, ctx) {
    const { db: firebaseDb } = ctx;
    // `client` e getter em ctx (troca quando o WhatsApp reconecta): nunca
    // desestruturar, sempre ctx.client.

    app.get('/api/conversas', async (req, res) => {
        try {
            const conversas = await atendimento.listarConversas(firebaseDb, {
                limite: Number(req.query.limite) || undefined,
                apenasNaoLidas: req.query.nao_lidas === '1',
            });
            res.json({ conversas, total: conversas.length });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    app.get('/api/conversas/:numero/mensagens', async (req, res) => {
        try {
            const mensagens = await atendimento.listarMensagens(firebaseDb, req.params.numero);
            res.json({ mensagens });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    // Arquivo de midia de uma mensagem (imagem ou audio recebido do cliente).
    //
    // Toda a API ja esta atras do requireAuth (index.js), entao esta rota exige
    // o mesmo JWT do painel. O resto das defesas:
    //
    //   - o `:id` e validado por regex e o caminho vem do `midia_caminho`
    //     PERSISTIDO no documento, nunca de concatenacao com o que veio na URL;
    //   - a mensagem tem que pertencer A ESTA conversa: sem isso, quem esta
    //     logado abre midia de qualquer cliente trocando o id;
    //   - o Content-Type sai da ALLOWLIST, nunca do `midia_mime` gravado — o
    //     mime chega numa mensagem controlada pelo remetente;
    //   - `nosniff` + `no-store, private`: so `private` ainda deixaria copia no
    //     cache do navegador depois do logout.
    app.get('/api/conversas/:numero/midia/:id', async (req, res) => {
        const id = String(req.params.id || '');
        if (!/^[a-f0-9]{32}$/.test(id)) return res.status(400).json({ erro: 'Id de mídia inválido' });

        try {
            const mensagem = await atendimento.acharMensagemPorMidia(firebaseDb, req.params.numero, id);
            if (!mensagem?.midia_caminho) return res.status(404).json({ erro: 'Mídia não encontrada' });

            const mime = midia.normalizarMime(mensagem.midia_mime);
            if (!midia.mimePermitido(mime)) return res.status(415).json({ erro: 'Tipo de mídia não suportado' });

            const caminho = midia.caminhoAbsoluto(mensagem.midia_caminho);
            if (!caminho) return res.status(404).json({ erro: 'Mídia não encontrada' });
            if (!fs.existsSync(caminho)) {
                // Arquivo ja limpo pela retencao. 410 e o que o painel usa pra
                // desenhar "🎤 áudio (expirado)" em vez de erro: a mensagem
                // continua valendo, o anexo e que nao existe mais.
                return res.status(410).json({ erro: 'Mídia expirada' });
            }

            res.setHeader('Content-Type', mime);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'no-store, private');
            res.sendFile(caminho, (e) => {
                if (e && !res.headersSent) res.status(500).end();
            });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    // Resposta MANUAL. Continua livre com a automacao desligada, pela mesma
    // razao de `cobrar-individual`: o freio do botAtivo existe contra envio em
    // massa, nao contra um clique deliberado do dono num cliente so.
    app.post('/api/conversas/:numero/responder', async (req, res) => {
        const texto = String(req.body?.texto || '').trim();
        if (!texto) return res.status(400).json({ erro: 'Mensagem vazia' });
        if (texto.length > LIMITE_RESPOSTA) return res.status(400).json({ erro: 'Mensagem longa demais' });

        const digitos = String(req.params.numero || '').replace(/\D/g, '');
        if (!digitos) return res.status(400).json({ erro: 'Número inválido' });

        try {
            if (!ctx.client) return res.status(503).json({ erro: 'WhatsApp não está conectado' });

            const conversa = await firebaseDb.collection('conversas').doc(digitos).get();
            const dadosConversa = conversa.exists ? conversa.data() : {};

            let envio;
            if (dadosConversa.eh_lid && dadosConversa.jid) {
                // Conversa que so tem LID: nao da pra resolver por numero
                // (getNumberId espera telefone). O jid guardado e o endereço.
                try {
                    const enviada = await comTimeout(
                        ctx.client.sendMessage(dadosConversa.jid, texto, { linkPreview: false }),
                        30000, `sendMessage ${dadosConversa.jid}`,
                    );
                    envio = { sucesso: true, numero: dadosConversa.jid, id: enviada?.key?.id || null };
                } catch (err) {
                    envio = { sucesso: false, erro: err.message };
                }
            } else {
                const numeroCompleto = digitos.startsWith('55') ? digitos : `55${digitos}`;
                // enviarMensagemSegura resolve o contato ANTES de enviar e aplica o
                // timeout — sem isso o envio "sucede" e a mensagem nao sai (LID).
                envio = await enviarMensagemSegura(ctx.client, numeroCompleto, texto, { digitar: true });
            }
            if (!envio.sucesso) return res.status(502).json({ erro: envio.erro || 'Falha ao enviar' });

            await atendimento.registrarEnviada(ctx, digitos, texto, 'painel', envio.id);
            res.json({ ok: true, numero: envio.numero });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    // Apaga UMA mensagem do historico do painel: so do nosso banco (e o arquivo de
    // midia dela). NAO apaga no WhatsApp do cliente. A auditoria generica de
    // escrita registra quem apagou e qual mensagem (req.alvoAuditoria).
    app.delete('/api/conversas/:numero/mensagens/:msgId', async (req, res) => {
        const msgId = String(req.params.msgId || '');
        if (!atendimento.waIdValido(msgId)) return res.status(400).json({ erro: 'Id de mensagem inválido' });
        try {
            const r = await atendimento.apagarMensagem(ctx, req.params.numero, msgId);
            if (!r) return res.status(404).json({ erro: 'Mensagem não encontrada' });
            req.alvoAuditoria = { conversa: r.numero, mensagem: r.mensagemId, direcao: r.direcao, tipo: r.tipo, arquivo_apagado: r.arquivoApagado };
            res.json({ ok: true, ...r });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    app.post('/api/conversas/:numero/lida', async (req, res) => {
        try {
            await atendimento.marcarLida(firebaseDb, req.params.numero);
            ctx.sseService?.notificar('conversas');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    app.post('/api/conversas/:numero/status', async (req, res) => {
        try {
            await atendimento.definirStatus(firebaseDb, req.params.numero, req.body?.status);
            ctx.sseService?.notificar('conversas');
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'conversas'); }
    });

    // Abre um chamado a partir da conversa — o caminho de "isso aqui virou
    // suporte de verdade". A conversa continua onde esta.
    app.post('/api/conversas/:numero/chamado', async (req, res) => {
        const digitos = String(req.params.numero || '').replace(/\D/g, '');
        if (!digitos) return res.status(400).json({ erro: 'Número inválido' });
        try {
            // Ja tem chamado ativo deste numero? Devolve o mesmo, nao abre outro
            // (clique duplo, ou a tela sem a lista carregada).
            const ativos = await firebaseDb.collection('chamados')
                .where('numero', '==', `${digitos}@c.us`)
                .where('status', 'in', ['aberto', 'em_atendimento'])
                .limit(1).get();
            if (!ativos.empty) return res.json({ ok: true, chamado_id: ativos.docs[0].id, ja_existia: true });

            const conversa = await firebaseDb.collection('conversas').doc(digitos).get();
            const dados = conversa.exists ? conversa.data() : {};
            const doc = await firebaseDb.collection('chamados').add({
                numero: `${digitos}@c.us`,
                nome: dados.cliente_nome || dados.nome_contato || null,
                motivo: String(req.body?.motivo || dados.ultima_mensagem || 'Aberto pela conversa').slice(0, 300),
                status: 'aberto',
                origem: 'conversa',
                aberto_em: Date.now(),
            });
            ctx.sseService?.notificar('chamados');
            res.json({ ok: true, chamado_id: doc.id });
        } catch (e) { falhou(res, e, 'conversas'); }
    });
};
