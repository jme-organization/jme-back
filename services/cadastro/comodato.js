// services/cadastro/comodato.js
// =====================================================
// Fatia A5 (plano cliente-e-contrato, funcao 44 / catalogo EST-001, CTR-025):
// equipamento EMPRESTADO ao cliente, por contrato. NAO e estoque (fase S): so
// "qual ONU/roteador esta com quem" e a volta dele.
//
//   - `cad_comodato/<id>` { contrato_id, cliente_id, pop_id, tipo, modelo, serial,
//     mac, valor_reposicao_centavos, data_entrega, estado, historico, versao }.
//   - Estados: com_cliente -> recolhimento_aberto -> devolvido | perdido
//     (com_cliente -> devolvido/perdido direto tambem vale: o cliente trouxe).
//   - Serial unico entre os itens que ainda estao fora (com_cliente/recolhimento).
//   - Recolher abre a tarefa na fila de recolhimentos da A1 (`cad_recolhimentos`,
//     id `comodato-<item>`). O cancelamento com "abrir recolhimento" leva os itens
//     que estao com o cliente; concluir o recolhimento com `comodato_devolvido`
//     devolve os itens dele (services/cadastro/contratos.js).
//   - Contrato de POP de socio (registro do SGP) = so leitura.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const NC = require('./novoCliente');
const { ErroCadastro } = require('./contratos');
const { comChave, registroDoSgp } = require('./operacao');

const TIPOS_EQUIPAMENTO = ['onu', 'roteador', 'onu_roteador', 'antena', 'outro'];
const FORA = ['com_cliente', 'recolhimento_aberto'];
const FINAIS = ['devolvido', 'perdido'];
const MAX_HISTORICO = 30;

const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const BRT_MS = 3 * 60 * 60 * 1000;
const diaBrt = (v) => new Date((typeof v === 'number' ? v : Date.parse(v)) - BRT_MS).toISOString().slice(0, 10);

function normalizarItem(b) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], item: null };
    for (const k of Object.keys(b)) {
        if (!['chave', 'tipo', 'modelo', 'serial', 'mac', 'valor_reposicao_centavos', 'data_entrega', 'observacao'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    }
    if (NC.campoSecreto(b)) erros.push({ campo: NC.campoSecreto(b), mensagem: 'senha nao e gravada no nosso banco' });
    if (!TIPOS_EQUIPAMENTO.includes(b.tipo)) erros.push({ campo: 'tipo', mensagem: `tipo: ${TIPOS_EQUIPAMENTO.join('|')}` });
    const serial = texto(b.serial, 40)?.toUpperCase().replace(/\s+/g, '') || null;
    if (serial && !/^[A-Z0-9:_-]{4,40}$/.test(serial)) erros.push({ campo: 'serial', mensagem: 'serial: 4 a 40 letras/numeros' });
    const mac = texto(b.mac, 17)?.toUpperCase() || null;
    if (mac && !NC.MAC_OK.test(mac)) erros.push({ campo: 'mac', mensagem: 'MAC invalido' });
    if (!serial && !mac) erros.push({ campo: 'serial', mensagem: 'serial ou MAC obrigatorio (e o que identifica o equipamento na volta)' });
    const valor = b.valor_reposicao_centavos;
    if (valor !== undefined && valor !== null && (!Number.isInteger(valor) || valor < 0 || valor > 10000000)) erros.push({ campo: 'valor_reposicao_centavos', mensagem: 'centavos (0 a 10.000.000) ou null' });
    const data = b.data_entrega === undefined || b.data_entrega === null || b.data_entrega === '' ? null : b.data_entrega;
    if (data !== null && (typeof data !== 'string' || !NC.DATA_OK.test(data))) erros.push({ campo: 'data_entrega', mensagem: 'AAAA-MM-DD' });
    return {
        erros,
        item: {
            tipo: TIPOS_EQUIPAMENTO.includes(b.tipo) ? b.tipo : null, modelo: texto(b.modelo, 60), serial, mac,
            valor_reposicao_centavos: Number.isInteger(valor) ? valor : null, data_entrega: data, observacao: texto(b.observacao, 300),
        },
    };
}

function normalizarDevolucao(b) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], dev: null };
    for (const k of Object.keys(b)) if (!['chave', 'versao', 'estado', 'data', 'nota'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    if (!(Number.isInteger(b.versao) && b.versao >= 0)) erros.push({ campo: 'versao', mensagem: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
    const estado = b.estado === undefined ? 'devolvido' : b.estado;
    if (!FINAIS.includes(estado)) erros.push({ campo: 'estado', mensagem: `estado: ${FINAIS.join('|')}` });
    const data = b.data === undefined || b.data === null || b.data === '' ? null : b.data;
    if (data !== null && (typeof data !== 'string' || !NC.DATA_OK.test(data))) erros.push({ campo: 'data', mensagem: 'AAAA-MM-DD' });
    return { erros, dev: { estado, data, nota: texto(b.nota, 300) } };
}

function corpoParaAuditoria(tipo, corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    const chave = typeof b.chave === 'string' ? b.chave.slice(0, 100) : null;
    if (tipo === 'registrar') { const n = normalizarItem(b); return { chave, item: n.item, erros: n.erros.map((e) => e.campo) }; }
    if (tipo === 'devolver') { const n = normalizarDevolucao(b); return { chave, versao: Number.isInteger(b.versao) ? b.versao : null, devolucao: n.dev, erros: n.erros.map((e) => e.campo) }; }
    return { chave, versao: Number.isInteger(b.versao) ? b.versao : null, nota: texto(b.nota, 300) };
}

const evento = (acao, ator, quando, extra = {}) => ({ acao, em: quando, por: ator?.nome || ator?.id || 'painel', usuario_id: ator?.id ?? null, ...extra });
const comEvento = (atual, ev) => [...(Array.isArray(atual?.historico) ? atual.historico : []), ev].slice(-MAX_HISTORICO);
const idRecolhimento = (itemId) => `comodato-${String(itemId).replace(/[^A-Za-z0-9_.-]/g, '_')}`;

/** Itens que ainda estao com o cliente (ou esperando recolher) de um contrato. */
async function itensFora(db, contratoId, ler = (x) => x.get()) {
    const snap = await ler(db.collection(M.COLECOES.comodato).where('contrato_id', '==', String(contratoId)).limit(50));
    return snap.docs.map((d) => ({ id: d.id, ref: d.ref || db.collection(M.COLECOES.comodato).doc(d.id), ...d.data() })).filter((x) => FORA.includes(x.estado));
}

/**
 * Concluir recolhimento com `comodato_devolvido`: os itens do recolhimento que
 * ainda estao fora viram `devolvido`. So LE aqui; devolve `gravar(tx)`.
 */
async function prepararDevolucaoDoRecolhimento(db, ler, rec, recId, { ator, quando }) {
    const ids = Array.isArray(rec?.comodato_ids) ? rec.comodato_ids.filter((x) => M.ID_SEGURO.test(String(x))).slice(0, 50) : [];
    const itens = [];
    for (const id of ids) {
        const ref = db.collection(M.COLECOES.comodato).doc(String(id));
        const d = await ler(ref);
        if (d.exists && FORA.includes(d.data()?.estado)) itens.push({ id: String(id), ref, dados: d.data() });
    }
    return {
        ids: itens.map((i) => i.id),
        gravar: (tx) => {
            for (const i of itens) {
                tx.update(i.ref, {
                    estado: 'devolvido', devolvido_em: diaBrt(quando), versao: (Number(i.dados.versao) || 0) + 1, atualizado_em: quando,
                    historico: comEvento(i.dados, evento('devolvido', ator, quando, { recolhimento_id: recId })),
                });
            }
        },
    };
}

/** deps: { db, agora? }. */
function criarComodato({ db, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const invalido = (erros) => { if (erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros }); };

    async function contratoEditavel(ler, contratoId) {
        if (!M.ID_SEGURO.test(String(contratoId ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const d = await ler(col(M.COLECOES.contratos).doc(String(contratoId)));
        if (!d.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const c = d.data() || {};
        if (c.autoridade_registro !== 'nosso') throw registroDoSgp();
        return c;
    }

    async function listar(contratoId) {
        if (!M.ID_SEGURO.test(String(contratoId ?? ''))) return null;
        const c = await col(M.COLECOES.contratos).doc(String(contratoId)).get();
        if (!c.exists) return null;
        const snap = await col(M.COLECOES.comodato).where('contrato_id', '==', String(contratoId)).limit(50).get();
        const itens = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
        return { itens, com_cliente: itens.filter((i) => FORA.includes(i.estado)).length };
    }

    async function registrar(contratoId, corpo = {}, ator = null) {
        const n = normalizarItem(corpo);
        invalido(n.erros);
        const id = `q${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${contratoId}|${String(corpo.chave ?? '')}`).digest('hex').slice(0, 24)}`;
        return comChave(db, {
            tipo: 'comodato_registrar', alvo: contratoId, corpo, ator, agoraISO, normal: n.item,
            executar: async ({ ler, quando }) => {
                const c = await contratoEditavel(ler, contratoId);
                if (c.status === 'cancelado') throw new ErroCadastro(409, { erro: 'Contrato cancelado nao recebe equipamento novo.', codigo: 'contrato_cancelado' });
                for (const [campo, valor] of [['serial', n.item.serial], ['mac', n.item.mac]]) {
                    if (!valor) continue;
                    const dup = (await ler(col(M.COLECOES.comodato).where(campo, '==', valor).limit(10))).docs
                        .filter((d) => d.id !== id && FORA.includes(d.data()?.estado));
                    if (dup.length) throw new ErroCadastro(409, { erro: `Este ${campo} ja esta em comodato com outro contrato (${dup[0].data()?.contrato_id}).`, codigo: 'equipamento_em_comodato', contrato_id: dup[0].data()?.contrato_id ?? null });
                }
                const ref = col(M.COLECOES.comodato).doc(id);
                const dados = {
                    ...n.item, contrato_id: String(contratoId), cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null,
                    data_entrega: n.item.data_entrega || diaBrt(quando), estado: 'com_cliente', versao: 1,
                    historico: [evento('entregue', ator, quando)], criado_em: quando, atualizado_em: quando,
                };
                return {
                    campos: [{ campo: 'comodato', antes: null, depois: id }],
                    gravar: (tx) => tx.set(ref, dados),
                    resposta: { item: { id, ...dados } },
                };
            },
        });
    }

    async function lerItem(ler, contratoId, itemId, versao) {
        if (!M.ID_SEGURO.test(String(itemId ?? ''))) throw new ErroCadastro(404, { erro: 'Equipamento nao encontrado' });
        const ref = col(M.COLECOES.comodato).doc(String(itemId));
        const d = await ler(ref);
        if (!d.exists || String(d.data()?.contrato_id) !== String(contratoId)) throw new ErroCadastro(404, { erro: 'Equipamento nao encontrado' });
        const atual = d.data() || {};
        if (Number(versao) !== Number(atual.versao ?? 0)) throw new ErroCadastro(409, { erro: 'Alguem mudou este equipamento agora. Confira e tente de novo.', codigo: 'versao', atual: { id: String(itemId), ...atual } });
        return { ref, atual };
    }

    /** Abre a tarefa de recolher este equipamento na fila da A1. */
    async function recolher(contratoId, itemId, corpo = {}, ator = null) {
        if (!(Number.isInteger(corpo?.versao) && corpo.versao >= 0)) throw new ErroCadastro(400, { erro: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
        const nota = texto(corpo.nota, 300);
        return comChave(db, {
            tipo: 'comodato_recolher', alvo: itemId, corpo, ator, agoraISO, normal: { versao: corpo.versao, nota },
            executar: async ({ ler, quando }) => {
                const c = await contratoEditavel(ler, contratoId);
                const { ref, atual } = await lerItem(ler, contratoId, itemId, corpo.versao);
                if (atual.estado !== 'com_cliente') throw new ErroCadastro(409, { erro: `Equipamento ${atual.estado}: nada a recolher.`, codigo: 'estado_invalido', estado: atual.estado });
                const rid = idRecolhimento(itemId);
                const refRec = col(M.COLECOES.recolhimentos).doc(rid);
                const rec = await ler(refRec);
                const reabrir = !rec.exists || rec.data()?.estado !== 'aberto';
                const versao = (Number(atual.versao) || 0) + 1;
                return {
                    campos: [{ campo: 'estado', antes: atual.estado, depois: 'recolhimento_aberto' }],
                    gravar: (tx) => {
                        if (reabrir) {
                            tx.set(refRec, {
                                contrato_id: String(contratoId), cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null,
                                equipamentos: [{ serial: atual.serial ?? null, mac: atual.mac ?? null, tipo: atual.tipo ?? null, modelo: atual.modelo ?? null }],
                                comodato_ids: [String(itemId)], motivo: 'comodato', estado: 'aberto', criado_em: quando, criado_por: ator?.nome || ator?.id || 'painel',
                                concluido_em: null, concluido_por: null, nota,
                            });
                        }
                        tx.update(ref, { estado: 'recolhimento_aberto', recolhimento_id: rid, versao, atualizado_em: quando, historico: comEvento(atual, evento('recolhimento_aberto', ator, quando, { recolhimento_id: rid, nota })) });
                    },
                    resposta: { item: { id: String(itemId), ...atual, estado: 'recolhimento_aberto', recolhimento_id: rid, versao }, recolhimento: { id: rid, estado: 'aberto', ja_existia: !reabrir } },
                };
            },
        });
    }

    /** O equipamento voltou (ou se perdeu). Fecha o recolhimento proprio dele, se aberto. */
    async function devolver(contratoId, itemId, corpo = {}, ator = null) {
        const n = normalizarDevolucao(corpo);
        invalido(n.erros);
        return comChave(db, {
            tipo: 'comodato_devolver', alvo: itemId, corpo, ator, agoraISO, normal: { ...n.dev, versao: corpo.versao },
            executar: async ({ ler, quando }) => {
                await contratoEditavel(ler, contratoId);
                const { ref, atual } = await lerItem(ler, contratoId, itemId, corpo.versao);
                if (!FORA.includes(atual.estado)) throw new ErroCadastro(409, { erro: `Equipamento ja ${atual.estado}.`, codigo: 'estado_invalido', estado: atual.estado });
                const refRec = col(M.COLECOES.recolhimentos).doc(idRecolhimento(itemId));
                const rec = await ler(refRec);
                const fecharRec = rec.exists && rec.data()?.estado === 'aberto';
                const versao = (Number(atual.versao) || 0) + 1;
                const quandoDia = n.dev.data || diaBrt(quando);
                const mudanca = {
                    estado: n.dev.estado, versao, atualizado_em: quando,
                    ...(n.dev.estado === 'devolvido' ? { devolvido_em: quandoDia } : { perdido_em: quandoDia }),
                    historico: comEvento(atual, evento(n.dev.estado, ator, quando, { nota: n.dev.nota, data: quandoDia })),
                };
                return {
                    campos: [{ campo: 'estado', antes: atual.estado, depois: n.dev.estado }],
                    gravar: (tx) => {
                        tx.update(ref, mudanca);
                        if (fecharRec) tx.set(refRec, { estado: 'concluido', concluido_em: quando, concluido_por: ator?.nome || ator?.id || 'painel', nota: `Equipamento ${n.dev.estado} (comodato).` }, { merge: true });
                    },
                    resposta: { item: { id: String(itemId), ...atual, ...mudanca }, recolhimento_fechado: fecharRec ? refRec.id : null },
                };
            },
        });
    }

    return { listar, registrar, recolher, devolver };
}

module.exports = {
    criarComodato, itensFora, prepararDevolucaoDoRecolhimento, normalizarItem, normalizarDevolucao, corpoParaAuditoria,
    TIPOS_EQUIPAMENTO, FORA, FINAIS, idRecolhimento,
};
