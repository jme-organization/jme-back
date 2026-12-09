// routes/usuarios.js — pessoas do painel (permissao `usuarios.gerenciar`).
// Regra e travas: services/usuarios.js. A porta (config/permissoesRotas.js) ja
// barrou quem nao tem `usuarios.gerenciar`; aqui so traduz erro em HTTP.
'use strict';

const usuarios = require('../services/usuarios');
const auditoria = require('../services/auditoria');
const { falhou } = require('../helpers/erroHttp');

module.exports = function setupRotasUsuarios(app, ctx) {
    const db = () => ctx.db;
    const ator = (req) => ({ id: req.ator?.id, nome: req.ator?.nome, acesso: req.acesso });
    const tratar = (res, e, contexto) => {
        if (e instanceof usuarios.ErroUsuario) return res.status(e.status).json({ erro: e.message, codigo: e.codigo });
        return falhou(res, e, contexto);
    };

    app.get('/api/usuarios', async (req, res) => {
        try { res.json({ usuarios: await usuarios.listar(db()) }); } catch (e) { tratar(res, e, 'usuarios/listar'); }
    });

    app.get('/api/usuarios/:id', async (req, res) => {
        try {
            const u = await usuarios.obter(db(), req.params.id, { semCache: true });
            if (!u) return res.status(404).json({ erro: 'Usuario nao encontrado', codigo: 'nao_encontrado' });
            res.json({ usuario: usuarios.publico(u) });
        } catch (e) { tratar(res, e, 'usuarios/obter'); }
    });

    app.post('/api/usuarios', async (req, res) => {
        try { res.status(201).json(await usuarios.criar(db(), req.body || {}, ator(req))); } catch (e) { tratar(res, e, 'usuarios/criar'); }
    });

    app.put('/api/usuarios/:id', async (req, res) => {
        try { res.json({ usuario: await usuarios.atualizar(db(), req.params.id, req.body || {}, ator(req)) }); } catch (e) { tratar(res, e, 'usuarios/atualizar'); }
    });

    // A senha temporaria sai so nesta resposta (a auditoria guarda o resumo, sem ela).
    app.post('/api/usuarios/:id/resetar-senha', async (req, res) => {
        let r;
        try { r = await usuarios.resetarSenha(db(), req.params.id, ator(req)); } catch (e) { return tratar(res, e, 'usuarios/resetar'); }
        const quem = req.ator?.nome || req.ator?.id || 'desconhecido';
        try {
            await auditoria.registrar(db(), {
                usuario_id: req.ator?.id ?? null, nome: req.ator?.nome ?? null, papeis: req.ator?.papeis || [], ip: req.ip || null,
                metodo: 'POST', rota: '/api/usuarios/:id/resetar-senha', caminho: req.path, acao: 'usuarios.resetar_senha',
                alvo: { usuario: r.usuario?.id ?? req.params.id }, resultado: 'ok', status_http: 200,
                motivo: `senha resetada por ${quem}`, emergencia: Boolean(req.ator?.emergencia), legado: Boolean(req.ator?.legado),
            });
        } catch (e) { console.error('⚠️ auditoria (reset de senha):', e.message); }
        return res.json(r);
    });

    for (const [acao, fn] of [['desativar', usuarios.desativar], ['reativar', usuarios.reativar], ['revogar-sessoes', usuarios.revogarSessoes]]) {
        app.post(`/api/usuarios/:id/${acao}`, async (req, res) => {
            try { res.json({ usuario: await fn(db(), req.params.id, ator(req)) }); } catch (e) { tratar(res, e, `usuarios/${acao}`); }
        });
    }
};
