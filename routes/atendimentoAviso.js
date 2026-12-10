// routes/atendimentoAviso.js
// =====================================================
// Fatia E2 (plano ocorrencias-e-os, secao 6): aviso MANUAL ao cliente de uma OS.
// E a UNICA rota da fase E que fala com o WhatsApp, e so pelo clique de uma
// pessoa logada (a porta exige usuario; o token legado/emergencia tambem e
// pessoa). O bot continua sem responder nada sozinho: nada aqui roda por timer,
// status da OS ou evento recebido.
//
// Fica fora de routes/atendimento.js de proposito: aquele arquivo e
// services/atendimento/* nao podem importar WhatsApp (teste de fronteira).
//
//   GET  /api/atendimento/os/:id/aviso?modelo=agendada|a_caminho|concluida
//        -> texto pronto (a pessoa edita) + telefone que vai receber
//   POST /api/atendimento/os/:id/avisar  { chave, modelo, texto }
//        -> manda o texto FINAL, grava na conversa do cliente e vira evento da OS
//
// Telefone sai da OS/cadastro, nunca do corpo. Mesmo caminho de envio do
// "responder" das conversas (envio seguro com timeout + registro da enviada).
// Flags: OS_ENABLED (desligada = 404 em config/httpApp.js) e
// ATENDIMENTO_V2_ENABLED (desligada = 503 no routes/atendimento.js, montado antes).
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const escopo = require('../middleware/permissao');
const popRede = require('../services/popRede');
const OC = require('../services/atendimento/ocorrencias');
const OS = require('../services/atendimento/os');
const { enviarMensagemSegura } = require('../services/whatsappService');
const atendimento = require('../services/atendimentoService');

module.exports = function setupAtendimentoAvisoRoutes(app, ctx) {
    const os = () => OS.criarOs({ db: ctx.db, sse: ctx.sseService, popPorId: popRede.popPorId });
    const tratar = (res, e, contexto) => {
        if (e instanceof OC.ErroAtendimento) return res.status(e.status).json(e.corpo);
        return falhou(res, e, contexto);
    };
    // Quem so executa (sem os.despachar) so avisa nas OS em que esta.
    const soMembro = (req) => !escopo.temPermissao(req.acesso, 'os.despachar');

    /** Entrega pelo WhatsApp e registra na conversa (como o "responder" do painel). */
    const entregar = async (telefone, texto) => {
        // `client` e getter em ctx (troca quando o WhatsApp reconecta): sempre ctx.client.
        if (!ctx.client) return { sucesso: false, erro: 'WhatsApp nao esta conectado', indisponivel: true };
        const numero = telefone.startsWith('55') ? telefone : `55${telefone}`;
        const envio = await enviarMensagemSegura(ctx.client, numero, texto, { digitar: true });
        if (envio.sucesso) await atendimento.registrarEnviada(ctx, numero, texto, 'painel', envio.id);
        return envio;
    };

    app.get('/api/atendimento/os/:id/aviso', async (req, res) => {
        try { res.json(await os().previaAviso(req.params.id, req.query?.modelo, { ator: req.ator, exigirMembro: soMembro(req) })); }
        catch (e) { tratar(res, e, 'os-aviso-previa'); }
    });

    app.post('/api/atendimento/os/:id/avisar', async (req, res) => {
        try {
            const r = await os().registrarAviso(req.params.id, req.body || {}, req.ator, { exigirMembro: soMembro(req), entregar });
            req.alvoAuditoria = r.os ? { os_id: r.os.id, os_numero: r.os.numero ?? null, ocorrencia: r.os.ocorrencia_id ?? null, contrato_id: r.os.contrato_id ?? null, cad_cliente: r.os.cliente_id ?? null } : undefined;
            res.status(r.repetido ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'os-avisar'); }
    });
};
