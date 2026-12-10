// routes/index.js
const cacheLeituras = require('../services/cacheLeituras');
module.exports = function setupRoutes(app, ctx) {
    const { fs, path } = ctx;

    // Toda escrita feita pela API (baixa, reverter, status, promessa, cadastro,
    // cancelamento...) deixa velho o cache de leitura das rotas de painel. Em vez
    // de lembrar de invalidar em cada uma das dezenas de rotas de escrita, a
    // invalidacao acontece aqui, quando a resposta termina (depois do commit).
    // Escrita em segundo plano (timers) invalida pelo sseService.notificar e pelo
    // baixaService.aplicarPagamento; o que sobrar cai no TTL do cache.
    app.use(cacheLeituras.invalidarEmEscrita);

    // ─────────────────────────────────────────────────────
    // IMPORTAR MÓDULOS DE ROTAS
    // ─────────────────────────────────────────────────────
    require('./auth')(app, ctx);
    require('./usuarios')(app, ctx);
    require('./permissoes')(app, ctx);
    require('./auditoria')(app, ctx);
    require('./bot')(app, ctx);
    require('./clientes')(app, ctx);
    require('./cobranca')(app, ctx);
    require('./dashboard')(app, ctx);
    require('./logs')(app, ctx);
    require('./chamados')(app, ctx);
    require('./atendimento')(app, ctx);
    // Fatia E2: aviso manual ao cliente da OS (depois do atendimento: a flag dele vale aqui).
    require('./atendimentoAviso')(app, ctx);
    require('./cancelamentos')(app, ctx);
    require('./instalacoes')(app, ctx);
    require('./relatorios')(app, ctx);
    require('./admin')(app, ctx);
    require('./boas-vindas')(app, ctx);
    require('./migracao')(app, ctx);
    require('./sgp')(app, ctx);
    require('./sgp-espelho')(app, ctx);
    require('./fttx')(app, ctx);
    require('./rede')(app, ctx);
    require('./bloqueio')(app, ctx);
    require('./cadastro')(app, ctx);
    require('./olt')(app, ctx);
    require('./gestao')(app, ctx);
    require('./conversas')(app, ctx);
    require('./carne-renovacao')(app, ctx);
    require('./efi-carne')(app, ctx);
    require('./efi-baixa')(app, ctx);
    require('./ia')(app, ctx);

    // ─────────────────────────────────────────────────────
    // ROTAS ADICIONAIS + FALLBACK
    // ─────────────────────────────────────────────────────
    require('./agendamentos')(app, ctx);
    require('./instalacoes-agendadas')(app, ctx);
    require('./paginacao')(app, ctx);
    require('./alertas')(app, ctx);
    require('./backup')(app, ctx);
    require('./efi-conciliacao')(app, ctx);

    app.use((req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        const indexPath = path.join(__dirname, '../frontend/dist/index.html');
        if (fs.existsSync(indexPath)) res.sendFile(indexPath);
        else res.status(404).json({ status:'API JMENET online', versao:'1.0' });
    });
};