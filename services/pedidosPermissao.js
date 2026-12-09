// services/pedidosPermissao.js
// "Pedir permissao": quem passou do limite (ou nao tem a permissao) pede; quem
// tem `permissao.aprovar` decide (uma vez, ou ate uma data/hora). A proxima
// tentativa igual (mesmo usuario, permissao, alvo e parametro <= aprovado) passa.
// Unico modulo que escreve em `pedidos_permissao`.
//
// Uso de um pedido aprovado (revisao de seguranca, itens 3, 4 e 6):
//   reservar  -> na porta (exigirPermissao), numa transacao: `uma_vez` vira
//                `em_uso` (ninguem mais usa o mesmo pedido em paralelo);
//   confirmar -> no fim da resposta 2xx: `uma_vez` vira `usado`, usos+1;
//   revogar   -> quem aprova pode cortar um aprovado/em_uso (status `revogado`);
//   liberar   -> resposta de erro (inclusive auditoria de intencao fora do ar):
//                `em_uso` volta a `aprovado`.
// Processo que morre com o pedido `em_uso` deixa ele assim (fechado: nao volta
// sozinho a valer; o dono aprova outro).
//
// Alvo: rota que define alvo so aceita pedido com O MESMO alvo; pedido sem alvo
// ("sem alvo = qualquer") so vale em rota sem alvo e dura no maximo 24 h.
'use strict';

const { PERMISSOES, permissaoValida, limiteDe } = require('../config/papeis');

const COLECAO = 'pedidos_permissao';
const PENDENTE_MS = 24 * 60 * 60 * 1000;
const VALIDADE_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const VALIDADE_SEM_ALVO_MS = 24 * 60 * 60 * 1000;
const SEM_ALVO = 'sem alvo = qualquer';
// Rodada 2, item 15: no maximo 5 pedidos novos por pessoa por hora; pedido
// pendente igual (mesma permissao + alvo) e devolvido em vez de duplicado.
const MAX_PEDIDOS_HORA = 5;
const HORA_MS = 60 * 60 * 1000;

let relogio = () => Date.now();

class ErroPedido extends Error {
    constructor(status, codigo, mensagem) { super(mensagem); this.status = status; this.codigo = codigo; }
}
const erro = (s, c, m) => new ErroPedido(s, c, m);

const pedivel = (perm) => permissaoValida(perm) && PERMISSOES[perm].pedivel !== false;
// Carregado na hora: config/permissoesRotas nao depende deste modulo, mas assim
// nenhum dos dois precisa da ordem de require do outro.
const alvoObrigatorio = (perm) => require('../config/permissoesRotas').alvoObrigatorio(perm);

function lerParametros(v) {
    if (v === undefined || v === null) return {};
    if (typeof v !== 'object' || Array.isArray(v)) throw erro(400, 'parametros_invalido', 'parametros precisa ser objeto');
    const saida = {};
    for (const [k, n] of Object.entries(v)) {
        if (!/^[a-z_]{1,40}$/.test(k)) throw erro(400, 'parametros_invalido', `Parametro invalido: ${k}`);
        const num = Number(n);
        if (!Number.isFinite(num) || num < 0 || num > 3650) throw erro(400, 'parametros_invalido', `Valor invalido: ${k}`);
        saida[k] = num;
    }
    return saida;
}

const estadoReal = (p, agora) => {
    if (p.status === 'pendente' && Date.parse(p.expira_em) <= agora) return 'expirado';
    if (p.status === 'aprovado' && p.validade !== 'uma_vez' && Date.parse(p.validade) <= agora) return 'expirado';
    return p.status;
};
// `alcance`: o que o aprovador le na tela/API. Pedido sem alvo vale para qualquer alvo.
const comEstado = (p, agora = relogio()) => ({ ...p, status: estadoReal(p, agora), alcance: p.alvo || SEM_ALVO });

async function criar(db, { usuario, permissao, alvo, parametros, motivo }) {
    if (!pedivel(permissao)) throw erro(400, 'nao_pedivel', 'Esta permissao nao pode ser pedida');
    const texto = typeof motivo === 'string' ? motivo.trim().slice(0, 500) : '';
    if (texto.length < 5) throw erro(400, 'motivo_obrigatorio', 'Escreva o motivo (pelo menos 5 caracteres)');
    const alvoTexto = typeof alvo === 'string' && alvo.trim() ? alvo.trim().slice(0, 120) : null;
    if (!alvoTexto && alvoObrigatorio(permissao)) {
        throw erro(400, 'alvo_obrigatorio', 'Diga em que alvo (cliente, promessa, ONU): esta permissao so existe com alvo');
    }
    const params = lerParametros(parametros);
    const agora = relogio();

    const recentes = (await db.collection(COLECAO).where('usuario_id', '==', String(usuario.id))
        .orderBy('criado_em', 'desc').limit(50).get()).docs.map((d) => comEstado({ id: d.id, ...d.data() }, agora));
    const igual = recentes.find((p) => p.status === 'pendente' && p.permissao === permissao && (p.alvo || null) === alvoTexto);
    if (igual) return { ...igual, existente: true };
    if (recentes.filter((p) => agora - Date.parse(p.criado_em) < HORA_MS).length >= MAX_PEDIDOS_HORA) {
        throw erro(429, 'muitos_pedidos', `No maximo ${MAX_PEDIDOS_HORA} pedidos por hora`);
    }

    const doc = {
        usuario_id: usuario.id, nome: usuario.nome || usuario.id,
        permissao,
        alvo: alvoTexto,
        parametros: params,
        motivo: texto,
        status: 'pendente',
        criado_em: new Date(agora).toISOString(),
        expira_em: new Date(agora + PENDENTE_MS).toISOString(),
        validade: null, decidido_por: null, decidido_em: null, usado_em: null, usos: 0, reservado_em: null,
    };
    const ref = await db.collection(COLECAO).add(doc);
    return comEstado({ id: ref.id, ...doc }, agora);
}

async function listar(db, { status, usuario_id, limite = 50 } = {}) {
    let q = db.collection(COLECAO);
    if (usuario_id) q = q.where('usuario_id', '==', String(usuario_id));
    else if (status) q = q.where('status', '==', String(status));
    const snap = await q.orderBy('criado_em', 'desc').limit(Math.min(Math.max(parseInt(limite, 10) || 50, 1), 200)).get();
    const agora = relogio();
    return snap.docs.map((d) => comEstado({ id: d.id, ...d.data() }, agora))
        .filter((p) => !status || !usuario_id || p.status === status);
}

/**
 * Decide um pedido. `ator` = { id, nome, acesso }. Quem aprova precisa ter a
 * permissao pedida (e o limite pedido): ninguem concede o que nao tem.
 * validade: 'uma_vez' (padrao) ou data/hora ISO futura (ate 7 dias; sem alvo, ate 24 h).
 */
async function decidir(db, id, { aprovar, validade, ator }) {
    const ref = db.collection(COLECAO).doc(String(id));
    const agora = relogio();
    let resultado;
    await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists) throw erro(404, 'nao_encontrado', 'Pedido nao encontrado');
        const p = comEstado({ id: doc.id, ...doc.data() }, agora);
        if (p.status !== 'pendente') throw erro(409, 'ja_decidido', `Pedido ${p.status}`);
        if (p.usuario_id === ator.id && !ator.acesso.acessoTotal) throw erro(403, 'auto_aprovacao', 'Ninguem aprova o proprio pedido');
        const mudanca = { decidido_por: ator.nome || ator.id, decidido_por_id: ator.id, decidido_em: new Date(agora).toISOString() };
        if (aprovar) {
            if (!ator.acesso.permissoes.has(p.permissao)) throw erro(403, 'concessao_negada', 'Voce nao tem esta permissao para conceder');
            for (const [k, v] of Object.entries(p.parametros || {})) {
                const chave = `${p.permissao}.${k}`;
                if (v > limiteDe(ator.acesso, chave)) throw erro(403, 'concessao_negada', `Limite acima do seu: ${chave}`);
            }
            let val = 'uma_vez';
            if (validade && validade !== 'uma_vez') {
                const teto = p.alvo ? VALIDADE_MAX_MS : VALIDADE_SEM_ALVO_MS;
                const ms = Date.parse(validade);
                if (!Number.isFinite(ms) || ms <= agora || ms - agora > teto) {
                    throw erro(400, 'validade_invalida', p.alvo
                        ? 'Validade: "uma_vez" ou data/hora futura em ate 7 dias'
                        : 'Pedido sem alvo (vale para qualquer alvo): "uma_vez" ou ate 24 h');
                }
                val = new Date(ms).toISOString();
            }
            Object.assign(mudanca, { status: 'aprovado', validade: val });
        } else {
            Object.assign(mudanca, { status: 'negado' });
        }
        tx.update(ref, mudanca);
        resultado = { ...p, ...mudanca };
    });
    return resultado;
}

/**
 * Revoga um pedido aprovado (ou em uso): para de valer na hora. Quem revoga
 * precisa de `permissao.aprovar` (a porta confere). Em uso: a acao que ja passou
 * da porta termina, mas o pedido nao volta a valer.
 */
async function revogar(db, id, { ator }) {
    const ref = db.collection(COLECAO).doc(String(id));
    const agora = relogio();
    let resultado;
    await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists) throw erro(404, 'nao_encontrado', 'Pedido nao encontrado');
        const p = comEstado({ id: doc.id, ...doc.data() }, agora);
        if (!['aprovado', 'em_uso'].includes(p.status)) throw erro(409, 'nao_revogavel', `Pedido ${p.status}`);
        const mudanca = {
            status: 'revogado', revogado_por: ator.nome || ator.id, revogado_por_id: ator.id,
            revogado_em: new Date(agora).toISOString(),
        };
        tx.update(ref, mudanca);
        resultado = { ...p, ...mudanca };
    });
    return resultado;
}

/**
 * O pedido cobre esta tentativa? Rota com alvo (`exigeAlvo`) = mesmo alvo,
 * nunca pedido sem alvo. Rota sem alvo = so pedido sem alvo. Cada parametro
 * exigido <= o aprovado (o aprovado e o teto; o pedido amarra os parametros).
 */
const atende = (p, { alvo, exigeAlvo = false, parametros }) => {
    if (exigeAlvo) {
        if (!alvo || p.alvo !== alvo) return false;
    } else if (p.alvo && p.alvo !== alvo) {
        return false;
    }
    for (const [k, v] of Object.entries(parametros || {})) {
        if (!(Number(p.parametros?.[k]) >= v)) return false;
    }
    return true;
};

/**
 * Procura um pedido aprovado que cubra esta tentativa e o RESERVA. Devolve
 * { id, validade } ou null. Nao conta uso: isso e do `confirmar`.
 */
async function reservar(db, { usuario_id, permissao, alvo = null, exigeAlvo = false, parametros = {} }) {
    const snap = await db.collection(COLECAO)
        .where('usuario_id', '==', String(usuario_id))
        .where('permissao', '==', permissao)
        .where('status', '==', 'aprovado')
        .limit(20).get();
    const agora = relogio();
    const criterio = { alvo, exigeAlvo, parametros };
    const candidatos = snap.docs.map((d) => comEstado({ id: d.id, ...d.data() }, agora))
        .filter((p) => p.status === 'aprovado' && atende(p, criterio))
        .sort((a, b) => (a.validade === 'uma_vez' ? -1 : 1) - (b.validade === 'uma_vez' ? -1 : 1));
    for (const c of candidatos) {
        const ref = db.collection(COLECAO).doc(c.id);
        let reserva = null;
        await db.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            if (!doc.exists) return;
            const p = comEstado({ id: doc.id, ...doc.data() }, agora);
            if (p.status !== 'aprovado' || !atende(p, criterio)) return;
            if (p.validade === 'uma_vez') tx.update(ref, { status: 'em_uso', reservado_em: new Date(agora).toISOString() });
            reserva = { id: c.id, validade: p.validade };
        });
        if (reserva) return reserva;
    }
    return null;
}

/** A acao deu certo: conta o uso (e `uma_vez` vira `usado`). */
async function confirmar(db, reserva) {
    const ref = db.collection(COLECAO).doc(reserva.id);
    const agora = relogio();
    await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists) return;
        const p = doc.data() || {};
        const mudanca = { usos: (Number(p.usos) || 0) + 1, usado_em: new Date(agora).toISOString() };
        if (p.validade === 'uma_vez' && p.status === 'em_uso') mudanca.status = 'usado';   // revogado fica revogado
        tx.update(ref, mudanca);
    });
}

/** A acao nao aconteceu: o `uma_vez` reservado volta a valer. */
async function liberar(db, reserva) {
    if (reserva.validade !== 'uma_vez') return;
    const ref = db.collection(COLECAO).doc(reserva.id);
    await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists || doc.data()?.status !== 'em_uso') return;
        tx.update(ref, { status: 'aprovado', reservado_em: null });
    });
}

/** Reserva e confirma de uma vez (uso fora de requisicao HTTP e testes). */
async function consumir(db, criterio) {
    const r = await reservar(db, criterio);
    if (!r) return null;
    await confirmar(db, r);
    return r.id;
}

module.exports = {
    COLECAO, ErroPedido, SEM_ALVO, MAX_PEDIDOS_HORA, pedivel, criar, listar, decidir, revogar, reservar, confirmar, liberar, consumir,
    _definirRelogio: (fn) => { relogio = fn || (() => Date.now()); },
};
