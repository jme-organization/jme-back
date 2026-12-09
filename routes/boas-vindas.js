// routes/boas-vindas.js
const { comTimeout, enviarMensagemSegura } = require('../services/whatsappService');
const sgp = require('../services/sgpService');
const boasVindasEfi = require('../services/efi/boasVindasEfi');

const { falhou } = require('../helpers/erroHttp');
module.exports = function setupBoasVindasRoutes(app, ctx) {
    const { db: firebaseDb } = ctx;
    // client e' getter em ctx (muda quando o WhatsApp reconecta) — nunca
    // desestruturar, sempre acessar via ctx.client

    // ─────────────────────────────────────────────────────
    // BOAS-VINDAS
    // ─────────────────────────────────────────────────────
    /**
     * Monta a segunda mensagem: o carne inteiro do cliente, boleto por boleto.
     *
     * O dono pediu que a boas-vindas ja leve o carne completo — hoje ele manda
     * a mao, quando manda. Sao os titulos VALIDOS do contrato (o que ainda vai
     * vencer), com vencimento, valor e link. Sem PIX de ninguem no meio: o
     * codigo PIX e por titulo e vai no link, nao no texto.
     */
    function montarMensagemCarne(nome, titulos) {
        const linhas = titulos.slice(0, 14).map((t) => {
            const venc = String(t.vencimento || '').split('-').reverse().join('/');
            const valor = t.valor ? `R$ ${Number(t.valor).toFixed(2).replace('.', ',')}` : '';
            const link = t.link ? `\n   ${t.link}` : '';
            return `📅 *${venc}* — ${valor}${link}`;
        });
        const primeiroNome = String(nome || 'cliente').split(' ')[0];
        return `📋 *Seu carnê, ${primeiroNome}*\n\n`
            + 'Estes são os boletos das suas próximas mensalidades. '
            + 'Cada link abre o boleto com código de barras e PIX.\n\n'
            + linhas.join('\n\n')
            + '\n\nGuarde esta mensagem. 😉';
    }

    app.post('/api/boas-vindas/enviar', async (req, res) => {
        const { cliente_id, mensagem, solicitar_carne, obs_carne, carne_arquivo_base64, carne_arquivo_nome, carne_arquivo_tipo, enviar_carne_sgp } = req.body || {};
        try {
            const cliDoc = await firebaseDb.collection('clientes').doc(cliente_id).get();
            if (!cliDoc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const cli = cliDoc.data();
            // 'telefones' e array (atual) e 'telefone' e string (legado de planilha) —
            // ler so o segundo deixava cliente novo, cadastrado ja no formato novo,
            // sem receber boas-vindas.
            const telefone = (Array.isArray(cli.telefones) ? cli.telefones[0] : null) || cli.telefone || null;
            if (!telefone) return res.status(400).json({ erro: 'Cliente sem telefone' });
            const digitos = telefone.replace(/\D/g, '');
            const telLimpo = digitos.startsWith('55') ? digitos : '55' + digitos;

            const msgBoasVindas = mensagem ||
                `🤖 *Assistente JMENET*\n\nOlá, *${(cli.nome || 'Cliente').split(' ')[0]}*! 🎉 Seja bem-vindo(a) à JMENET!\n\n📡 Plano: ${cli.plano || 'Não informado'}\n📅 Vencimento: Todo dia ${cli.dia_vencimento || '10'}\n\nQualquer dúvida é só chamar! 😊`;

            // Resolver o contato ANTES de enviar nao e detalhe: sem isso o
            // sendMessage "sucede" sem erro e a mensagem nunca sai, porque o
            // enderecamento LID do WhatsApp so fica conhecido depois da consulta.
            // Foi assim que a boas-vindas de 04/09 saiu do log como sucesso e nao
            // chegou em ninguem. enviarMensagemSegura faz a resolucao e o timeout.
            const envioTexto = await enviarMensagemSegura(ctx.client, telLimpo, msgBoasVindas, { digitar: false });
            if (!envioTexto.sucesso) return res.status(502).json({ erro: envioTexto.erro || 'Falha ao enviar boas-vindas' });

            // Carne completo, direto do SGP, como SEGUNDA mensagem. Falhar aqui
            // nunca derruba a boas-vindas que ja saiu: devolve o motivo e o painel
            // mostra. Mandar meia boas-vindas e pior que mandar sem o carne.
            let carneSgp = null;
            if (enviar_carne_sgp) {
                try {
                    const titulos = await sgp.carneCompleto({ cpf: cli.cpf, contrato: cli.sgp_contrato });
                    if (!titulos || !titulos.length) {
                        carneSgp = { ok: false, erro: 'nenhum boleto encontrado no SGP para este cliente' };
                    } else {
                        const envioCarne = await enviarMensagemSegura(ctx.client, telLimpo, montarMensagemCarne(cli.nome, titulos), { digitar: false });
                        carneSgp = envioCarne.sucesso
                            ? { ok: true, boletos: titulos.length }
                            : { ok: false, erro: envioCarne.erro || 'falha ao enviar o carnê' };
                    }
                } catch (err) {
                    carneSgp = { ok: false, erro: err.message };
                }
            }

            let carneEnviado = null;
            if (carne_arquivo_base64 && carne_arquivo_nome) {
                try {
                    // Formato que a fachada do Baileys reconhece por duck-typing.
                    // Era o que o MessageMedia do whatsapp-web.js produzia; com a
                    // lib removida do projeto, monta-se direto.
                    const media = {
                        mimetype: carne_arquivo_tipo || 'application/pdf',
                        data: carne_arquivo_base64,
                        filename: carne_arquivo_nome,
                    };
                    // Reusa o JID que a resolucao devolveu, nunca o numero cru.
                    await comTimeout(ctx.client.sendMessage(envioTexto.numero, media), 60000, 'boas-vindas-carne');
                    carneEnviado = true;
                } catch(fileErr) {
                    // Antes esse erro so ia pro console e a resposta seguia {ok:true}:
                    // o painel dizia sucesso com o carne nao entregue.
                    console.error('Erro ao enviar carnê:', fileErr.message);
                    carneEnviado = false;
                }
            }

            if (solicitar_carne) {
                const anteriories = await firebaseDb.collection('carne_solicitacoes')
                    .where('cliente_id', '==', cliente_id)
                    .where('status', '==', 'solicitado').get();
                const batch = firebaseDb.batch();
                anteriories.docs.forEach(d => batch.delete(d.ref));
                await batch.commit();

                await firebaseDb.collection('carne_solicitacoes').add({
                    cliente_id, nome: cli.nome || null, numero: cli.telefone || null,
                    endereco: cli.endereco || null, origem: 'painel', status: 'solicitado',
                    observado: obs_carne || 'Solicitado via painel na boas-vindas',
                    solicitado_em: new Date().toISOString()
                });
            }

            res.json({ ok: true, numero: envioTexto.numero, carneEnviado, carneSgp });
        } catch(e) { falhou(res, e, 'boas-vindas'); }
    });

    // Boas-vindas com o carne Efi (#49): texto, PDF, link do carne e boleto da instalacao.
    app.post('/api/boas-vindas/efi/previa', async (req, res) => {
        const { cliente_id } = req.body || {};
        if (!cliente_id) return res.status(400).json({ erro: 'cliente_id é obrigatório' });
        try {
            const m = await boasVindasEfi.montar(firebaseDb, cliente_id);
            if (m.naoEncontrado) return res.status(404).json({ erro: 'Cliente não encontrado' });
            res.json({ mensagens: m.mensagens, bloqueios: m.bloqueios });
        } catch (e) { falhou(res, e, 'boas-vindas-efi'); }
    });

    app.post('/api/boas-vindas/efi/enviar', async (req, res) => {
        const { cliente_id, reenviar } = req.body || {};
        if (!cliente_id) return res.status(400).json({ erro: 'cliente_id é obrigatório' });
        try {
            const r = await boasVindasEfi.enviar({
                db: firebaseDb, client: ctx.client, fetchFn: ctx.fetch || globalThis.fetch,
                clienteId: cliente_id, reenviar: reenviar === true,
            });
            res.status(r.status).json(r.corpo);
        } catch (e) { falhou(res, e, 'boas-vindas-efi'); }
    });

    app.post('/api/boas-vindas/manual', async (req, res) => {
        const { telefone, mensagem } = req.body || {};
        if (!telefone) return res.status(400).json({ erro: 'Telefone é obrigatório' });
        if (!mensagem) return res.status(400).json({ erro: 'Mensagem é obrigatória' });
        try {
            const digitos = telefone.replace(/\D/g, '');
            const telLimpo = digitos.startsWith('55') ? digitos : '55' + digitos;
            // Mesma razao da rota acima: resolver o contato antes de enviar.
            const envio = await enviarMensagemSegura(ctx.client, telLimpo, mensagem, { digitar: false });
            if (!envio.sucesso) return res.status(502).json({ erro: envio.erro || 'Falha ao enviar' });
            res.json({ ok: true, numero: envio.numero });
        } catch(e) { falhou(res, e, 'boas-vindas'); }
    });
};