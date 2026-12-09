// routes/permissoes.js — catalogo de permissoes/papeis e "Pedir permissao".
// Pedir: qualquer pessoa autenticada. Listar/aprovar/negar: `permissao.aprovar`.
'use strict';

const pedidos = require('../services/pedidosPermissao');
const avisoDono = require('../services/avisoDono');
const { catalogo, PERMISSOES } = require('../config/papeis');
const { falhou } = require('../helpers/erroHttp');

module.exports = function setupRotasPermissoes(app, ctx) {
    const db = () => ctx.db;
    const tratar = (res, e, contexto) => {
        if (e instanceof pedidos.ErroPedido) return res.status(e.status).json({ erro: e.message, codigo: e.codigo });
        return falhou(res, e, contexto);
    };

    app.get('/api/permissoes/catalogo', (req, res) => res.json(catalogo()));

    app.post('/api/permissoes/pedidos', async (req, res) => {
        if (req.usuario?.tipo !== 'pessoa') {
            return res.status(400).json({ erro: 'Só usuário com login pede permissão', codigo: 'nao_e_pessoa' });
        }
        try {
            const { permissao, alvo, parametros, motivo } = req.body || {};
            const pedido = await pedidos.criar(db(), {
                usuario: { id: req.ator.id, nome: req.ator.nome }, permissao, alvo, parametros, motivo,
            });
            // Pedido pendente igual: devolve o mesmo, sem novo aviso no WhatsApp.
            if (pedido.existente) return res.status(200).json({ pedido, existente: true });
            const extra = Object.entries(pedido.parametros).map(([k, v]) => `${k}=${v}`).join(', ');
            avisoDono.avisar('pedido_permissao',
                `🙋 Pedido de permissão: ${pedido.nome} quer "${PERMISSOES[permissao]?.descricao || permissao}"`
                + `${pedido.alvo ? ` em ${pedido.alvo}` : ''}${extra ? ` (${extra})` : ''}.\nMotivo: ${pedido.motivo}\n`
                + 'Aprove ou negue no painel: Sistema > Pedidos.').catch(() => {});
            res.status(201).json({ pedido });
        } catch (e) { tratar(res, e, 'permissoes/pedir'); }
    });

    app.get('/api/permissoes/meus-pedidos', async (req, res) => {
        try { res.json({ pedidos: await pedidos.listar(db(), { usuario_id: req.ator?.id }) }); } catch (e) { tratar(res, e, 'permissoes/meus'); }
    });

    app.get('/api/permissoes/pedidos', async (req, res) => {
        try {
            const status = typeof req.query.status === 'string' ? req.query.status : undefined;
            res.json({ pedidos: await pedidos.listar(db(), { status }) });
        } catch (e) { tratar(res, e, 'permissoes/listar'); }
    });

    // Corta um pedido aprovado (ou em uso) antes da validade.
    app.post('/api/permissoes/pedidos/:id/revogar', async (req, res) => {
        try {
            const pedido = await pedidos.revogar(db(), req.params.id, { ator: { id: req.ator?.id, nome: req.ator?.nome } });
            res.json({ pedido });
        } catch (e) { tratar(res, e, 'permissoes/revogar'); }
    });

    for (const [rota, aprovar] of [['aprovar', true], ['negar', false]]) {
        app.post(`/api/permissoes/pedidos/:id/${rota}`, async (req, res) => {
            try {
                const pedido = await pedidos.decidir(db(), req.params.id, {
                    aprovar, validade: req.body?.validade, ator: { id: req.ator?.id, nome: req.ator?.nome, acesso: req.acesso },
                });
                res.json({ pedido });
            } catch (e) { tratar(res, e, `permissoes/${rota}`); }
        });
    }
};
