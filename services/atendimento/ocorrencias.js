// services/atendimento/ocorrencias.js
// =====================================================
// Fatia E1 do plano .specs/planos/ocorrencias-e-os.md: OCORRENCIA com numero de
// protocolo. Toda reclamacao vira um registro com setor, tipo, tags, prioridade,
// prazo (SLA) e uma linha do tempo so-acrescenta (`eventos`).
//
// Regras que nao mudam (plano, "Regras que nao mudam"):
//   - NADA aqui manda mensagem, escreve na rede ou no SGP. Este modulo nao
//     importa whatsapp, redeJobs, fttxJobs nem sgpService (um teste confere).
//   - `pop_id` e DERIVADO no servidor do contrato (`cad_contratos`), nunca do
//     corpo. Cliente sem contrato informado: o POP unico dos contratos dele, ou
//     nenhum (so quem ve todos os POPs enxerga).
//   - Protocolo `AAAA-NNNNNN`: contador `atd_contadores/<ano>` lido e gravado na
//     MESMA transacao da ocorrencia (duas aberturas ao mesmo tempo nunca pegam o
//     mesmo numero: o Firestore refaz a transacao que perdeu a corrida).
//   - Abrir e comentar exigem `chave` (clique duplo nao duplica); mudar status,
//     responsavel e classificacao exigem `versao` (velha = 409).
// =====================================================
'use strict';

const crypto = require('node:crypto');
const CFG = require('./config');

const COLECAO = 'atd_ocorrencias';
const CONTADORES = 'atd_contadores';
const SUB_EVENTOS = 'eventos';
const TRAVAS_GRUPO = 'atd_grupos_ativos';

const STATUS = ['aberta', 'em_atendimento', 'aguardando_cliente', 'encerrada', 'cancelada'];
const EM_ABERTO = ['aberta', 'em_atendimento', 'aguardando_cliente'];
// Encerrada e cancelada sao finais nesta fatia (reabrir = `os.reabrir`, depois).
const TRANSICOES = {
    aberta: ['em_atendimento', 'aguardando_cliente', 'encerrada', 'cancelada'],
    em_atendimento: ['aberta', 'aguardando_cliente', 'encerrada', 'cancelada'],
    aguardando_cliente: ['em_atendimento', 'encerrada', 'cancelada'],
    encerrada: [],
    cancelada: [],
};

const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;
const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;
const LIMITE_PADRAO = 50;
const LIMITE_MAX = 200;
const MAX_EVENTOS = 200;
// Ordem de preferencia do UNICO filtro que vai para a consulta da fila (o mais
// seletivo primeiro). Cada um tem indice (campo, criada_em) e (campo, pop_id, criada_em).
const FILTRO_DE_CONSULTA = ['grupo_id', 'contrato_id', 'cliente_id', 'responsavel_id', 'status', 'em_aberto', 'setor', 'prioridade'];

const ligado = () => process.env.ATENDIMENTO_V2_ENABLED === 'true';

class ErroAtendimento extends Error {
    constructor(status, corpo) {
        super(corpo?.erro || 'erro');
        this.status = status;
        this.corpo = { ok: false, ...corpo };
    }
}
const erro = (status, codigo, msg, extra = {}) => new ErroAtendimento(status, { erro: msg, codigo, ...extra });
const naoEncontrado = () => erro(404, 'nao_encontrado', 'Nao encontrado');

const texto = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digitos = (v) => String(v ?? '').replace(/\D/g, '');
const hash = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const idDaChave = (prefixo, ator, chave) => `${prefixo}${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${chave}`).digest('hex').slice(0, 24)}`;
const quem = (ator) => ({ id: ator?.id ?? null, nome: ator?.nome || ator?.id || 'painel' });

/** Ano do protocolo: o do momento em BRT (UTC-3). */
const anoBrt = (ms) => new Date(ms - 3 * 60 * 60 * 1000).getUTCFullYear();
const protocoloDe = (ano, n) => `${ano}-${String(n).padStart(6, '0')}`;
const prazoDe = (criadaISO, prioridade, sla) => {
    const horas = Number(sla?.[prioridade] ?? CFG.SLA_PADRAO[prioridade] ?? CFG.SLA_PADRAO.normal);
    return new Date(Date.parse(criadaISO) + horas * 3600 * 1000).toISOString();
};

function exigirChave(corpo) {
    if (typeof corpo?.chave !== 'string' || !CHAVE_OK.test(corpo.chave)) {
        throw erro(400, 'chave_obrigatoria', 'chave (8 a 100: letras, numeros, _.:-) obrigatoria: clique duplo nao duplica');
    }
}
function exigirVersao(corpo) {
    if (!(Number.isInteger(corpo?.versao) && corpo.versao >= 0)) throw erro(400, 'versao_obrigatoria', 'versao (inteiro) obrigatoria');
}

/** Item ativo da lista do cadastro, ou erro 400. */
function doCadastro(lista, id, campo) {
    const it = lista.find((x) => x.id === id);
    if (!it || it.ativo === false) throw erro(400, 'cadastro_invalido', `${campo}: "${id}" nao existe ou esta inativo`, { campo });
    return it;
}

/** O que sai para o painel (sem os campos internos). */
function publico(id, d, agoraMs) {
    if (!d) return null;
    const { corpo_hash: _h, _filhas_plano: _fp, trava_id: _ti, ...resto } = d;
    return { id, ...resto, atrasada: Boolean(d.em_aberto && d.prazo_em && Date.parse(d.prazo_em) < agoraMs) };
}

/**
 * Corpo NORMALIZADO para a auditoria (nunca o req.body cru). `acao`: abrir |
 * status | responsavel | comentario | classificar.
 */
function corpoParaAuditoria(acao, b = {}) {
    const s = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : (v === null || typeof v === 'number' || typeof v === 'boolean' ? v : undefined));
    const base = { chave: s(b.chave, 100), versao: Number.isInteger(b.versao) ? b.versao : undefined };
    let campos = {};
    if (acao === 'abrir') {
        campos = {
            contrato_id: s(b.contrato_id, 100), cliente_id: s(b.cliente_id, 100), origem: s(b.origem, 40), tipo: s(b.tipo, 40),
            setor: s(b.setor, 40), prioridade: s(b.prioridade, 20), descricao: s(b.descricao, 500),
            classificacoes: Array.isArray(b.classificacoes) ? b.classificacoes.filter((x) => typeof x === 'string').slice(0, 10) : undefined,
            contato: b.contato && typeof b.contato === 'object' ? { nome: s(b.contato.nome, 80), telefone: s(b.contato.telefone, 20) } : undefined,
            conversa_numero: s(b.conversa_numero, 20),
        };
    } else if (acao === 'status') {
        campos = { status: s(b.status, 30), solucao: s(b.solucao, 500), motivo: s(b.motivo, 300) };
    } else if (acao === 'responsavel') {
        campos = { responsavel_id: s(b.responsavel_id, 100) };
    } else if (acao === 'comentario') {
        campos = { texto: s(b.texto, 500) };
    } else if (acao === 'classificar') {
        campos = {
            setor: s(b.setor, 40), tipo: s(b.tipo, 40), prioridade: s(b.prioridade, 20), descricao: s(b.descricao, 500), obs_interna: s(b.obs_interna, 500),
            classificacoes: Array.isArray(b.classificacoes) ? b.classificacoes.filter((x) => typeof x === 'string').slice(0, 10) : undefined,
        };
    } else if (acao === 'grupo') {
        campos = {
            por: s(b.por, 20), pon: s(b.pon, 100), pop: s(b.pop, 100),
            tipo: s(b.tipo, 40), setor: s(b.setor, 40), origem: s(b.origem, 40), prioridade: s(b.prioridade, 20),
            descricao: s(b.descricao, 500), obs_interna: s(b.obs_interna, 500),
            classificacoes: Array.isArray(b.classificacoes) ? b.classificacoes.filter((x) => typeof x === 'string').slice(0, 10) : undefined,
            criar_filhas: typeof b.criar_filhas === 'boolean' ? b.criar_filhas : undefined,
        };
    } else if (acao === 'encerrar_lote') {
        campos = { solucao: s(b.solucao, 500), motivo: s(b.motivo, 500) };
    }
    const saida = {};
    for (const [k, v] of Object.entries({ ...base, ...campos })) if (v !== undefined) saida[k] = v;
    return saida;
}

/**
 * @param {object} deps
 *   db       Firestore
 *   sse      { notificar(recurso) } (opcional)
 *   agora    () => ms
 *   popPorId (db, id) => { id, nome } | null — services/popRede
 */
function criarOcorrencias({ db, sse = null, agora = () => Date.now(), popPorId = null } = {}) {
    const col = () => db.collection(COLECAO);
    const avisar = () => { try { sse?.notificar('ocorrencias'); } catch (_) { /* aviso nao derruba a escrita */ } };
    const nomeDoPop = async (popId) => {
        if (popId === null || popId === undefined) return null;
        const p = popPorId ? await popPorId(db, popId) : null;
        return p?.nome ?? null;
    };

    /** cliente_id, contrato_id e pop_id da ocorrencia, sempre lidos aqui. */
    async function ligacao(corpo, { restrito = false, podePop = () => true } = {}) {
        // Revisao do PR #85, item 1: para quem tem POP restrito, contrato/cliente que
        // nao existe, de outro cliente ou de outro POP dao o MESMO 404 (nada se revela),
        // e o POP e conferido ANTES de qualquer outra regra.
        const oculta = (e) => (restrito ? naoEncontrado() : e);
        const popObj = async (popId) => (popId === null ? null : { id: popId, nome: await nomeDoPop(popId) });
        const contratoId = corpo.contrato_id === undefined || corpo.contrato_id === null || corpo.contrato_id === '' ? null : String(corpo.contrato_id).trim();
        const clienteId = corpo.cliente_id === undefined || corpo.cliente_id === null || corpo.cliente_id === '' ? null : String(corpo.cliente_id).trim();
        if (contratoId !== null && !ID_SEGURO.test(contratoId)) throw erro(400, 'contrato_invalido', 'contrato_id invalido');
        if (clienteId !== null && !ID_SEGURO.test(clienteId)) throw erro(400, 'cliente_invalido', 'cliente_id invalido');
        if (contratoId) {
            const c = await db.collection('cad_contratos').doc(contratoId).get();
            if (!c.exists) throw oculta(erro(404, 'contrato_nao_encontrado', 'Contrato nao encontrado'));
            const dc = c.data() || {};
            const popId = dc.pop_id === undefined || dc.pop_id === null ? null : String(dc.pop_id);
            if (restrito && !podePop(await popObj(popId))) throw naoEncontrado();
            const doContrato = dc.cliente_id === undefined || dc.cliente_id === null ? null : String(dc.cliente_id);
            if (clienteId && doContrato && clienteId !== doContrato) throw oculta(erro(409, 'contrato_de_outro_cliente', 'Este contrato e de outro cliente'));
            return { cliente_id: doContrato ?? clienteId, contrato_id: contratoId, pop_id: popId };
        }
        if (clienteId) {
            const cli = await db.collection('cad_clientes').doc(clienteId).get();
            if (!cli.exists) throw oculta(erro(404, 'cliente_nao_encontrado', 'Cliente nao encontrado'));
            // Sem contrato escolhido: o POP so se TODOS os contratos dele forem do mesmo.
            const snap = await db.collection('cad_contratos').where('cliente_id', '==', clienteId).limit(21).get();
            const pops = new Set(snap.docs.map((d) => d.data()?.pop_id).filter((p) => p !== undefined && p !== null).map(String));
            const popId = snap.size <= 20 && pops.size === 1 ? [...pops][0] : null;
            if (restrito && !podePop(await popObj(popId))) throw naoEncontrado();
            return { cliente_id: clienteId, contrato_id: null, pop_id: popId };
        }
        return { cliente_id: null, contrato_id: null, pop_id: null };
    }

    /**
     * Abrir. `podePop(pop|null)` vem da rota (escopo de POP de quem pede):
     * fora do acesso = 404 (nao revela); so contato (sem contrato/cliente) e acesso
     * restrito = 403. `restrito`: quem pede tem POP limitado.
     */
    async function abrir(corpo = {}, ator = null, { podePop = () => true, restrito = false } = {}) {
        exigirChave(corpo);
        const cfg = await CFG.lerTudo(db, agora());
        const tipo = doCadastro(cfg.tipos, String(corpo.tipo ?? ''), 'tipo');
        const setor = doCadastro(cfg.setores, String(corpo.setor ?? tipo.setor_padrao ?? ''), 'setor').id;
        const origem = doCadastro(cfg.origens, String(corpo.origem ?? 'telefone'), 'origem').id;
        const prioridade = corpo.prioridade === undefined ? (tipo.prioridade_padrao || 'normal') : corpo.prioridade;
        if (!CFG.PRIORIDADES.includes(prioridade)) throw erro(400, 'prioridade_invalida', `prioridade: ${CFG.PRIORIDADES.join(' | ')}`);
        const tags = corpo.classificacoes === undefined ? [] : corpo.classificacoes;
        if (!Array.isArray(tags) || tags.length > 10) throw erro(400, 'cadastro_invalido', 'classificacoes: lista de ate 10');
        const classificacoes = [...new Set(tags.map((t) => doCadastro(cfg.classificacoes, String(t), 'classificacoes').id))];
        const descricao = texto(corpo.descricao, 2000);
        if (!descricao) throw erro(400, 'descricao_obrigatoria', 'descricao (o que o cliente relatou) e obrigatoria');
        const contato = {
            nome: texto(corpo.contato?.nome, 80) || null,
            telefone: digitos(corpo.contato?.telefone).slice(0, 13) || null,
        };
        if (contato.telefone && contato.telefone.length < 10) throw erro(400, 'telefone_invalido', 'contato.telefone: DDD + numero');
        const conversa = corpo.conversa_numero === undefined || corpo.conversa_numero === null ? null : digitos(corpo.conversa_numero).slice(0, 20) || null;

        const lig = await ligacao(corpo, { restrito, podePop });
        if (!lig.cliente_id && !contato.nome && !contato.telefone) {
            throw erro(400, 'sem_cliente', 'Informe o contrato, o cliente ou o contato (nome/telefone) de quem ligou');
        }
        const pop = lig.pop_id === null ? null : { id: lig.pop_id, nome: await nomeDoPop(lig.pop_id) };
        if (!podePop(pop)) {
            if (pop) throw erro(404, 'nao_encontrado', 'Nao encontrado');
            throw erro(403, 'pop_negado', 'Ocorrencia sem POP (sem contrato) so para quem ve todos os POPs');
        }

        const normal = {
            ...lig, tipo: tipo.id, setor, origem, prioridade, classificacoes, descricao,
            obs_interna: texto(corpo.obs_interna, 2000) || null, contato, conversa_numero: conversa,
        };
        const corpoHash = hash(normal);
        const id = idDaChave('o', ator, corpo.chave);
        const ref = col().doc(id);
        const criadaMs = agora();
        const criada = new Date(criadaMs).toISOString();
        const ano = anoBrt(criadaMs);
        const contRef = db.collection(CONTADORES).doc(String(ano));
        const evRef = ref.collection(SUB_EVENTOS).doc(`e${criadaMs}-aberta`);

        const r = await db.runTransaction(async (tx) => {
            const ja = await tx.get(ref);
            if (ja.exists) {
                if (ja.data()?.corpo_hash !== corpoHash) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outros dados: gere uma chave nova.');
                return { repetido: true, dados: ja.data() };
            }
            const cont = await tx.get(contRef);
            const n = Number(cont.exists ? cont.data()?.ultimo ?? 0 : 0) + 1;
            const dados = {
                protocolo: protocoloDe(ano, n), ...normal,
                pop_id: lig.pop_id, pop: pop?.nome ?? null,
                prazo_em: prazoDe(criada, prioridade, cfg.sla),
                status: 'aberta', em_aberto: true,
                responsavel_id: null, responsavel_nome: null,
                os_ids: [], grupo_id: null, solucao: null, motivo_cancelamento: null,
                criada_por: quem(ator), criada_em: criada, atualizada_em: criada, encerrada_em: null,
                legado: null, versao: 1, corpo_hash: corpoHash,
            };
            tx.set(contRef, { ultimo: n, atualizado_em: criada });
            tx.set(ref, dados);
            tx.set(evRef, { tipo: 'aberta', para: 'aberta', texto: null, por: quem(ator), em: criada });
            return { repetido: false, dados };
        });
        if (!r.repetido) avisar();
        return { ok: true, repetido: r.repetido, ocorrencia: publico(id, r.dados, agora()) };
    }

    /** Le a ocorrencia na transacao e confere existencia + versao. */
    async function carregar(tx, ref, versao) {
        const d = await tx.get(ref);
        if (!d.exists) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        const atual = d.data() || {};
        if (versao !== undefined && versao !== Number(atual.versao ?? 0)) {
            throw erro(409, 'versao', 'Alguem mudou esta ocorrencia agora. Recarregue e confira.', { atual: publico(d.id, atual, agora()) });
        }
        return atual;
    }

    function idValido(id) {
        if (!ID_SEGURO.test(String(id ?? ''))) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        return String(id);
    }

    async function mudarStatus(id, corpo = {}, ator = null) {
        exigirVersao(corpo);
        const para = String(corpo.status ?? '');
        if (!STATUS.includes(para)) throw erro(400, 'status_invalido', `status: ${STATUS.join(' | ')}`);
        const solucao = texto(corpo.solucao, 2000);
        const motivo = texto(corpo.motivo, 500);
        if (para === 'encerrada' && solucao.length < 3) throw erro(400, 'solucao_obrigatoria', 'Para encerrar, escreva a solucao (o que resolveu)');
        if (para === 'cancelada' && motivo.length < 3) throw erro(400, 'motivo_obrigatorio', 'Para cancelar, escreva o motivo');
        const ref = col().doc(idValido(id));
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref, corpo.versao);
            const de = atual.status;
            if (!(TRANSICOES[de] || []).includes(para)) {
                throw erro(409, 'transicao_invalida', `De "${de}" nao vai para "${para}"`, { de, para, permitidas: TRANSICOES[de] || [] });
            }
            const ehFechamento = para === 'encerrada' || para === 'cancelada';
            let travaRef = null;
            let travaSnap = null;
            if (atual.eh_grupo && ehFechamento) {
                if (atual.estado_grupo === 'montando') {
                    throw erro(409, 'grupo_montando', 'Ocorrencia de grupo ainda esta montando as filhas; repita a abertura para completar');
                }
                const filhasAbertas = await tx.get(col().where('grupo_id', '==', ref.id).where('em_aberto', '==', true).limit(1));
                if (!filhasAbertas.empty) {
                    throw erro(409, 'use_encerrar_lote', 'Ocorrencia de grupo com filhas em aberto deve ser encerrada em lote');
                }
                if (atual.trava_id) {
                    travaRef = db.collection(TRAVAS_GRUPO).doc(String(atual.trava_id));
                    travaSnap = await tx.get(travaRef);
                }
            }
            const mudar = { status: para, em_aberto: EM_ABERTO.includes(para), atualizada_em: quando, versao: Number(atual.versao ?? 0) + 1 };
            // Assumir: quem poe em atendimento uma ocorrencia sem dono vira o responsavel.
            if (para === 'em_atendimento' && !atual.responsavel_id && ator?.id) {
                mudar.responsavel_id = ator.id;
                mudar.responsavel_nome = quem(ator).nome;
            }
            if (para === 'encerrada') { mudar.solucao = solucao; mudar.encerrada_em = quando; }
            if (para === 'cancelada') { mudar.motivo_cancelamento = motivo; mudar.encerrada_em = quando; }
            tx.update(ref, mudar);
            if (travaRef && travaSnap?.exists && travaSnap.data()?.ocorrencia_id === ref.id) {
                tx.delete(travaRef);
            }
            tx.set(ref.collection(SUB_EVENTOS).doc(`e${agora()}-status-${mudar.versao}`), {
                tipo: 'status', de, para, texto: solucao || motivo || null, por: quem(ator), em: quando,
            });
            return { ...atual, ...mudar };
        });
        avisar();
        return { ok: true, ocorrencia: publico(ref.id, r, agora()) };
    }

    /**
     * Responsavel: usuario ativo que GERENCIA ocorrencias (revisao do PR #85,
     * item 2: quem so ve nao pode ser dono de uma) e ve o POP dela. `acessoDe(u)`
     * vem de config/papeis.resolverAcesso; `popPermitidoPara(acesso, pop)`, da porta.
     */
    async function atribuir(id, corpo = {}, ator = null, { acessoDe, popPermitidoPara } = {}) {
        exigirVersao(corpo);
        const novoId = corpo.responsavel_id === null ? null : String(corpo.responsavel_id ?? '').trim();
        if (novoId !== null && !ID_SEGURO.test(novoId)) throw erro(400, 'responsavel_invalido', 'responsavel_id: id do usuario, ou null para tirar');
        const ref = col().doc(idValido(id));
        let usuario = null;
        if (novoId !== null) {
            const u = await db.collection('usuarios').doc(novoId).get();
            if (!u.exists || u.data()?.ativo === false) throw erro(400, 'responsavel_invalido', 'Usuario nao existe ou esta desativado');
            usuario = { id: novoId, ...u.data() };
        }
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref, corpo.versao);
            if (!atual.em_aberto) throw erro(409, 'ocorrencia_fechada', 'Ocorrencia encerrada ou cancelada nao muda de responsavel');
            if (usuario && acessoDe) {
                const acesso = acessoDe(usuario);
                const vePerm = acesso.acessoTotal || acesso.permissoes.has('ocorrencia.gerenciar');
                const pop = atual.pop_id === null || atual.pop_id === undefined ? null : { id: String(atual.pop_id), nome: atual.pop ?? null };
                const vePop = acesso.pops === null || (pop !== null && popPermitidoPara && popPermitidoPara(acesso, pop));
                if (!vePerm || !vePop) throw erro(409, 'responsavel_sem_acesso', 'Este usuario nao gerencia ocorrencias ou nao ve o POP desta');
            }
            const mudar = {
                responsavel_id: novoId, responsavel_nome: usuario ? (usuario.nome || usuario.login || novoId) : null,
                atualizada_em: quando, versao: Number(atual.versao ?? 0) + 1,
            };
            tx.update(ref, mudar);
            tx.set(ref.collection(SUB_EVENTOS).doc(`e${agora()}-resp-${mudar.versao}`), {
                tipo: 'responsavel', de: atual.responsavel_id ?? null, para: novoId, texto: mudar.responsavel_nome, por: quem(ator), em: quando,
            });
            return { ...atual, ...mudar };
        });
        avisar();
        return { ok: true, ocorrencia: publico(ref.id, r, agora()) };
    }

    /**
     * Comentario: so acrescenta. `chave` = id do evento (clique duplo nao duplica).
     * Revisao do PR #85, item 3: em ocorrencia encerrada/cancelada o texto entra
     * como evento `nota_interna` e NAO reabre (status, versao e responsavel ficam).
     */
    async function comentar(id, corpo = {}, ator = null) {
        exigirChave(corpo);
        const t = texto(corpo.texto, 2000);
        if (!t) throw erro(400, 'texto_obrigatorio', 'texto do comentario e obrigatorio');
        const ref = col().doc(idValido(id));
        const evRef = ref.collection(SUB_EVENTOS).doc(idDaChave('c', ator, corpo.chave));
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref);
            const ja = await tx.get(evRef);
            if (ja.exists) {
                if (ja.data()?.texto !== t) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outro texto: gere uma chave nova.');
                return { repetido: true, evento: ja.data() };
            }
            const evento = { tipo: atual.em_aberto ? 'comentario' : 'nota_interna', texto: t, por: quem(ator), em: quando };
            tx.set(evRef, evento);
            return { repetido: false, evento };
        });
        if (!r.repetido) avisar();
        return { ok: true, repetido: r.repetido, evento: { id: evRef.id, ...r.evento } };
    }

    /** Classificar: setor, tipo, tags, prioridade (recalcula o prazo), textos. */
    async function classificar(id, corpo = {}, ator = null) {
        exigirVersao(corpo);
        const cfg = await CFG.lerTudo(db, agora());
        const novo = {};
        if (corpo.tipo !== undefined) novo.tipo = doCadastro(cfg.tipos, String(corpo.tipo), 'tipo').id;
        if (corpo.setor !== undefined) novo.setor = doCadastro(cfg.setores, String(corpo.setor), 'setor').id;
        if (corpo.prioridade !== undefined) {
            if (!CFG.PRIORIDADES.includes(corpo.prioridade)) throw erro(400, 'prioridade_invalida', `prioridade: ${CFG.PRIORIDADES.join(' | ')}`);
            novo.prioridade = corpo.prioridade;
        }
        if (corpo.classificacoes !== undefined) {
            if (!Array.isArray(corpo.classificacoes) || corpo.classificacoes.length > 10) throw erro(400, 'cadastro_invalido', 'classificacoes: lista de ate 10');
            novo.classificacoes = [...new Set(corpo.classificacoes.map((t) => doCadastro(cfg.classificacoes, String(t), 'classificacoes').id))];
        }
        if (corpo.descricao !== undefined) {
            novo.descricao = texto(corpo.descricao, 2000);
            if (!novo.descricao) throw erro(400, 'descricao_obrigatoria', 'descricao nao pode ficar vazia');
        }
        if (corpo.obs_interna !== undefined) novo.obs_interna = texto(corpo.obs_interna, 2000) || null;
        if (!Object.keys(novo).length) throw erro(400, 'nada_para_mudar', 'Nada para mudar: setor, tipo, classificacoes, prioridade, descricao ou obs_interna');

        const ref = col().doc(idValido(id));
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref, corpo.versao);
            if (!atual.em_aberto) throw erro(409, 'ocorrencia_fechada', 'Ocorrencia encerrada ou cancelada nao se reclassifica');
            const campos = {};
            for (const [k, v] of Object.entries(novo)) {
                if (JSON.stringify(atual[k] ?? null) !== JSON.stringify(v)) campos[k] = { de: atual[k] ?? null, para: v };
            }
            if (!Object.keys(campos).length) return { mudou: false, dados: atual };
            const mudar = { ...novo, atualizada_em: quando, versao: Number(atual.versao ?? 0) + 1 };
            if (campos.prioridade) mudar.prazo_em = prazoDe(atual.criada_em, novo.prioridade, cfg.sla);
            tx.update(ref, mudar);
            tx.set(ref.collection(SUB_EVENTOS).doc(`e${agora()}-class-${mudar.versao}`), {
                tipo: 'classificacao', campos, texto: null, por: quem(ator), em: quando,
            });
            return { mudou: true, dados: { ...atual, ...mudar } };
        });
        if (r.mudou) avisar();
        return { ok: true, mudou: r.mudou, ocorrencia: publico(ref.id, r.dados, agora()) };
    }

    /** Ocorrencia + linha do tempo (ate 200 eventos, do mais velho ao mais novo). */
    async function ver(id) {
        const ref = col().doc(idValido(id));
        const d = await ref.get();
        if (!d.exists) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        const snap = await ref.collection(SUB_EVENTOS).orderBy('em', 'asc').limit(MAX_EVENTOS + 1).get();
        const eventos = snap.docs.slice(0, MAX_EVENTOS).map((e) => ({ id: e.id, ...e.data() }));
        return { ok: true, ocorrencia: publico(d.id, d.data(), agora()), eventos, eventos_cortados: snap.size > MAX_EVENTOS };
    }

    /**
     * Fila. Filtros: status (ou 'em_aberto'), setor, prioridade, responsavel_id,
     * cliente_id, contrato_id, pop_id, atrasadas. `popIds`: null = todos os POPs;
     * lista = so estes (escopo de quem pede, ja resolvido pela rota).
     * Cursor = id do ultimo item; limite 1..200 (padrao 50).
     */
    async function listar(filtros = {}, { popIds = null } = {}) {
        const lim = filtros.limite === undefined ? LIMITE_PADRAO : Number(filtros.limite);
        if (!(Number.isInteger(lim) && lim >= 1 && lim <= LIMITE_MAX)) throw erro(400, 'limite_invalido', `limite: 1 a ${LIMITE_MAX}`);
        const agoraMs = agora();
        const atrasadas = filtros.atrasadas === true || filtros.atrasadas === 'true' || filtros.atrasadas === '1';
        // Revisao do PR #85, item 4: a consulta tem formato FECHADO, para cada uma
        // ter indice declarado (firestore.indexes.json; lista no plano, secao 10):
        //   fila:      [UM filtro da ordem FILTRO_DE_CONSULTA] + [pop_id == | in] + criada_em desc
        //   atrasadas: em_aberto == true + [pop_id == | in] + prazo_em < agora, prazo_em asc
        // Os outros filtros pedidos sao aplicados em memoria sobre o que a consulta trouxe.
        const pedidos = [];
        if (filtros.status !== undefined && filtros.status !== '') {
            if (filtros.status === 'em_aberto') pedidos.push(['em_aberto', true]);
            else if (STATUS.includes(filtros.status)) pedidos.push(['status', filtros.status]);
            else throw erro(400, 'status_invalido', `status: ${STATUS.join(' | ')} | em_aberto`);
        }
        if (filtros.prioridade !== undefined && filtros.prioridade !== '' && !CFG.PRIORIDADES.includes(filtros.prioridade)) {
            throw erro(400, 'prioridade_invalida', `prioridade: ${CFG.PRIORIDADES.join(' | ')}`);
        }
        for (const campo of ['setor', 'prioridade', 'responsavel_id', 'cliente_id', 'contrato_id', 'grupo_id']) {
            const v = filtros[campo];
            if (v === undefined || v === '') continue;
            if (!ID_SEGURO.test(String(v))) throw erro(400, 'filtro_invalido', `${campo} invalido`);
            pedidos.push([campo, String(v)]);
        }
        pedidos.sort((a, b) => FILTRO_DE_CONSULTA.indexOf(a[0]) - FILTRO_DE_CONSULTA.indexOf(b[0]));
        let q = col();
        let naMemoria;
        if (atrasadas) {
            q = q.where('em_aberto', '==', true);
            naMemoria = pedidos.filter(([c]) => c !== 'em_aberto');
        } else {
            if (pedidos.length) q = q.where(pedidos[0][0], '==', pedidos[0][1]);
            naMemoria = pedidos.slice(1);
        }
        // POP: o pedido (?pop=, ja conferido) ou o escopo inteiro de quem pede.
        if (filtros.pop_id !== undefined && filtros.pop_id !== null) q = q.where('pop_id', '==', String(filtros.pop_id));
        else if (popIds !== null) {
            if (!popIds.length) return { ok: true, itens: [], proximo: null };
            q = q.where('pop_id', 'in', popIds.slice(0, 30).map(String));
        }
        if (atrasadas) q = q.where('prazo_em', '<', new Date(agoraMs).toISOString()).orderBy('prazo_em', 'asc');
        else q = q.orderBy('criada_em', 'desc');

        let depois = null;
        if (filtros.cursor !== undefined && filtros.cursor !== '') {
            const c = String(filtros.cursor);
            if (!ID_SEGURO.test(c)) throw erro(400, 'cursor_invalido', 'cursor invalido');
            depois = await col().doc(c).get();
            if (!depois.exists) throw erro(400, 'cursor_invalido', 'cursor invalido');
        }

        const itens = [];
        let proximo = null;
        const lote = naMemoria.length ? Math.min(LIMITE_MAX, lim * 3) : lim + 1;
        // Com filtro em memoria varre no maximo 5 lotes; o cursor volta do ponto lido.
        for (let rodada = 0; rodada < (naMemoria.length ? 5 : 1); rodada++) {
            const snap = await (depois ? q.startAfter(depois) : q).limit(lote).get();
            let ultimo = null;
            for (const d of snap.docs) {
                const dados = d.data() || {};
                if (naMemoria.length && !naMemoria.every(([c, v]) => String(dados[c] ?? '') === String(v))) { ultimo = d; continue; }
                if (itens.length === lim) { proximo = itens[itens.length - 1].id; break; }
                itens.push(publico(d.id, dados, agoraMs));
                ultimo = d;
            }
            if (proximo) break;
            if (snap.size < lote) break;
            depois = ultimo;
            if (rodada === 4 && naMemoria.length) proximo = ultimo?.id ?? null;
        }
        return { ok: true, itens, proximo };
    }

    return { abrir, listar, ver, mudarStatus, atribuir, comentar, classificar };
}

module.exports = {
    criarOcorrencias, corpoParaAuditoria, ErroAtendimento, ligado,
    COLECAO, CONTADORES, SUB_EVENTOS, TRAVAS_GRUPO, FILTRO_DE_CONSULTA, STATUS, EM_ABERTO, TRANSICOES,
    ID_SEGURO, CHAVE_OK, erro, naoEncontrado, texto, hash, idDaChave, quem,
    exigirChave, exigirVersao, doCadastro, publico, protocoloDe, anoBrt, prazoDe,
};
