// routes/bot.js
const { getCicloAtual } = require('../services/statusService');
const alertaService = require('../services/alertaService');
const { comTimeout, enviarMensagemSegura } = require('../services/whatsappService');
const { ENGINE } = require('../services/whatsappEngine');

const { falhou } = require('../helpers/erroHttp');
module.exports = function setupBotRoutes(app, ctx) {
    const {
        db: firebaseDb, banco, ADMINISTRADORES,
        horarioFuncionamento, horarioCobranca,
        sseService, client
    } = ctx;

    // botAtivo, botIniciadoEm, situacaoRede e previsaoRetorno sao escalares que
    // mudam em runtime (ready, disconnected, toggle). Desestruturar congela o
    // valor do boot: o /api/health respondia conexaoWhatsApp:false com o bot
    // conectado. Ler sempre por ctx.<campo>, que e getter vivo do index.js.

    // ─────────────────────────────────────────────────────
    // HORÁRIOS
    // ─────────────────────────────────────────────────────
    app.get('/api/horario', (req, res) => res.json(horarioFuncionamento));
    app.post('/api/horario', (req, res) => {
        const { inicio, fim, ativo } = req.body;
        if (typeof ativo  === 'boolean') horarioFuncionamento.ativo = ativo;
        if (typeof inicio === 'number')  horarioFuncionamento.inicio = inicio;
        if (typeof fim    === 'number')  horarioFuncionamento.fim = fim;
        firebaseDb.collection('config').doc('horario_atendente').set(horarioFuncionamento).catch(() => {});
        res.json(horarioFuncionamento);
    });
    app.get('/api/horario/cobranca', (req, res) => res.json(horarioCobranca));
    app.post('/api/horario/cobranca', (req, res) => {
        const { inicio, fim } = req.body;
        if (typeof inicio === 'number') horarioCobranca.inicio = inicio;
        if (typeof fim    === 'number') horarioCobranca.fim = fim;
        firebaseDb.collection('config').doc('horario_cobranca').set(horarioCobranca).catch(() => {});
        res.json(horarioCobranca);
    });

    // ─────────────────────────────────────────────────────
    // STATUS DO BOT
    // ─────────────────────────────────────────────────────
    app.get('/api/status', (req, res) => {
        res.json({
            botAtivo:          ctx.botAtivo,
            online:            !!ctx.botIniciadoEm,
            iniciadoEm:        ctx.botIniciadoEm,
            atendimentosAtivos: 0,
            situacaoRede:      ctx.situacaoRede,
            previsaoRetorno:   ctx.previsaoRetorno,
            ...(ctx.diagnosticoConexao?.camposStatus({ online: !!ctx.botIniciadoEm, desde: alertaService.estado().offlineDesde }) || {}),
        });
    });

    app.post('/api/bot/toggle', async (req, res) => {
        try {
            const doc = await firebaseDb.collection('config').doc('bot_ativo').get();
            const novoEstado = !(doc.exists ? doc.data().valor : false);
            await firebaseDb.collection('config').doc('bot_ativo').set({ valor: novoEstado });
            ctx.botAtivo = novoEstado;
            if (ctx.sseService) ctx.sseService.broadcast();
            res.json({ success: true, botAtivo: ctx.botAtivo });
        } catch (e) { falhou(res, e, 'bot/toggle', { success: false }); }
    });

    app.get('/api/estados', (req, res) => res.json({ estados: [], stats: { atendimentoHumano: 0 } }));

    app.post('/api/estados/:numero/reset', async (req, res) => {
        const numero = req.params.numero.includes('@c.us') ? req.params.numero : `55${req.params.numero.replace(/\D/g,'')}@c.us`;
        try {
            await banco.dbRemoverAtendimentoHumano(numero);
            await banco.dbLimparHistorico(numero);
            res.json({ ok: true });
        } catch(e) { falhou(res, e, 'bot'); }
    });

    app.get('/api/rede', async (req, res) => {
        try {
            const [redeDoc, previsaoDoc, motivoDoc] = await Promise.all([
                firebaseDb.collection('config').doc('situacao_rede').get(),
                firebaseDb.collection('config').doc('previsao_retorno').get(),
                firebaseDb.collection('config').doc('motivo_rede').get(),
            ]);
            res.json({
                situacaoRede:   redeDoc.exists    ? redeDoc.data().valor    : (ctx.situacaoRede   || 'normal'),
                previsaoRetorno: previsaoDoc.exists ? previsaoDoc.data().valor : (ctx.previsaoRetorno || 'sem previsão'),
                motivoRede:     motivoDoc.exists   ? motivoDoc.data().valor   : (ctx.motivoRede     || ''),
            });
        } catch(e) { res.json({ situacaoRede: 'normal', previsaoRetorno: 'sem previsão' }); }
    });

    app.post('/api/rede', async (req, res) => {
        const { status, previsao, motivo } = req.body;
        if (!['normal','instavel','manutencao','fibra_rompida'].includes(status))
            return res.status(400).json({ erro: 'Status inválido' });
        ctx.situacaoRede    = status;
        ctx.previsaoRetorno = previsao || 'sem previsão';
        ctx.motivoRede      = motivo  || '';
        await Promise.all([
            firebaseDb.collection('config').doc('situacao_rede').set({ valor: status }),
            firebaseDb.collection('config').doc('previsao_retorno').set({ valor: previsao || 'sem previsão' }),
            firebaseDb.collection('config').doc('motivo_rede').set({ valor: motivo || '' }),
        ]);
        if (ctx.sseService) ctx.sseService.broadcast();
        res.json({ situacaoRede: ctx.situacaoRede, previsaoRetorno: ctx.previsaoRetorno, motivoRede: ctx.motivoRede });
    });

    // ─────────────────────────────────────────────────────
    // INFO DO CICLO ATUAL (qual mês está sendo considerado)
    // ─────────────────────────────────────────────────────
    app.get('/api/ciclo-info', (req, res) => {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const c10 = getCicloAtual(10, agoraBR);
        const c20 = getCicloAtual(20, agoraBR);
        const c30 = getCicloAtual(30, agoraBR);
        const mesNome = agoraBR.toLocaleDateString('pt-BR', { month: 'long' });
        res.json({
            mesReferencia: `${String(agoraBR.getUTCMonth()+1).padStart(2,'0')}/${agoraBR.getUTCFullYear()}`,
            mesNome: mesNome.charAt(0).toUpperCase() + mesNome.slice(1),
            ciclos: {
                10: { mes_ref: c10.chave, tolerancia: `até 15/0${agoraBR.getUTCMonth()+1}` },
                20: { mes_ref: c20.chave, tolerancia: `até 25/0${agoraBR.getUTCMonth()+1}` },
                30: { mes_ref: c30.chave, tolerancia: `até 05/${String(agoraBR.getUTCMonth()+2).padStart(2,'0')}` },
            },
            hoje: agoraBR.toLocaleDateString('pt-BR'),
        });
    });

    // ─────────────────────────────────────────────────────
    // SAÚDE E MÉTRICAS
    // ─────────────────────────────────────────────────────
    app.get('/api/health', (req, res) => res.json({ status:'ok', timestamp:new Date().toISOString(), uptime:process.uptime(), memoria:process.memoryUsage(), botAtivo:ctx.botAtivo, conexaoWhatsApp:!!ctx.botIniciadoEm, alerta:alertaService.estado() }));

    app.get('/api/metricas', async (req, res) => {
        try {
            const hoje=new Date().toISOString().split('T')[0], ha=new Date(Date.now()-3600000).toISOString();
            const [uhSnap,atSnap] = await Promise.all([
                firebaseDb.collection('log_bot').where('criado_em','>=',ha).get(),
                firebaseDb.collection('log_atendimentos').where('iniciado_em','>=',hoje).get(),
            ]);
            res.json({ bot:{ativo:ctx.botAtivo,iniciadoEm:ctx.botIniciadoEm,uptime:ctx.botIniciadoEm?Math.floor((Date.now()-ctx.botIniciadoEm)/1000):0}, banco:{tipo:'Firebase Firestore'}, atendimentos:{ativos:0,totalHoje:atSnap.size}, mensagens:{ultimaHora:uhSnap.size}, sistema:{memoria:process.memoryUsage(),versao:process.version} });
        } catch (e) { falhou(res, e, 'bot'); }
    });

    app.get('/api/metricas/fila', (req, res) => res.json({ mensagem: 'Métricas de fila disponíveis apenas em tempo real' }));

    app.get('/api/metricas/fluxos', async (req, res) => {
        try {
            const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate()-7);
            const snap = await firebaseDb.collection('log_bot').where('criado_em','>=',seteDiasAtras.toISOString()).get();
            const fm=new Map(), cu=new Map();
            snap.docs.forEach(d=>{ const x=d.data(); const i=x.intencao||'OUTRO'; fm.set(i,(fm.get(i)||0)+1); if(!cu.has(i)) cu.set(i,new Set()); cu.get(i).add(x.numero); });
            const fluxos = Array.from(fm.entries()).map(([i,t])=>({intencao:i,total:t,clientes_unicos:cu.get(i)?.size||0})).sort((a,b)=>b.total-a.total);
            res.json({ fluxos, total:fluxos.reduce((a,f)=>a+f.total,0) });
        } catch (e) { falhou(res, e, 'bot'); }
    });

    // ─────────────────────────────────────────────────────
    // WHATSAPP
    // ─────────────────────────────────────────────────────
    app.post('/api/whatsapp/desconectar', async (req, res) => {
        try {
            if (!ctx.client) return res.status(400).json({ ok: false, erro: 'WhatsApp não está conectado' });
            try {
                await comTimeout(ctx.client.logout(), 30000, 'logout');
            } catch(e) {
                console.log('logout() falhou (sessão já inválida):', e.message);
            }
            // Força offline independente do resultado do logout
            ctx.botIniciadoEm = null;
            ctx.sseService.broadcast();
            res.json({ ok: true });
        } catch(e) { falhou(res, e, 'bot/desconectar', { ok: false }); }
    });

    // Reset completo: derruba o socket (com logout se houver conexao), apaga a
    // sessao, zera o cache de versao do protocolo e reinicia para emitir QR novo.
    // Funciona com o WhatsApp preso em 405 (sem socket aberto). Idempotente: duas
    // chamadas simultaneas executam o reset uma vez so.
    app.post('/api/whatsapp/resetar-sessao', async (req, res) => {
        try {
            const quem = `${req.ator?.nome || 'painel'} (${req.ator?.id || '-'}) jti=${req.usuario?.jti || '-'} ip=${req.ip}`;
            const r = await ctx.resetarSessaoWhatsApp(quem);
            res.json({
                ok: true,
                jaEmAndamento: !!r.jaEmAndamento,
                mensagem: r.jaEmAndamento
                    ? 'O reset ja esta em andamento. Aguarde o QR Code novo.'
                    : 'Sessão deletada. Gerando novo QR Code em instantes...',
            });
        } catch (e) {
            falhou(res, e, 'bot/resetar-sessao', { ok: false });
        }
    });

    // Envio de teste — SO pra numero de administrador. Existe pra validar o motor
    // (baileys/wwebjs) sem cobrar cliente nenhum: o disparo real manda pra base
    // inteira, e mensagem que chega quebrada pro admin chega quebrada pro cliente
    // tambem. Sem digitacao simulada: aqui o que se mede e a criptografia, nao o
    // comportamento anti-ban.
    app.post('/api/whatsapp/teste-envio', async (req, res) => {
        try {
            if (!ctx.client) return res.status(400).json({ ok: false, erro: 'WhatsApp nao conectado' });

            const bruto = String(req.body?.numero || '').replace(/\D/g, '');
            if (!bruto) return res.status(400).json({ ok: false, erro: 'Campo "numero" obrigatorio' });
            const numero = bruto.startsWith('55') ? bruto : '55' + bruto;

            // Compara pelos 8 ultimos digitos: o ADMIN_PHONE de producao esta gravado
            // sem o 9 do celular, entao igualdade exata reprovaria o proprio dono.
            const ehAdmin = ADMINISTRADORES.some(a => a.replace(/\D/g, '').slice(-8) === numero.slice(-8));
            if (!ehAdmin) return res.status(403).json({ ok: false, erro: 'Rota aceita apenas numero de administrador' });

            // 4096 e o teto do proprio WhatsApp. O corte em 500 truncava a mensagem
            // real de cobranca (598 chars com boleto) e fazia o teste mentir sobre
            // o que o cliente receberia — foi assim que um teste chegou cortado no
            // meio da frase, em 05/09/2026.
            const texto = String(req.body?.texto || `Teste de envio — motor ${ENGINE} — ${new Date().toISOString()}`).slice(0, 4096);
            const r = await enviarMensagemSegura(ctx.client, numero, texto, { digitar: false });
            if (!r.sucesso) return res.status(502).json({ ok: false, erro: r.erro });

            // Anexo opcional: e o unico jeito de exercitar o caminho do carne em PDF
            // (MessageMedia entrando na fachada por duck-typing) sem mandar documento
            // pra cliente de verdade. Vai pro JID ja resolvido, nunca pro numero cru.
            let anexoEnviado = null;
            if (req.body?.anexoBase64) {
                try {
                    // A fachada do Baileys reconhece anexo por duck-typing
                    // ({mimetype,data,filename}) — era esse o formato que o
                    // MessageMedia do whatsapp-web.js produzia, e por isso o
                    // carne atravessou a troca de motor sem mudar linha. Com a
                    // lib fora do projeto, o objeto e montado direto.
                    const media = {
                        mimetype: req.body.anexoTipo || 'application/pdf',
                        data: req.body.anexoBase64,
                        filename: req.body.anexoNome || 'teste.pdf',
                    };
                    await comTimeout(ctx.client.sendMessage(r.numero, media), 60000, 'teste-envio-anexo');
                    anexoEnviado = true;
                } catch (anexoErr) {
                    return res.status(502).json({ ok: false, erro: `anexo falhou: ${anexoErr.message}`, textoEnviado: true });
                }
            }

            res.json({ ok: true, motor: ENGINE, numero: r.numero, texto, anexoEnviado });
        } catch (e) { falhou(res, e, 'bot/teste-envio', { ok: false }); }
    });
};
