// services/iaWhatsapp/index.js
// =====================================================
// IA assistente no WhatsApp (somente leitura). Plano: .specs/planos/ia-whatsapp.md
//
// Entrada unica: `tratar(msg)`, chamada pelo listener de 'mensagem' do index.js
// DEPOIS de disparar a gravacao do atendimento (a IA e aditiva: nao muda o que
// ja existia).
//
// - Nasce DESLIGADA: so liga com IA_WHATSAPP_ENABLED=true.
// - So responde numero do ADMIN_PHONE. Qualquer outro e ignorado, sem resposta.
// - `!bot` abre a sessao (15 min), `!sair` fecha. Com sessao aberta, cada texto
//   do admin vai pro agente.
// - `tratar` NUNCA rejeita (rejeicao sem tratamento derruba o processo no Node 22).
// - Acoes com confirmacao (issue #20, IA_ACOES_ENABLED, ver acoes.js): o numero
//   tem que bater com o `telefone` de um usuario ativo; a permissao e a dele.
//   "SIM"/"confirmo" (ou "nao"/"cancela") EXATO, com pendente dele, e tratado
//   AQUI, antes do modelo: o modelo nunca decide que houve confirmacao.
//   O SIM so vale para a acao mostrada na mensagem IMEDIATAMENTE anterior do bot
//   (`acao_mostrada` na sessao) e pedida pelo WhatsApp; qualquer outra mensagem
//   da pessoa cancela as pendentes dela antes de ir ao modelo.
// =====================================================
'use strict';

const { carregarChaves, chaveInterna } = require('../numerosInternos');
const { criarSessoes } = require('./sessao');
const { criarCusto } = require('./custo');
const { criarFerramentas } = require('./ferramentas');
const { criarAgente, criarClienteSdk } = require('./agente');
const { resolverAcesso } = require('../../config/papeis');
const { norm } = require('./evidencia');
const { neutralizar, MARCA, INTRO_PROPOSTA } = require('./acoes');

// So numero do ADMIN_PHONE chega no agente: acesso total, como o administrador
// no painel (todos os POPs, valores). Escopo das ferramentas do painel.
const ACESSO_ADMIN = resolverAcesso({ papeis: ['administrador'] });

const LIMITE_RESPOSTA = 3500;
const SIM = new Set(['sim', 'confirmo']);
const NAO = new Set(['nao', 'cancela', 'cancelar']);

/** "Sim!" -> 'sim'; "sim, mas muda pra dezembro" fica como esta (vai pro agente). */
const respostaCurta = (t) => norm(t).trim().replace(/[\s.!]+$/, '');

function habilitada(env = process.env) {
    return String(env.IA_WHATSAPP_ENABLED || '').trim().toLowerCase() === 'true';
}

/** O numero esta em ADMIN_PHONE? (EQUIPE_PHONE nao conta.) */
function ehAdmin(numero, env = process.env) {
    const chave = chaveInterna(numero);
    return Boolean(chave) && carregarChaves({ ADMIN_PHONE: env.ADMIN_PHONE }).has(chave);
}

/**
 * @param {object} deps
 * @param {object} deps.db        Firestore
 * @param {(jid:string, texto:string)=>Promise} deps.enviar  envio pelo WhatsApp (com comTimeout)
 * @param {Function} [deps.alertar]  (evento, texto) => Promise — alertaService.notificar
 * @param {object} [deps.env]
 * @param {object} [deps.agente]     injetavel nos testes
 * @param {object} [deps.sessoes]    injetavel nos testes
 * @param {object} [deps.ferramentas]  instancia compartilhada com o painel (cache unico)
 * @param {object} [deps.acoes]  acoes.js (criarAcoes), instancia compartilhada com o painel
 */
function criarIaWhatsapp({ db, enviar, alertar, env = process.env, agente = null, sessoes = null, sgp = null, olt = null, ferramentas = null, acoes = null }) {
    const sess = sessoes || criarSessoes({ db });
    const custo = criarCusto({ db, alertar, env });
    let agenteReal = agente;
    const filas = new Map();   // uma conversa por vez, por admin

    function obterAgente() {
        if (!agenteReal) {
            agenteReal = criarAgente({
                client: criarClienteSdk(env),
                // Instancia unica com o painel (index.js), para um cache so do indice de clientes.
                ferramentas: ferramentas || criarFerramentas({ db, sgp: sgp || require('../sgpService'), olt: olt || require('../oltHuawei') }),
                custo,
            });
        }
        return agenteReal;
    }

    async function responder(jid, texto) {
        await enviar(jid, String(texto).slice(0, LIMITE_RESPOSTA));
    }

    async function auditar(doc) {
        try {
            await db.collection('ia_logs').add({ ...doc, em: new Date().toISOString() });
        } catch (e) {
            console.error('⚠️ IA: falha ao gravar ia_logs:', e?.message || e);
        }
    }

    async function processar(msg) {
        const texto = String(msg.texto || '').trim();
        const comando = texto.toLowerCase();

        if (comando === '!sair') {
            await sess.fechar(msg.numero);
            await responder(msg.jid, 'Sessao da IA encerrada.');
            return true;
        }
        if (comando === '!bot') {
            await sess.abrir(msg.numero);
            await responder(msg.jid, 'IA da JME aberta por 15 minutos (so consulta). Pergunte o que precisar. Para fechar: !sair');
            return true;
        }
        if (!(await sess.ativa(msg.numero))) return false;

        await sess.renovar(msg.numero);
        const comAcoes = Boolean(acoes && acoes.habilitadas());
        const pessoa = comAcoes ? await acoes.pessoaDoTelefone(msg.numero) : null;

        if (comAcoes && pessoa) {
            const curta = respostaCurta(texto);
            if (SIM.has(curta)) {
                const mostrada = await sess.acaoMostrada(msg.numero);
                if (mostrada) return confirmarOuCancelar(msg, texto, pessoa, mostrada, true);
            } else if (NAO.has(curta)) {
                const mostrada = await sess.acaoMostrada(msg.numero);
                if (mostrada) return confirmarOuCancelar(msg, texto, pessoa, mostrada, false);
                await acoes.cancelarPendentesDe(pessoa.id, 'nao');
            } else {
                // Mudou de assunto (ou "nao, espera"): nada pendente sobrevive a outra mensagem.
                await acoes.cancelarPendentesDe(pessoa.id, 'nova_mensagem');
            }
        }

        const historico = sess.historico(msg.numero);
        const pacote = comAcoes ? acoes.paraAgente({
            pessoa, canal: 'whatsapp', numero: msg.numero, textoAtual: texto,
            anteriores: historico.filter((m) => m.role === 'user').map((m) => m.content),
        }) : null;
        const r = await obterAgente().responder({ texto, historico, contexto: { acesso: ACESSO_ADMIN }, ...(pacote ? { acoes: pacote.acoes } : {}) });
        const acao = pacote?.turno.acao || null;
        // O resumo que a pessoa confirma e o do CODIGO, com a marca fixa; do texto do
        // modelo some qualquer imitacao do bloco (e a marca, se ele a escrever).
        const sufixo = acao ? `\n\n${MARCA}\nAcao pendente: ${acao.resumo}\nConfirma? Responda SIM em ate 5 min (ou NAO para cancelar).` : '';
        // Turno com proposta: so a frase fixa + o bloco (o texto do modelo nao vai).
        let final;
        if (acao) final = `${INTRO_PROPOSTA}${sufixo}`;
        else final = (comAcoes ? neutralizar(r.texto) : String(r.texto)).slice(0, LIMITE_RESPOSTA);
        sess.guardarTurno(msg.numero, texto, final);
        // A acao so vale como "mostrada" depois que o envio deu certo.
        if (comAcoes) await sess.mostrarAcao(msg.numero, null);
        await responder(msg.jid, final);
        if (comAcoes && acao) await sess.mostrarAcao(msg.numero, acao.id);
        await auditar({
            ...(acao ? { acao_id: acao.id } : {}),
            canal: 'whatsapp',
            numero: chaveInterna(msg.numero),
            pergunta: texto.slice(0, 1000),
            ferramentas: r.ferramentas,
            resposta: String(r.texto).slice(0, 2000),
            custo_usd: r.usd,
            tokens: r.usage,
            passos: r.passos,
            ...(r.erro ? { erro: r.erro } : {}),
        });
        return true;
    }

    /** SIM/NAO com pendente da pessoa: codigo puro, sem modelo. */
    async function confirmarOuCancelar(msg, texto, pessoa, acaoId, sim) {
        // A acao mostrada vale UMA resposta: SIM ou NAO, ela sai da sessao.
        await sess.mostrarAcao(msg.numero, null);
        const pend = { id: acaoId };
        let resposta;
        try {
            const r = sim
                ? await acoes.confirmar({ id: pend.id, pessoa, canal: 'whatsapp' })
                : await acoes.cancelar({ id: pend.id, pessoa, canal: 'whatsapp' });
            resposta = r.mensagem;
        } catch (e) {
            if (e?.name !== 'ErroAcao') throw e;
            resposta = e.message;
        }
        sess.guardarTurno(msg.numero, texto, resposta);
        await responder(msg.jid, resposta);
        await auditar({
            canal: 'whatsapp', numero: chaveInterna(msg.numero), usuario_id: pessoa.id, acao_id: pend.id,
            confirmacao: sim ? 'sim' : 'nao', pergunta: texto.slice(0, 100), resposta: String(resposta).slice(0, 500),
        });
        return true;
    }

    /** Devolve true se a mensagem foi da IA. Nunca lanca. */
    async function tratar(msg) {
        try {
            if (!habilitada(env)) return false;
            if (!msg || msg.tipo !== 'texto' || !String(msg.texto || '').trim()) return false;
            if (msg.ehLid || !ehAdmin(msg.numero, env)) return false;

            const k = chaveInterna(msg.numero);
            const anterior = filas.get(k) || Promise.resolve();
            const atual = anterior.then(() => processar(msg)).catch((e) => {
                console.error('⚠️ IA:', e?.message || e);
                return false;
            });
            filas.set(k, atual);
            try {
                return await atual;
            } finally {
                if (filas.get(k) === atual) filas.delete(k);
            }
        } catch (e) {
            console.error('⚠️ IA:', e?.message || e);
            return false;
        }
    }

    return { tratar };
}

module.exports = { criarIaWhatsapp, habilitada, ehAdmin, ACESSO_ADMIN };
