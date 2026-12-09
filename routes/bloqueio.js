// routes/bloqueio.js
// =====================================================
// Bloqueio de verdade na ficha (plano .specs/planos/bloqueio-de-verdade.md, fatia 1).
//
//   GET  /api/clientes/:contratoId/bloqueio     estado + se a funcao esta ligada
//   POST /api/clientes/:contratoId/bloqueio     bloquear   { login?, motivo? }
//   POST /api/clientes/:contratoId/desbloqueio  desbloquear { motivo? }
//   POST /api/clientes/:contratoId/bloqueio/descartar-senha  { motivo } (so em conferir/falhou)
//
// `:contratoId` e o id do contrato do SGP (o da ficha). Quem barra e a porta
// (config/permissoesRotas.js: `cliente.bloquear`, POP do contrato, intencao na
// auditoria) e o servico (flag, lista de logins de teste, transacao). Nenhuma
// resposta leva senha.
//
// Atras do requireAuth global (config/httpApp.js).
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const sgpRede = require('../services/sgpRede');
const bloqueio = require('../services/bloqueioService');
const guarda = require('../services/redeGuarda');
const popRede = require('../services/popRede');
const { temPermissao, filtroDePop, popPermitido } = require('../middleware/permissao');

const ID_CONTRATO = /^[A-Za-z0-9_.-]{1,64}$/;
const NAO_ENCONTRADO = { ok: false, erro: 'Nao encontrado', codigo: 'nao_encontrado' };

function responderRecusa(res, e, rotulo) {
    if (e instanceof bloqueio.Recusa) {
        return res.status(e.status).json({ ok: false, erro: e.message, codigo: e.codigo, ...e.extra });
    }
    return falhou(res, e, rotulo, { ok: false });
}

const quem = (req) => ({ id: req.ator?.id ?? null, nome: req.ator?.nome || req.ator?.id || null });

module.exports = function setupBloqueioRoutes(app, ctx) {
    const db = () => ctx.db;

    app.get('/api/clientes/:contratoId/bloqueio', async (req, res) => {
        res.set('Cache-Control', 'no-store, max-age=0');
        try {
            const { contratoId } = req.params;
            if (!ID_CONTRATO.test(String(contratoId))) return res.status(404).json(NAO_ENCONTRADO);
            const s = bloqueio.situacao();
            const copia = await sgpRede.contratoDaCopia(db(), contratoId);
            // POP restrito: so contrato de um POP do acesso (fora = 404, nao revela).
            const popContrato = copia?.popId ? await popRede.popPorId(db(), copia.popId) : null;
            if (filtroDePop(req) !== null && !(popContrato && popPermitido(req, popContrato))) return res.status(404).json(NAO_ENCONTRADO);
            const doc = await bloqueio.ler(db(), contratoId);
            const lista = bloqueio.soLogins();
            // Permissao E POP: com POP restrito, so o POP do contrato (da copia) vale.
            let podeBloquear = false;
            try { podeBloquear = Boolean(req.acesso && temPermissao(req.acesso, 'cliente.bloquear')); } catch (_) { podeBloquear = false; }
            if (podeBloquear && filtroDePop(req) !== null) podeBloquear = Boolean(popContrato && popPermitido(req, popContrato));
            return res.json({
                ok: true,
                ligado: s.ligado,
                motivo_desligado: s.motivo,
                // Desbloquear nao depende da flag nem da lista de teste: so chave + SGP.
                desbloqueio_disponivel: bloqueio.podeDesbloquear().ok,
                pode_bloquear: podeBloquear,
                restrito_a_teste: lista.length > 0,
                logins: (copia?.logins || []).map((l) => ({ login: l, liberado: bloqueio.loginPermitido(l) })),
                bloqueio: bloqueio.publico(doc),
            });
        } catch (e) {
            return falhou(res, e, 'bloqueio/estado', { ok: false });
        }
    });

    app.post('/api/clientes/:contratoId/bloqueio', async (req, res) => {
        try {
            const { contratoId } = req.params;
            if (!guarda.ehPessoa(req)) return res.status(403).json(guarda.recusa('pessoa_obrigatoria').corpo);
            const copia = await sgpRede.contratoDaCopia(db(), contratoId);
            if (!copia) return res.status(404).json(NAO_ENCONTRADO);
            const pedido = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
            let login = null;
            if (pedido) {
                login = sgpRede.loginDoContrato(copia, pedido);
                if (!login) return res.status(404).json({ ok: false, erro: 'Este login nao e deste contrato', codigo: 'login_fora_do_contrato' });
            } else if (copia.logins.length === 1) {
                login = copia.logins[0];
            } else {
                return res.status(400).json({
                    ok: false, codigo: copia.logins.length ? 'login_obrigatorio' : 'sem_login',
                    erro: copia.logins.length ? 'Este contrato tem mais de um login: escolha qual bloquear' : 'Este contrato nao tem login PPPoE',
                });
            }
            const motivo = typeof req.body?.motivo === 'string' && req.body.motivo.trim() ? req.body.motivo.trim().slice(0, 200) : null;
            const r = await bloqueio.bloquear(db(), { contratoId: copia.contratoId, login, nome: copia.nome, motivo, origem: 'painel', quem: quem(req) });
            try { ctx.sseService?.notificar?.('clientes'); } catch (_) { /* aviso nunca derruba */ }
            return res.json(r);
        } catch (e) {
            return responderRecusa(res, e, 'bloqueio/bloquear');
        }
    });

    app.post('/api/clientes/:contratoId/desbloqueio', async (req, res) => {
        try {
            const { contratoId } = req.params;
            if (!guarda.ehPessoa(req)) return res.status(403).json(guarda.recusa('pessoa_obrigatoria').corpo);
            if (!ID_CONTRATO.test(String(contratoId))) return res.status(404).json(NAO_ENCONTRADO);
            const r = await bloqueio.desbloquear(db(), { contratoId: String(contratoId), motivo: 'manual', quem: quem(req) });
            try { ctx.sseService?.notificar?.('clientes'); } catch (_) { /* aviso nunca derruba */ }
            return res.json(r);
        } catch (e) {
            return responderRecusa(res, e, 'bloqueio/desbloquear');
        }
    });

    // Acao explicita (auditada pela porta e pelo servico): a senha original
    // guardada deixa de existir. So em 'conferir' ou 'falhou'.
    app.post('/api/clientes/:contratoId/bloqueio/descartar-senha', async (req, res) => {
        try {
            const { contratoId } = req.params;
            if (!guarda.ehPessoa(req)) return res.status(403).json(guarda.recusa('pessoa_obrigatoria').corpo);
            if (!ID_CONTRATO.test(String(contratoId))) return res.status(404).json(NAO_ENCONTRADO);
            const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
            if (motivo.length < 3) return res.status(400).json({ ok: false, codigo: 'motivo_obrigatorio', erro: 'Escreva o motivo (3 a 200 letras).' });
            const r = await bloqueio.descartarSenha(db(), { contratoId: String(contratoId), motivo: motivo.slice(0, 200), quem: quem(req) });
            try { ctx.sseService?.notificar?.('clientes'); } catch (_) { /* aviso nunca derruba */ }
            return res.json(r);
        } catch (e) {
            return responderRecusa(res, e, 'bloqueio/descartar');
        }
    });
};
