// routes/ia.js
// =====================================================
// Chat do assistente de IA no painel (SOMENTE LEITURA).
// Plano: .specs/planos/ia-whatsapp.md (leitura) + F-37 do painel.
//
//   GET  /api/ia/estado  -> { ok, ligada, motivo, mensagem }
//   POST /api/ia/chat    { texto } -> { ok, resposta, ferramentas[, acao_pendente] }
//   POST /api/ia/acoes/:id/confirmar  -> executa a acao proposta (issue #20), SEM modelo
//   POST /api/ia/acoes/:id/cancelar   -> cancela a acao proposta, SEM modelo
//
// Permissao `ia.usar` (config/papeis.js), so dono/administrador e nunca avulsa
// (soAcessoTotal). Defesa em profundidade: as ferramentas de cliente (consultarCliente
// e cia.) leem TODOS os POPs e valores, entao aqui ainda leva 403 quem tem POP
// restrito ou nao ve dinheiro. As ferramentas do painel (issue #13) recebem o
// `req.acesso` e aplicam o mesmo escopo de POP das rotas que reusam.
// Desligado por padrao: sem IA_PAINEL_ENABLED=true ou sem ANTHROPIC_API_KEY o
// chat responde 503 `ia_desligada` sem chamar a API.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const escopo = require('../middleware/permissao');
const { criarIaPainel } = require('../services/iaWhatsapp/painel');

// `opcoes.servico` e `opcoes.acoes` sao so para teste (o ctx das rotas e um Proxy nos testes de porta).
module.exports = function setupRotasIa(app, ctx = {}, opcoes = {}) {
    const obterDb = () => ctx.db || require('../config/firebase').db;
    // Ferramentas compartilhadas com a IA do WhatsApp (index.js -> ctx.iaFerramentas):
    // um cache so do indice de clientes. Sem elas (testes), o servico cria as suas.
    const ferramentasDoCtx = () => {
        const f = ctx.iaFerramentas;
        return f && Array.isArray(f.definicoes) && typeof f.executar === 'function' ? f : null;
    };
    // Acoes da IA (issue #20): instancia unica com o WhatsApp (index.js -> ctx.iaAcoes).
    const acoesDoCtx = () => {
        const a = opcoes.acoes || ctx.iaAcoes;
        // Marca de verdade (o ctx dos testes de porta e um Proxy que "tem" tudo).
        return a && a.tipo === 'iaAcoes' ? a : null;
    };
    let servico = null;
    const obterServico = () => {
        if (!servico) {
            servico = opcoes.servico || criarIaPainel({
                db: obterDb(),
                ferramentas: ferramentasDoCtx(),
                acoes: acoesDoCtx(),
                alertar: (evento, texto) => require('../services/alertaService').notificar(evento, texto),
            });
        }
        return servico;
    };

    // POP restrito: 403 pop_restrito. Sem financeiro.ver: 403 sem_permissao.
    const barrar = (req, res) => {
        if (escopo.negarSeRestrito(req, res)) return true;
        if (!escopo.podeVerDinheiro(req)) {
            res.locals.negado = 'sem_permissao';
            res.status(403).json({ ok: false, erro: 'O assistente mostra valores e seu acesso não inclui o financeiro', codigo: 'sem_permissao' });
            return true;
        }
        return false;
    };

    app.get('/api/ia/estado', async (req, res) => {
        if (barrar(req, res)) return undefined;
        try {
            return res.json({ ok: true, ...(await obterServico().estado()) });
        } catch (e) {
            return falhou(res, e, 'ia estado', { ok: false });
        }
    });

    app.post('/api/ia/chat', async (req, res) => {
        if (barrar(req, res)) return undefined;
        // Navegador foi embora (fechou a aba, caiu a rede) antes da resposta: o
        // pedido que ainda espera na fila e descartado. Escuta o 'close' da RESPOSTA:
        // no Node atual o 'close' do req dispara ao terminar de ler o corpo, nao
        // quando o cliente desconecta.
        let foiEmbora = false;
        res.on('close', () => { if (!res.writableEnded) foiEmbora = true; });
        try {
            const ator = req.ator || {};
            const r = await obterServico().chat({
                usuario: { id: ator.id, nome: ator.nome }, texto: req.body?.texto, cancelado: () => foiEmbora, acesso: req.acesso,
            });
            if (foiEmbora) return undefined;
            return res.json(r);
        } catch (e) {
            if (foiEmbora) return undefined;
            if (e && e.name === 'ErroIa') {
                return res.status(e.status).json({ ok: false, erro: e.message, codigo: e.codigo, ...e.extra });
            }
            return falhou(res, e, 'ia chat', { ok: false });
        }
    });

    // ── acoes com confirmacao (issue #20) ──
    // Rota sem modelo: confere dono, validade e hash, marca 'confirmada' numa
    // transacao e executa pela rota do botao (mesma porta, origem 'ia'). A
    // execucao recusada pela porta volta com o MESMO status (403 sem permissao,
    // 403 precisa_permissao do limite...), menos 401/5xx/sem resposta = 502
    // (401 aqui nao e sessao do painel vencida e nao pode deslogar ninguem).
    const statusDaExecucao = (s) => (s === 0 || s === 401 || s >= 500 ? 502 : s);

    async function acaoRota(req, res, fazer) {
        if (barrar(req, res)) return undefined;
        const acoes = acoesDoCtx();
        if (!acoes || !acoes.habilitadas()) {
            return res.status(503).json({ ok: false, erro: 'Ações pela IA desligadas no servidor (IA_ACOES_ENABLED).', codigo: 'ia_acoes_desligada' });
        }
        const ator = req.ator || {};
        try {
            const r = await fazer(acoes, { id: String(req.params.id), pessoa: { id: ator.id, nome: ator.nome, acesso: req.acesso }, canal: 'painel' });
            if (r.ok) return res.json({ ok: true, mensagem: r.mensagem, acao: r.acao });
            const corpo = r.execucao?.corpo && typeof r.execucao.corpo === 'object' ? r.execucao.corpo : {};
            return res.status(statusDaExecucao(r.execucao?.status ?? 0)).json({
                ok: false, erro: r.mensagem, codigo: corpo.codigo || 'execucao_falhou', acao: r.acao,
                ...(corpo.permissao ? { permissao: corpo.permissao } : {}), ...(corpo.limite ? { limite: corpo.limite } : {}),
            });
        } catch (e) {
            if (e && e.name === 'ErroAcao') return res.status(e.status).json({ ok: false, erro: e.message, codigo: e.codigo });
            return falhou(res, e, 'ia acao', { ok: false });
        }
    }

    app.post('/api/ia/acoes/:id/confirmar', (req, res) => acaoRota(req, res, (a, p) => a.confirmar(p)));
    app.post('/api/ia/acoes/:id/cancelar', (req, res) => acaoRota(req, res, (a, p) => a.cancelar(p)));
};
