// routes/efi-carne.js — planos + geracao de carne/boleto na Efi (issue #42).
// Rota fina: a regra esta em services/efi/carneFluxo.js e services/efi/planos.js.
// Fica atras da mesma autenticacao de todo /api/* (config/httpApp.js).
const { falhou } = require('../helpers/erroHttp');
const efi = require('../services/efi');
const planos = require('../services/efi/planos');
const { criarFluxo, ErroFluxo } = require('../services/efi/carneFluxo');
const { criarSubstituicao } = require('../services/efi/substituicao');

module.exports = function setupEfiCarneRoutes(app, ctx) {
    // Relogio: `ctx.relogio()` quando o teste injeta um (numero em ms); senao, o de verdade.
    const agora = () => { const t = typeof ctx.relogio === 'function' ? ctx.relogio() : NaN; return Number.isFinite(t) ? t : Date.now(); };
    const fluxo = () => criarFluxo({ db: ctx.db, efi, agora });
    const subst = () => criarSubstituicao({ db: ctx.db, efi, fluxo: fluxo(), agora });
    const quem = (req) => req.ator?.nome || req.ator?.id || 'painel';

    // Traduz ErroFluxo/ErroValidacao em HTTP; o resto e 500 generico.
    const tratar = (res, e, contexto) => {
        if (e instanceof ErroFluxo) return res.status(e.status).json(e.corpo);
        if (e instanceof planos.ErroValidacao) return res.status(400).json({ erro: e.message, detalhes: e.erros });
        if (e instanceof planos.ErroPlano) return res.status(e.status).json(e.corpo);
        return falhou(res, e, contexto);
    };

    // ----- planos -----
    app.get('/api/planos', async (req, res) => {
        // `?contagem=1`: quantos contratos do nosso cadastro usam cada plano (fatia A4).
        try { res.json({ planos: await planos.listarPlanos(ctx.db, { contagem: req.query.contagem === '1' }) }); } catch (e) { tratar(res, e, 'planos'); }
    });
    app.post('/api/planos', async (req, res) => {
        try { res.status(201).json(await planos.criarPlano(ctx.db, req.body)); } catch (e) { tratar(res, e, 'planos'); }
    });
    app.put('/api/planos/:id', async (req, res) => {
        try {
            const p = await planos.atualizarPlano(ctx.db, req.params.id, req.body);
            if (!p) return res.status(404).json({ erro: 'Plano nao encontrado' });
            res.json(p);
        } catch (e) { tratar(res, e, 'planos'); }
    });

    // ----- carne -----
    app.post('/api/efi/carne/simular', async (req, res) => {
        try { res.json(await fluxo().simular(req.body)); } catch (e) { tratar(res, e, 'efi-simular'); }
    });
    app.post('/api/efi/carne', async (req, res) => {
        try { res.status(201).json(await fluxo().gerarCarne(req.body, { criadoPor: quem(req) })); } catch (e) { tratar(res, e, 'efi-carne'); }
    });
    app.post('/api/efi/instalacao', async (req, res) => {
        try { res.status(201).json(await fluxo().gerarInstalacao(req.body, { criadoPor: quem(req) })); } catch (e) { tratar(res, e, 'efi-instalacao'); }
    });
    app.post('/api/efi/reserva/:chave/conferir', async (req, res) => {
        // Pela substituicao: se a chave e de uma troca incerta, o conferir tambem a termina/destrava.
        try { res.json(await subst().conferir(req.params.chave, { criadoPor: quem(req) })); } catch (e) { tratar(res, e, 'efi-conferir'); }
    });
    app.get('/api/efi/cliente/:id/carnes', async (req, res) => {
        try { res.json(await fluxo().documentosDoCliente(String(req.params.id))); } catch (e) { tratar(res, e, 'efi-ficha'); }
    });

    // ----- troca de plano/preco/vencimento e cancelamento de parcelas (#48) -----
    app.post('/api/efi/carne/:id/substituir/simular', async (req, res) => {
        try { res.json(await subst().simularTroca(String(req.params.id), req.body)); } catch (e) { tratar(res, e, 'efi-substituir-simular'); }
    });
    app.post('/api/efi/carne/:id/substituir', async (req, res) => {
        try {
            const r = await subst().substituir(String(req.params.id), req.body, { criadoPor: quem(req) });
            res.status(r.retomado ? 200 : 201).json(r);
        } catch (e) { tratar(res, e, 'efi-substituir'); }
    });
    app.post('/api/efi/cliente/:id/cancelar-parcelas/simular', async (req, res) => {
        // Fatia A4: corpo opcional { competencias, motivo: 'isencao' } (so os meses isentos).
        try { res.json(await subst().simularCancelamento(String(req.params.id), req.body || {})); } catch (e) { tratar(res, e, 'efi-cancelar-simular'); }
    });
    app.post('/api/efi/cliente/:id/cancelar-parcelas', async (req, res) => {
        try { res.json(await subst().cancelarParcelas(String(req.params.id), req.body)); } catch (e) { tratar(res, e, 'efi-cancelar-parcelas'); }
    });
};
