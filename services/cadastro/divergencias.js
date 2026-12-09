// services/cadastro/divergencias.js
// =====================================================
// Detector de divergencia (fatia A1, decisao 1 do dono): para contrato cujo
// REGISTRO e nosso (POP JME), compara o nosso cadastro com a copia diaria do
// SGP e lista "o SGP mudou X". Nada e sobrescrito sozinho: o dono aceita (o
// valor do SGP vem para o nosso) ou ignora (aquele valor do SGP para de aparecer).
//
// GET nao escreve (revisao do PR #74, item 7): a lista so APONTA os itens de
// "Aplicar no SGP" que a copia ja mostra cumpridos; quem fecha e `fecharCumpridos`
// (POST do painel, recortado pelo POP de quem chama, ou a importacao com --gravar).
// Aceitar passa pela maquina de status (item 5) e exige registro nosso.
// Leitura paginada (contratos `nosso` em paginas, `getAll` para a copia).
// =====================================================
'use strict';

const M = require('./modelo');
const { dadosContrato, divergenciasDe, CAMPOS_DIVERGENCIA } = require('./importar');
const aplicarSgp = require('./aplicarSgp');
const { ErroCadastro } = require('./contratos');

async function lerVarios(db, colecao, ids) {
    const unicos = [...new Set(ids.filter((x) => x && M.ID_SEGURO.test(String(x))).map(String))];
    const mapa = new Map();
    for (let i = 0; i < unicos.length; i += 100) {
        const refs = unicos.slice(i, i + 100).map((id) => db.collection(colecao).doc(id));
        const docs = typeof db.getAll === 'function' ? await db.getAll(...refs) : await Promise.all(refs.map((r) => r.get()));
        for (const d of docs) if (d.exists) mapa.set(d.id, d.data());
    }
    return mapa;
}

async function planosSgp(db) {
    const snap = await db.collection('sgp_planos').limit(100).get();
    return new Map(snap.docs.map((d) => [String(d.data()?.id ?? d.id), d.data()]));
}

/** O contrato como a copia do SGP o ve, no nosso vocabulario (null = fora da copia). */
function comoSgp(k, cliente, planos) {
    if (!k) return null;
    const entrada = (cliente?.contratos || []).find((x) => String(x?.id_contrato ?? x?.id) === String(k.id_contrato ?? k.id)) || null;
    return dadosContrato(k, entrada, planos);
}

// Ligacao com a lista de cobranca em revisao (item 12): resolve-se aqui tambem.
const CAMPO_LIGACAO = 'cobranca_cliente_id';
const CAMPOS_ACEITAVEIS = [...CAMPOS_DIVERGENCIA, CAMPO_LIGACAO];

const ignorada = (c, campo, valorSgp) => {
    const ig = c?.divergencias_ignoradas;
    return Boolean(ig && Object.prototype.hasOwnProperty.call(ig, campo) && String(ig[campo]) === String(valorSgp ?? ''));
};

async function listar(db, { limite = 100, cursor = null, agoraISO = new Date().toISOString() } = {}) {
    const lim = Math.min(Math.max(parseInt(limite, 10) || 100, 1), 300);
    let q = db.collection(M.COLECOES.contratos).where('autoridade_registro', '==', 'nosso').orderBy('__name__');
    if (cursor) q = q.startAfter(String(cursor));
    const snap = await q.limit(lim).get();
    const nossos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const copias = await lerVarios(db, 'sgp_contratos', nossos.map((c) => c.sgp_contrato_id || c.id));
    const clientes = await lerVarios(db, 'sgp_clientes', [...copias.values()].map((k) => k.id_cliente));
    const planos = await planosSgp(db);

    const itens = [];
    const doSgpPorContrato = new Map();
    let foraDaCopia = 0;
    for (const c of nossos) {
        const k = copias.get(String(c.sgp_contrato_id || c.id));
        if (!k) { if (c.origem === 'sgp') foraDaCopia++; continue; }
        const doSgp = comoSgp(k, clientes.get(String(k.id_cliente)), planos);
        doSgpPorContrato.set(c.id, doSgp);
        for (const d of divergenciasDe(c, doSgp)) {
            if (ignorada(c, d.campo, d.sgp)) continue;
            itens.push({ contrato_id: c.id, cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null, versao: c.versao ?? null, ...d });
        }
    }
    // Revisao 2, item 6/7: ligacoes em revisao e painel-na-frente-da-copia valem
    // para QUALQUER autoridade — consultas proprias (com limit), so na 1a pagina.
    if (!cursor) {
        const [lig, pai] = await Promise.all([
            db.collection(M.COLECOES.contratos).where('cobranca_ligacao_em_revisao', '!=', null).limit(200).get(),
            db.collection(M.COLECOES.contratos).where('divergencia_painel', '!=', null).limit(200).get(),
        ]);
        for (const d of lig.docs) {
            const c = { id: d.id, ...d.data() };
            if (!c.cobranca_ligacao_em_revisao) continue;
            itens.push({
                contrato_id: c.id, cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null, versao: c.versao ?? null,
                campo: CAMPO_LIGACAO, nosso: c.cobranca_cliente_id ?? null, sgp: c.cobranca_ligacao_em_revisao.agora ?? null,
                motivo: c.cobranca_ligacao_em_revisao.motivo ?? null, autoridade_registro: c.autoridade_registro ?? null,
            });
        }
        for (const d of pai.docs) {
            const c = { id: d.id, ...d.data() };
            if (!c.divergencia_painel || c.autoridade_registro === 'nosso') continue;   // nosso ja saiu acima
            if (ignorada(c, 'status', c.divergencia_painel.sgp)) continue;
            itens.push({
                contrato_id: c.id, cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null, versao: c.versao ?? null,
                campo: 'status', nosso: c.status ?? null, sgp: c.divergencia_painel.sgp ?? null, motivo: 'painel_mais_novo',
                autoridade_registro: c.autoridade_registro ?? null,
            });
        }
    }
    // So APONTA (com POP, para a rota recortar pelo acesso de quem pede).
    const abertos = await aplicarSgp.listar(db, { estado: 'aberta', limite: 200 });
    const cumpridos = abertos.filter((i) => aplicarSgp.itemCumprido(i, doSgpPorContrato.get(String(i.contrato_id))))
        .map((i) => ({ id: i.id, contrato_id: i.contrato_id, pop_id: i.pop_id ?? null }));
    return {
        itens,
        lidos: nossos.length,
        fora_da_copia: foraDaCopia,
        aplicar_no_sgp_cumpridos: cumpridos,
        proximo: nossos.length === lim ? nossos[nossos.length - 1].id : null,
    };
}

/**
 * Aceitar: o valor do SGP passa a ser o nosso. Status passa pela mesma
 * transacao do painel em modo 'sgp' (historico + projecao na cobranca).
 */
/**
 * Revisao do PR #76, item 13: o painel manda o `valor` do SGP que a pessoa VIU.
 * O servidor rele a copia; se mudou desde a tela, 409 `valor_mudou` (com o atual)
 * e nada e aplicado. A resposta traz o `valor` aplicado.
 */
const mesmoValor = (a, b) => String(a ?? '') === String(b ?? '');
const valorMudou = (valor) => new ErroCadastro(409, { erro: 'O valor do SGP mudou desde que a tela foi aberta. Recarregue e confira.', codigo: 'valor_mudou', atual: valor ?? null });

async function aceitar(db, cadastro, contratoId, { campo, versao, motivo_id = null, valor: visto } = {}, ator = null, agoraISO = new Date().toISOString()) {
    if (!CAMPOS_ACEITAVEIS.includes(campo)) throw new ErroCadastro(400, { erro: `campo deve ser ${CAMPOS_ACEITAVEIS.join('|')}` });
    if (visto === undefined) throw new ErroCadastro(400, { erro: 'valor (o do SGP que aparece na tela) e obrigatorio', codigo: 'valor_obrigatorio' });
    if (!M.ID_SEGURO.test(String(contratoId ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
    const ref = db.collection(M.COLECOES.contratos).doc(String(contratoId));
    const atual = await ref.get();
    if (!atual.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
    const c = atual.data();
    // Ligacao em revisao vale para qualquer autoridade: resolve ANTES da trava do registro.
    if (campo === CAMPO_LIGACAO) return aceitarLigacao(db, ref, contratoId, versao, ator, agoraISO, visto);
    // Contrato do socio so tem divergencia de status quando o painel ficou na frente da copia.
    const painelNaFrente = c.autoridade_registro !== 'nosso' && campo === 'status' && Boolean(c.divergencia_painel);
    if (c.autoridade_registro !== 'nosso' && !painelNaFrente) throw new ErroCadastro(409, { erro: 'Divergencia so se aceita em contrato de registro nosso (o do socio ja vem da copia)', codigo: 'registro_do_sgp' });
    const k = (await lerVarios(db, 'sgp_contratos', [c.sgp_contrato_id || contratoId])).get(String(c.sgp_contrato_id || contratoId));
    if (!k) throw new ErroCadastro(409, { erro: 'O contrato nao esta na copia do SGP', codigo: 'fora_da_copia' });
    const cli = (await lerVarios(db, 'sgp_clientes', [k.id_cliente])).get(String(k.id_cliente));
    const doSgp = comoSgp(k, cli, await planosSgp(db));
    const valor = doSgp[campo] ?? null;
    if (!mesmoValor(valor, visto)) throw valorMudou(valor);
    if (String(valor ?? '') === String(c[campo] ?? '')) throw new ErroCadastro(409, { erro: 'Ja esta igual ao SGP', codigo: 'sem_mudanca' });

    if (campo === 'status') {
        if (!valor) throw new ErroCadastro(409, { erro: 'Status do SGP desconhecido: nao da para aceitar', codigo: 'status_desconhecido' });
        // Revisao do PR #76, item 14: cancelamento nunca entra por divergencia. Vai
        // pelo fluxo de cancelar (confirmacao digitada, parcelas Efi, ONU, recolhimento).
        if (valor === 'cancelado') {
            throw new ErroCadastro(409, { erro: 'O SGP mostra este contrato cancelado: cancele pelo fluxo de cancelamento (confirmacao e efeitos), nao por divergencia.', codigo: 'usar_cancelamento' });
        }
        // Pela maquina de estados: cancelado nao volta, transicao invalida = 409.
        const r = await cadastro.aplicarStatus(contratoId, { para: valor, versao, motivo_id, modo: 'divergencia' }, ator);
        return { ok: true, contrato_id: String(contratoId), campo, valor, versao: r.contrato.versao, cobranca: r.cobranca };
    }
    return db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const d = s.data();
        if (versao === undefined || versao === null || Number(versao) !== Number(d.versao)) {
            throw new ErroCadastro(409, { erro: 'Alguem mudou este contrato agora. Recarregue e confira.', codigo: 'versao', atual: { versao: d.versao ?? null } });
        }
        const nova = (Number(d.versao) || 0) + 1;
        const mudanca = { [campo]: valor, versao: nova, atualizado_em: agoraISO, atualizado_por: ator?.nome || ator?.id || 'painel' };
        if (campo === 'pop_id') mudanca.autoridade_registro = M.autoridadeRegistro(valor);
        tx.update(ref, mudanca);
        return { ok: true, contrato_id: String(contratoId), campo, valor, versao: nova };
    });
}

/** Ligacao em revisao aceita: passa a valer o que a importacao achou (pode ser nenhuma). */
async function aceitarLigacao(db, ref, contratoId, versao, ator, agoraISO, visto) {
    return db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const d = s.data();
        if (!d.cobranca_ligacao_em_revisao) throw new ErroCadastro(409, { erro: 'A ligacao nao esta em revisao', codigo: 'sem_mudanca' });
        if (!mesmoValor(d.cobranca_ligacao_em_revisao.agora, visto)) throw valorMudou(d.cobranca_ligacao_em_revisao.agora);
        // Revisao 2, item 4: com parcela Efi pendente de cancelar, a ligacao nao muda.
        if (d.efeitos_cancelamento?.efi_pendente) {
            throw new ErroCadastro(409, { erro: 'Ha cancelamento de parcelas Efi pendente neste contrato: conclua (/cancelar) antes de mexer na ligacao.', codigo: 'efi_pendente' });
        }
        if (versao === undefined || versao === null || Number(versao) !== Number(d.versao)) {
            throw new ErroCadastro(409, { erro: 'Alguem mudou este contrato agora. Recarregue e confira.', codigo: 'versao', atual: { versao: d.versao ?? null } });
        }
        const novo = d.cobranca_ligacao_em_revisao.agora ?? null;
        const nova = (Number(d.versao) || 0) + 1;
        tx.update(ref, {
            cobranca_cliente_id: novo, cobrado_pelo_painel: Boolean(novo), cobranca_ligacao_em_revisao: null,
            versao: nova, atualizado_em: agoraISO, atualizado_por: ator?.nome || ator?.id || 'painel',
        });
        return { ok: true, contrato_id: String(contratoId), campo: CAMPO_LIGACAO, valor: novo, versao: nova };
    });
}

/**
 * Fecha como `fechada_auto` os itens abertos de "Aplicar no SGP" que a copia ja
 * mostra cumpridos. `permitido(item)` recorta pelo POP de quem pediu.
 */
async function fecharCumpridos(db, { permitido = async () => true, agoraISO = new Date().toISOString() } = {}) {
    const abertos = await aplicarSgp.listar(db, { estado: 'aberta', limite: 200 });
    const meus = [];
    for (const i of abertos) if (await permitido(i)) meus.push(i);
    const copias = await lerVarios(db, 'sgp_contratos', meus.map((i) => i.contrato_id));
    const clientes = await lerVarios(db, 'sgp_clientes', [...copias.values()].map((k) => k.id_cliente));
    const planos = await planosSgp(db);
    const doSgp = new Map();
    for (const i of meus) {
        const k = copias.get(String(i.contrato_id));
        if (k) doSgp.set(String(i.contrato_id), comoSgp(k, clientes.get(String(k.id_cliente)), planos));
    }
    return aplicarSgp.fecharCumpridos(db, meus, doSgp, agoraISO);
}

/** Ignorar: AQUELE valor do SGP para de aparecer (um valor diferente volta a aparecer). */
async function ignorar(db, contratoId, { campo } = {}, ator = null, agoraISO = new Date().toISOString()) {
    if (!CAMPOS_DIVERGENCIA.includes(campo)) throw new ErroCadastro(400, { erro: `campo deve ser ${CAMPOS_DIVERGENCIA.join('|')}` });
    if (!M.ID_SEGURO.test(String(contratoId ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
    const ref = db.collection(M.COLECOES.contratos).doc(String(contratoId));
    const atual = await ref.get();
    if (!atual.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
    const c = atual.data();
    if (c.autoridade_registro !== 'nosso') {
        // Socio: so a divergencia "painel na frente da copia" se ignora (fica o do painel).
        if (campo !== 'status' || !c.divergencia_painel) throw new ErroCadastro(409, { erro: 'Divergencia so existe em contrato de registro nosso', codigo: 'registro_do_sgp' });
        const divergencias_ignoradas = { ...(c.divergencias_ignoradas || {}), status: String(c.divergencia_painel.sgp ?? '') };
        await ref.set({ divergencias_ignoradas, atualizado_em: agoraISO, atualizado_por: ator?.nome || ator?.id || 'painel' }, { merge: true });
        return { ok: true, contrato_id: String(contratoId), campo, ignorado: divergencias_ignoradas.status };
    }
    const k = (await lerVarios(db, 'sgp_contratos', [c.sgp_contrato_id || contratoId])).get(String(c.sgp_contrato_id || contratoId));
    if (!k) throw new ErroCadastro(409, { erro: 'O contrato nao esta na copia do SGP', codigo: 'fora_da_copia' });
    const cli = (await lerVarios(db, 'sgp_clientes', [k.id_cliente])).get(String(k.id_cliente));
    const valor = comoSgp(k, cli, await planosSgp(db))[campo] ?? null;
    const divergencias_ignoradas = { ...(c.divergencias_ignoradas || {}), [campo]: String(valor ?? '') };
    await ref.set({ divergencias_ignoradas, atualizado_em: agoraISO, atualizado_por: ator?.nome || ator?.id || 'painel' }, { merge: true });
    return { ok: true, contrato_id: String(contratoId), campo, ignorado: String(valor ?? '') };
}

module.exports = { listar, aceitar, ignorar, fecharCumpridos, CAMPOS_ACEITAVEIS };
