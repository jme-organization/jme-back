// services/iaWhatsapp/executorAcoes.js
// =====================================================
// Executa uma acao CONFIRMADA da IA pela MESMA rota do botao do painel (issue #20).
//
// Por que uma chamada HTTP interna e nao o handler direto: a porta de permissao
// (config/httpApp.js -> carregarUsuario, exigirPermissao, auditarEscrita) e um
// encadeamento de middlewares com limite, pedido de permissao, intencao/resultado
// de dinheiro, captura de antes/depois e POP. Chamar o handler ou um servico direto
// exigiria remontar tudo isso fora do Express = um segundo caminho de dinheiro.
// Pela rota de verdade, permissao, limite (dias de baixa retroativa), auditoria,
// baixa no SGP em segundo plano e SSE sao exatamente os do clique.
//
// O token: um JWT de pessoa COMUM (mesmo segredo, mesmo `v` do usuario, entao o
// carregarUsuario confere ativo/versao e resolve o acesso ATUAL dela), com duas
// amarras que o middleware/auth.js exige (tokenIaAceito):
//   - `ia_acao` + `ia_rota` ("POST /api/..."): so vale nessa rota, uma vez (jti);
//   - vale 60 s e so chega de 127.0.0.1/::1 sem cabecalho de proxy.
// O valor da baixa nunca vai no corpo: a rota tira do contrato, como no botao.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const VALIDADE_S = 60;
const TIMEOUT_MS = 45_000;   // a baixa da Efi espera a Efi (o painel da 45 s)
// Cobranca: ate 15 s (numero) + 9 s (digitacao) + 30 s (envio), duas mensagens e 3 s entre elas.
const TIMEOUT_COBRAR_MS = 120_000;

const enc = encodeURIComponent;

/** tipo + parametros -> { metodo, caminho, corpo }. So rotas do painel, so campos fixos. */
function montarPedido(acao) {
    const p = acao.parametros || {};
    if (acao.tipo === 'baixa') {
        // Mesmo formato do botao (PainelDatas): ref 'MM/AAAA' codificado, so a forma no corpo.
        return {
            metodo: 'POST',
            caminho: `/api/clientes/${enc(p.cliente_id)}/historico/${enc(p.ref)}/pagar`,
            corpo: { forma_pagamento: p.forma_pagamento },
        };
    }
    if (acao.tipo === 'promessa') {
        // Mesmo corpo do ModalEditarCliente: cliente_id explicito (nunca casar pelo nome).
        return {
            metodo: 'POST',
            caminho: '/api/promessas',
            corpo: { cliente_id: p.cliente_id, nome: p.cliente_nome || null, numero: p.numero || null, data_promessa: p.data },
        };
    }
    if (acao.tipo === 'ocorrencia') {
        // `chave` da acao: repetir o pedido nunca abre uma segunda ocorrencia.
        return {
            metodo: 'POST',
            caminho: '/api/atendimento/ocorrencias',
            corpo: {
                chave: `ia-${acao.id}`, contrato_id: p.contrato_id, tipo: p.tipo, descricao: p.descricao,
                ...(p.origem ? { origem: p.origem } : {}),
            },
        };
    }
    if (acao.tipo === 'gerarOs') {
        // Mesmo corpo do botao "Gerar OS": `chave` da acao (repetir nunca gera outra OS).
        return {
            metodo: 'POST',
            caminho: `/api/atendimento/ocorrencias/${enc(p.ocorrencia_id)}/os`,
            corpo: {
                chave: `ia-${acao.id}`, motivo: p.motivo,
                ...(p.tecnico_id ? { tecnico_id: p.tecnico_id } : {}),
                ...(p.data ? { data: p.data, janela: p.janela, ...(p.janela === 'horario' ? { hora: p.hora } : {}) } : {}),
            },
        };
    }
    if (acao.tipo === 'cobrarAgora') {
        // Mesmo corpo do botao "Cobrar agora" (offset dele) + o hash do texto mostrado:
        // se o texto mudou desde o resumo, a rota responde 409 e nada sai.
        return {
            metodo: 'POST',
            caminho: `/api/clientes/${enc(p.cliente_id)}/cobrar-individual`,
            // `chave` da acao: a rota reserva em log_cobrancas antes de enviar (repetir nunca cobra duas vezes).
            corpo: { chave: `ia-${acao.id}`, offset: p.offset ?? 0, texto_hash: p.texto_hash },
        };
    }
    throw new Error(`tipo de acao desconhecido: ${acao.tipo}`);
}

/**
 * @param {object} deps
 * @param {object} deps.db
 * @param {string|Function} deps.baseUrl  'http://127.0.0.1:<PORT>' (ou funcao que devolve)
 * @param {Function} [deps.segredo]  () => segredo do JWT (padrao: o do middleware/auth)
 * @param {Function} [deps.fetch]
 */
function criarExecutor({ db, baseUrl, segredo = () => require('../../middleware/auth').segredoJwt(), fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS }) {
    const base = () => String(typeof baseUrl === 'function' ? baseUrl() : baseUrl).replace(/\/+$/, '');

    /** Devolve { status, corpo, pedido }. status 0 = sem resposta (a acao PODE ter rodado). */
    async function executar(acao) {
        const pedido = montarPedido(acao);
        const usuarios = require('../usuarios');
        // Leitura fresca: o token leva o `v` de agora (sessao revogada = 401 na porta).
        const u = await usuarios.obter(db, acao.usuario_id, { semCache: true });
        if (!u || u.ativo === false) {
            return { status: 403, corpo: { ok: false, codigo: 'usuario_inativo', erro: 'Usuario inativo ou removido' }, pedido };
        }
        const chave = segredo();
        if (!chave) return { status: 503, corpo: { ok: false, codigo: 'sem_segredo', erro: 'Autenticacao ainda inicializando' }, pedido };
        const token = jwt.sign({
            tipo: 'pessoa', sub: u.id, nome: u.nome || u.id, papeis: u.papeis || [], pops: u.pops || [], v: u.versao_token ?? 1,
            ia_acao: String(acao.id), ia_rota: `${pedido.metodo} ${pedido.caminho}`,
        }, chave, { algorithm: 'HS256', expiresIn: VALIDADE_S, jwtid: crypto.randomUUID() });

        let resp;
        try {
            resp = await fetch(`${base()}${pedido.caminho}`, {
                method: pedido.metodo,
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify(pedido.corpo),
                signal: AbortSignal.timeout(acao.tipo === 'cobrarAgora' ? Math.max(timeoutMs, TIMEOUT_COBRAR_MS) : timeoutMs),
            });
        } catch (e) {
            return { status: 0, corpo: { ok: false, codigo: 'sem_resposta', erro: e?.name === 'TimeoutError' ? 'tempo esgotado' : 'falha de conexao interna' }, pedido };
        }
        let corpo = null;
        try { corpo = await resp.json(); } catch (_) { corpo = null; }
        return { status: resp.status, corpo, pedido };
    }

    return { executar };
}

module.exports = { criarExecutor, montarPedido, VALIDADE_S };
