// services/iaWhatsapp/painel.js
// =====================================================
// O MESMO assistente de IA (somente leitura), no chat do painel.
// Plano: .specs/planos/ia-whatsapp.md (leitura) + inventario F-37 do painel.
//
// - Nasce DESLIGADO: so liga com IA_PAINEL_ENABLED=true E ANTHROPIC_API_KEY.
// - Reaproveita agente + ferramentas + teto de custo GLOBAL do WhatsApp
//   (config/ia_custo): o painel e o zap gastam do mesmo balde de US$.
// - Teto extra por pessoa/dia (IA_PAINEL_TETO_USUARIO_DIA_USD, padrao 3) em
//   `ia_uso_painel/<usuario>_<AAAA-MM-DD>` (dia em BRT).
// - Historico curto por pessoa, so em memoria: 12 mensagens, expira 15 min parado.
// - Uma pergunta por vez por pessoa (fila), como no zap.
// - Cada pergunta vai para `ia_logs` com canal 'painel'.
// - Acoes com confirmacao (issue #20, IA_ACOES_ENABLED, ver acoes.js): quem tem
//   `ia.agir` recebe as ferramentas de proposta; a resposta ganha `acao_pendente`
//   ({ id, resumo, expira_em } ou null). Confirmar/cancelar e outra rota, sem modelo.
// =====================================================
'use strict';

const { criarCusto } = require('./custo');
const { criarFerramentas } = require('./ferramentas');
const { criarAgente, criarClienteSdk, SYSTEM_PROMPT_PAINEL, MSG_INDISPONIVEL } = require('./agente');
const { neutralizar, INTRO_PROPOSTA } = require('./acoes');

const TTL_MS = 15 * 60 * 1000;
const MAX_MENSAGENS_HISTORICO = 12;
const MAX_CHARS_MENSAGEM = 2000;
const MAX_CHARS_PERGUNTA = 2000;
const TETO_USUARIO_DIA_PADRAO = 3;
const COLECAO_USO = 'ia_uso_painel';
// O painel espera ate 90 s; o SDK desiste antes (75 s, 1 nova tentativa) para a
// resposta de erro chegar ao navegador. O WhatsApp segue com o padrao do SDK.
const SDK_PAINEL = Object.freeze({ timeout: 75_000, maxRetries: 1 });

const MOTIVOS = Object.freeze({
    flag_desligada: 'Assistente desligado — falta configurar no servidor (IA_PAINEL_ENABLED).',
    sem_chave: 'Assistente desligado — falta configurar no servidor (chave da API).',
    teto_custo: 'Assistente desligado: o teto de gasto da IA foi atingido. Os administradores já foram avisados.',
    erro_estado: 'Não foi possível conferir o estado do assistente agora.',
});

function habilitadaPainel(env = process.env) {
    return String(env.IA_PAINEL_ENABLED || '').trim().toLowerCase() === 'true';
}

function temChave(env = process.env) {
    return Boolean(String(env.ANTHROPIC_API_KEY || '').trim());
}

function tetoUsuarioDia(env = process.env) {
    const n = Number(env.IA_PAINEL_TETO_USUARIO_DIA_USD);
    return Number.isFinite(n) && n > 0 ? n : TETO_USUARIO_DIA_PADRAO;
}

const diaBrt = (ms) => new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
const idSeguro = (v) => String(v ?? 'anonimo').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100) || 'anonimo';

class ErroIa extends Error {
    constructor(status, codigo, mensagem, extra = {}) {
        super(mensagem);
        this.name = 'ErroIa';
        this.status = status;
        this.codigo = codigo;
        this.extra = extra;
    }
}

/**
 * @param {object} deps
 * @param {object} deps.db
 * @param {Function} [deps.alertar]  (evento, texto) => Promise
 * @param {object} [deps.env]
 * @param {object} [deps.agente]  injetavel nos testes ({ responder })
 * @param {object} [deps.custo]   injetavel nos testes ({ liberada, registrar })
 * @param {object} [deps.ferramentas]  instancia compartilhada com o WhatsApp (cache unico)
 * @param {Function} [deps.agora]
 * @param {object} [deps.acoes]  acoes.js (criarAcoes), instancia compartilhada com o WhatsApp
 */
function criarIaPainel({ db, alertar, env = process.env, agente = null, custo = null, ferramentas = null, sgp = null, olt = null, agora = () => Date.now(), acoes = null }) {
    const cst = custo || criarCusto({ db, alertar, env });
    let agenteReal = agente;
    const historicos = new Map();   // usuario -> { mensagens, expira }
    const filas = new Map();

    function obterAgente() {
        if (!agenteReal) {
            agenteReal = criarAgente({
                client: criarClienteSdk(env, SDK_PAINEL),
                ferramentas: ferramentas || criarFerramentas({ db, sgp: sgp || require('../sgpService'), olt: olt || require('../oltHuawei') }),
                custo: cst,
                system: SYSTEM_PROMPT_PAINEL,
            });
        }
        return agenteReal;
    }

    /** { ligada, motivo, mensagem } — motivo null quando ligada. */
    async function estado() {
        if (!habilitadaPainel(env)) return { ligada: false, motivo: 'flag_desligada', mensagem: MOTIVOS.flag_desligada };
        if (!temChave(env)) return { ligada: false, motivo: 'sem_chave', mensagem: MOTIVOS.sem_chave };
        try {
            if (!(await cst.liberada())) return { ligada: false, motivo: 'teto_custo', mensagem: MOTIVOS.teto_custo };
        } catch (e) {
            console.error('⚠️ IA painel: falha ao ler o teto:', e?.message || e);
            return { ligada: false, motivo: 'erro_estado', mensagem: MOTIVOS.erro_estado };
        }
        return { ligada: true, motivo: null, mensagem: null };
    }

    function historico(usuarioId) {
        const h = historicos.get(usuarioId);
        if (!h || h.expira <= agora()) {
            historicos.delete(usuarioId);
            return [];
        }
        return [...h.mensagens];
    }

    function guardarTurno(usuarioId, pergunta, resposta) {
        const mensagens = historico(usuarioId);
        mensagens.push({ role: 'user', content: String(pergunta).slice(0, MAX_CHARS_MENSAGEM) });
        mensagens.push({ role: 'assistant', content: String(resposta).slice(0, MAX_CHARS_MENSAGEM) });
        while (mensagens.length > MAX_MENSAGENS_HISTORICO) mensagens.splice(0, 2);
        historicos.set(usuarioId, { mensagens, expira: agora() + TTL_MS });
    }

    const refUso = (usuarioId) => db.collection(COLECAO_USO).doc(`${usuarioId}_${diaBrt(agora())}`);

    async function lerUso(usuarioId) {
        const snap = await refUso(usuarioId).get();
        return snap.exists ? (snap.data() || {}) : {};
    }

    async function somarUso(usuarioId, usd) {
        // Serializado pela fila por pessoa: ler e gravar nao corre com outra pergunta dela.
        // Falhar aqui nao derruba a resposta (o custo global ja foi somado pelo agente).
        try {
            await somarUsoBruto(usuarioId, usd);
        } catch (e) {
            console.error('⚠️ IA painel: falha ao somar o uso do dia:', e?.message || e);
        }
    }

    async function somarUsoBruto(usuarioId, usd) {
        const d = await lerUso(usuarioId);
        await refUso(usuarioId).set({
            usuario_id: usuarioId,
            dia: diaBrt(agora()),
            gasto_usd: (Number(d.gasto_usd) || 0) + (Number(usd) || 0),
            perguntas: (Number(d.perguntas) || 0) + 1,
            atualizado_em: new Date(agora()).toISOString(),
        }, { merge: true });
    }

    async function auditar(doc) {
        try {
            await db.collection('ia_logs').add({ ...doc, em: new Date(agora()).toISOString() });
        } catch (e) {
            console.error('⚠️ IA painel: falha ao gravar ia_logs:', e?.message || e);
        }
    }

    const desistiu = () => new ErroIa(499, 'cancelado', 'A pessoa fechou a conexao antes da vez dela.');

    async function processar({ usuario, texto, cancelado, acesso }) {
        // Pedido que esperou na fila e cujo navegador ja desconectou: nao gasta API.
        if (cancelado()) throw desistiu();
        const st = await estado();
        if (!st.ligada) throw new ErroIa(503, 'ia_desligada', st.mensagem, { motivo: st.motivo });

        const teto = tetoUsuarioDia(env);
        const uso = await lerUso(usuario.id);
        if ((Number(uso.gasto_usd) || 0) >= teto) {
            throw new ErroIa(429, 'ia_teto_usuario', `Você chegou ao limite de uso do assistente hoje (US$ ${teto}). Amanhã libera de novo.`);
        }

        if (cancelado()) throw desistiu();
        // O acesso de quem pergunta vai ate as ferramentas: o escopo de POP e o da rota.
        const hist = historico(usuario.id);
        const comAcoes = Boolean(acoes && acoes.habilitadas());
        // Pergunta nova = o cartao anterior deixa de valer (confirmar e so pelo botao,
        // e so para o que acabou de ser mostrado).
        if (comAcoes && usuario.idReal) await acoes.cancelarPendentesDe(usuario.idReal, 'nova_mensagem');
        const pacote = comAcoes ? acoes.paraAgente({
            pessoa: usuario.idReal ? { id: usuario.idReal, nome: usuario.nome, acesso } : null,
            canal: 'painel', textoAtual: texto, anteriores: hist.filter((m) => m.role === 'user').map((m) => m.content),
        }) : null;
        const r = await obterAgente().responder({ texto, historico: hist, contexto: { acesso }, ...(pacote ? { acoes: pacote.acoes } : {}) });
        const acao = pacote?.turno.acao || null;
        // Turno com proposta: frase fixa (o cartao mostra o resumo do codigo); sem: texto filtrado.
        if (comAcoes) r.texto = acao ? INTRO_PROPOSTA : neutralizar(r.texto);
        await somarUso(usuario.id, r.usd);
        await auditar({
            canal: 'painel',
            usuario_id: usuario.id,
            usuario_nome: usuario.nome || null,
            pergunta: texto.slice(0, 1000),
            ferramentas: r.ferramentas,
            resposta: String(r.texto).slice(0, 2000),
            custo_usd: r.usd,
            tokens: r.usage,
            passos: r.passos,
            ...(r.erro ? { erro: r.erro } : {}),
            ...(acao ? { acao_id: acao.id } : {}),
        });

        if (r.bloqueada) throw new ErroIa(503, 'ia_desligada', MOTIVOS.teto_custo, { motivo: 'teto_custo' });
        if (r.erro) throw new ErroIa(502, 'ia_indisponivel', MSG_INDISPONIVEL);

        // A memoria guarda o resumo do CODIGO junto, para o modelo saber o que ficou pendente.
        guardarTurno(usuario.id, texto, acao ? `${r.texto}\n[Acao pendente ${acao.id}: ${acao.resumo}]` : r.texto);
        return {
            ok: true,
            resposta: r.texto,
            ferramentas: (r.ferramentas || []).map((f) => f.nome),
            // So com a flag ligada: desligada, a resposta e identica a de antes.
            ...(comAcoes ? { acao_pendente: acao ? { id: acao.id, resumo: acao.resumo, expira_em: acao.expira_em } : null } : {}),
        };
    }

    /**
     * Uma pergunta do painel. Lanca ErroIa (status/codigo) nos casos esperados.
     * @param {{ usuario: { id:string, nome?:string }, texto: string, cancelado?: () => boolean }} p
     *   `cancelado`: o cliente HTTP ja foi embora (a rota liga no 'close' da resposta).
     *   `acesso`: o `req.acesso` da porta de permissao (escopo de POP/dinheiro das ferramentas).
     *   Sem ele, as ferramentas do painel nao enxergam nada.
     */
    async function chat({ usuario, texto, cancelado = () => false, acesso = null }) {
        const t = typeof texto === 'string' ? texto.trim() : '';
        if (!t) throw new ErroIa(400, 'requisicao_invalida', 'Escreva a pergunta.');
        if (t.length > MAX_CHARS_PERGUNTA) throw new ErroIa(400, 'requisicao_invalida', `Pergunta longa demais (máximo ${MAX_CHARS_PERGUNTA} caracteres).`);
        const u = {
            id: idSeguro(usuario?.id), nome: usuario?.nome || null,
            // id de verdade (o do token): dono da acao proposta, conferido na confirmacao.
            idReal: typeof usuario?.id === 'string' && usuario.id ? usuario.id : null,
        };

        const anterior = filas.get(u.id) || Promise.resolve();
        const atual = anterior.catch(() => {}).then(() => processar({ usuario: u, texto: t, cancelado, acesso }));
        filas.set(u.id, atual);
        try {
            return await atual;
        } finally {
            if (filas.get(u.id) === atual) filas.delete(u.id);
        }
    }

    return { chat, estado, _historico: historico };
}

module.exports = {
    criarIaPainel, habilitadaPainel, temChave, tetoUsuarioDia, ErroIa, SDK_PAINEL,
    TTL_MS, MAX_MENSAGENS_HISTORICO, MAX_CHARS_PERGUNTA, COLECAO_USO,
};
