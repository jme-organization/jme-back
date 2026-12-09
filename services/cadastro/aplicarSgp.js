// services/cadastro/aplicarSgp.js
// =====================================================
// Fila "Aplicar no SGP" (plano cliente-e-contrato, regra 5): mudanca feita no
// nosso cadastro que o SGP ainda precisa saber, para contrato cuja rede ainda e
// do SGP, e que a ponte nao cobre (ou esta desligada). E TAREFA MANUAL: alguem
// faz no SGP e marca feito. Fecha sozinha quando a copia mostra o SGP igual ao
// nosso (`fecharSeIgual`, chamado pelo detector de divergencia).
//
// Um item aberto por contrato+tipo: mudanca nova do mesmo tipo atualiza os
// campos do item (vale o ultimo), nao empilha.
// =====================================================
'use strict';

const M = require('./modelo');

const COL = M.COLECOES.pendenciasSgp;
// Fatia A3: 'rede' (login/MAC/IP/ONU do servico), 'endereco' e 'forma_cobranca'.
// Fatia A4: 'valor' (diferenciado, desconto/acrescimo, isencao) e 'excecoes'
// (nao suspende / nao cancela automatico) — campos que a copia nao tem: so fecha a mao.
// Fatia A5: 'titular' (troca de titular do contrato que o SGP conhece) — so fecha a mao.
const TIPOS = ['status', 'plano', 'vencimento', 'login', 'rede', 'endereco', 'forma_cobranca', 'valor', 'excecoes', 'titular', 'outro'];
const ESTADOS_FIM = ['feita', 'ignorada', 'fechada_auto'];

const idDoItem = (contratoId, tipo) => `${String(contratoId).replace(/[^A-Za-z0-9_.-]/g, '_')}-${tipo}`;

/**
 * Id e dados do item. `aberto` = ja existe um item aberto (so atualiza os
 * campos); senao nasce de novo. Usado por `abrir` e, dentro de transacao, pelo
 * cadastro de cliente novo (fatia A2), que grava o item junto com o contrato.
 */
function dadosItem({ contrato_id, cliente_id = null, pop_id = null, tipo, campos, descricao, ator = null, agoraISO = new Date().toISOString() }, { aberto = false } = {}) {
    if (!TIPOS.includes(tipo)) throw new Error(`tipo invalido: ${tipo}`);
    return {
        id: idDoItem(contrato_id, tipo),
        dados: {
            contrato_id: String(contrato_id), cliente_id, pop_id, tipo, campos, descricao,
            estado: 'aberta',
            atualizado_em: agoraISO,
            atualizado_por: ator?.nome || ator?.id || null,
            ...(aberto ? {} : { criado_em: agoraISO, criado_por: ator?.nome || ator?.id || null, concluido_em: null, concluido_por: null, nota: null }),
        },
    };
}

/** Abre (ou atualiza) o item aberto deste contrato+tipo. Devolve o id. */
async function abrir(db, pedido) {
    const { id } = dadosItem(pedido);
    const ref = db.collection(COL).doc(id);
    const atual = await ref.get();
    const aberto = atual.exists && !ESTADOS_FIM.includes(atual.data()?.estado);
    await ref.set(dadosItem(pedido, { aberto }).dados, { merge: true });
    return id;
}

async function listar(db, { estado = 'aberta', limite = 100 } = {}) {
    const lim = Math.min(Math.max(parseInt(limite, 10) || 100, 1), 200);
    const snap = await db.collection(COL).where('estado', '==', estado).limit(lim).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.atualizado_em || '').localeCompare(String(a.atualizado_em || '')));
}

/**
 * Feito no SGP (ou ignorado). Item ja fechado = 409. Revisao 2 do PR #79, item 5:
 * marcar 'feita' e aplicar o que esperava o SGP (`projetar_cobranca`, ex.: o login
 * novo na `senha` da lista de cobranca) na MESMA transacao — ou os dois, ou nada.
 * So no registro de cobranca que ainda segue este contrato; ignorar nao aplica.
 */
async function concluir(db, id, { estado = 'feita', nota = null, ator = null, agoraISO = new Date().toISOString() } = {}) {
    if (!['feita', 'ignorada'].includes(estado)) return { erro: 'estado_invalido' };
    if (!M.ID_SEGURO.test(String(id))) return { erro: 'nao_encontrado' };
    const ref = db.collection(COL).doc(String(id));
    return db.runTransaction(async (tx) => {
        const d = await tx.get(ref);
        if (!d.exists) return { erro: 'nao_encontrado' };
        const item = d.data() || {};
        if (ESTADOS_FIM.includes(item.estado)) return { erro: 'ja_concluida', item: { id, ...item } };
        const p = estado === 'feita' ? item.projetar_cobranca : null;
        let projetada = null;
        let refCob = null;
        let campos = null;
        if (p && p.cliente_id && M.ID_SEGURO.test(String(p.cliente_id)) && p.campos && typeof p.campos === 'object') {
            campos = Object.fromEntries(Object.entries(p.campos).filter(([k]) => k === 'senha'));
            if (Object.keys(campos).length) {
                const r = db.collection(M.COLECOES.cobranca).doc(String(p.cliente_id));
                const c = await tx.get(r);
                const dono = c.exists ? c.data()?.contrato_id : null;
                if (!c.exists) projetada = { cliente_id: String(p.cliente_id), pulado: 'registro_nao_existe' };
                else if (dono && String(dono) !== String(p.contrato_id)) projetada = { cliente_id: String(p.cliente_id), pulado: 'cobranca_de_outro_contrato' };
                else { refCob = r; projetada = { cliente_id: String(p.cliente_id), campos: Object.keys(campos) }; }
            }
        }
        const mudanca = {
            estado, concluido_em: agoraISO, concluido_por: ator?.nome || ator?.id || null,
            nota: typeof nota === 'string' ? nota.trim().slice(0, 300) || null : null,
        };
        tx.set(ref, mudanca, { merge: true });
        if (refCob) tx.update(refCob, { ...campos, atualizado_em: agoraISO });
        return { item: { id, ...item, ...mudanca }, ...(projetada ? { cobranca_projetada: projetada } : {}) };
    });
}

/** O SGP (no nosso vocabulario) ja mostra todos os campos que o item pedia? */
function itemCumprido(item, doSgp) {
    const campos = item?.campos || {};
    return Object.keys(campos).length > 0 && Boolean(doSgp)
        && Object.entries(campos).every(([k, v]) => String(doSgp[k] ?? '') === String(v ?? ''));
}

/**
 * Fecha como `fechada_auto` os itens abertos que a copia ja mostra cumpridos.
 * `itens` = de `listar` (uma consulta so); `doSgpPorContrato` = Map id -> campos.
 */
async function fecharCumpridos(db, itens, doSgpPorContrato, agoraISO = new Date().toISOString()) {
    const fechados = [];
    for (const item of itens) {
        if (item.estado !== 'aberta' || !itemCumprido(item, doSgpPorContrato.get(String(item.contrato_id)))) continue;
        await db.collection(COL).doc(item.id).set({
            estado: 'fechada_auto', concluido_em: agoraISO, concluido_por: 'copia do SGP', nota: 'A copia do SGP ja mostra o valor pedido.',
        }, { merge: true });
        fechados.push(item.id);
    }
    return fechados;
}

module.exports = { abrir, dadosItem, listar, concluir, itemCumprido, fecharCumpridos, idDoItem, TIPOS, ESTADOS_FIM, COLECAO: COL };
