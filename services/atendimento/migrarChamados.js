// services/atendimento/migrarChamados.js
// =====================================================
// Copia os chamados ABERTOS e EM ATENDIMENTO (`chamados`) para `atd_ocorrencias`
// (plano ocorrencias-e-os, §7). Regras:
//   - SIMULA por padrao (`gravar: false`): so conta e mostra o que faria.
//   - Idempotente: o id da ocorrencia e `mig-chamados-<id do chamado>`; rodar de
//     novo nao duplica (a transacao confere se ja existe) e nao gasta protocolo.
//   - NUNCA apaga nem muda o status do chamado: so acrescenta `migrado_para`
//     (a colecao velha continua lida pelo /api/chamados do painel de hoje).
//   - Fechados ficam onde estao (historico, so leitura).
//   - Numero `@lid` (id interno do WhatsApp, nao e telefone): `telefone` null,
//     `conversa_numero` guardado (revisao do PR #85, item 8).
//   - POP (item 9): o numero casa pelos ultimos 8 digitos com um cliente da lista
//     de cobranca (`clientes.telefones_sufixo`) ou do cadastro (`cad_clientes`,
//     celulares/telefones com e sem o 55); vale o pop_id dos contratos dele se der
//     UM POP so (e o cliente, se der um so). Senao null: so quem ve todos os POPs.
//   - Rodar com --gravar so na virada da E5 (plano, "Como se prova").
//   - Nada de mensagem, rede ou SGP.
// =====================================================
'use strict';

const CFG = require('./config');
const OC = require('./ocorrencias');

const STATUS_MIGRAVEIS = ['aberto', 'em_atendimento'];
const PARA_STATUS = { aberto: 'aberta', em_atendimento: 'em_atendimento' };
const LOTE = 200;

const idMigrado = (chamadoId) => `mig-chamados-${chamadoId}`;
const isoDe = (v, reserva) => {
    if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
    if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
    if (v && typeof v.toDate === 'function') { try { return v.toDate().toISOString(); } catch (_) { /* reserva */ } }
    return reserva;
};

/** Numero do chamado: { conversa, telefone } (telefone null para @lid). */
function numeroDe(bruto) {
    const s = String(bruto ?? '');
    const conversa = s.replace(/@.*$/, '').replace(/\D/g, '') || null;
    const lid = /@lid$/i.test(s.trim());
    return { conversa, telefone: lid || !conversa ? null : conversa.slice(0, 13) };
}

/**
 * Cliente e POP pelo telefone (ultimos 8 digitos). So leitura, com limite.
 * Ambiguo (dois clientes ou dois POPs) = null no que for ambiguo.
 */
async function ligacaoPorTelefone(db, telefone) {
    const vazio = { cliente_id: null, pop_id: null };
    if (!telefone || telefone.length < 10) return vazio;
    const suf = telefone.slice(-8);
    const contratos = [];
    const cob = await db.collection('clientes').where('telefones_sufixo', 'array-contains', suf).limit(5).get();
    for (const d of cob.docs) {
        const ks = await db.collection('cad_contratos').where('cobranca_cliente_id', '==', d.id).limit(5).get();
        contratos.push(...ks.docs.map((k) => k.data() || {}));
    }
    // cad_clientes nao tem campo de sufixo: casa o numero inteiro com e sem o 55
    // e confere os 8 finais.
    const variantes = [...new Set([telefone, telefone.startsWith('55') ? telefone.slice(2) : `55${telefone}`])];
    const clientes = new Set();
    for (const campo of ['contatos.celulares', 'contatos.telefones']) {
        const snap = await db.collection('cad_clientes').where(campo, 'array-contains-any', variantes).limit(5).get();
        for (const d of snap.docs) clientes.add(d.id);
    }
    for (const id of clientes) {
        const ks = await db.collection('cad_contratos').where('cliente_id', '==', id).limit(20).get();
        contratos.push(...ks.docs.map((k) => k.data() || {}));
    }
    for (const k of contratos) if (k.cliente_id !== undefined && k.cliente_id !== null) clientes.add(String(k.cliente_id));
    const pops = new Set(contratos.map((k) => k.pop_id).filter((p) => p !== undefined && p !== null).map(String));
    return {
        cliente_id: clientes.size === 1 ? [...clientes][0] : null,
        pop_id: pops.size === 1 ? [...pops][0] : null,
    };
}

/** O que a ocorrencia recebe de um chamado (sem protocolo nem versao). */
function mapear(id, c, sla, agoraISO, lig = { cliente_id: null, pop_id: null }) {
    const { conversa, telefone } = numeroDe(c.numero);
    const criada = isoDe(c.aberto_em, agoraISO);
    const status = PARA_STATUS[c.status] || 'aberta';
    return {
        cliente_id: lig.cliente_id, contrato_id: null, pop_id: lig.pop_id, pop: lig.pop ?? null,
        tipo: 'outro', setor: 'suporte', origem: 'whatsapp', prioridade: 'normal', classificacoes: [],
        descricao: String(c.motivo || 'Chamado antigo (sem motivo)').slice(0, 2000),
        obs_interna: null,
        contato: { nome: c.nome ? String(c.nome).slice(0, 80) : null, telefone },
        conversa_numero: conversa,
        prazo_em: OC.prazoDe(criada, 'normal', sla),
        status, em_aberto: true,
        responsavel_id: null, responsavel_nome: null,
        os_ids: [], grupo_id: null, solucao: null, motivo_cancelamento: null,
        criada_por: { id: 'migracao', nome: 'Migracao de chamados' }, criada_em: criada, atualizada_em: agoraISO, encerrada_em: null,
        legado: { colecao: 'chamados', id: String(id) },
    };
}

/**
 * @returns {{ gravar, lidos, migraveis, ja_migrados, migrados, itens: [{chamado, ocorrencia, protocolo?, status}] }}
 */
async function migrarChamados(db, { gravar = false, agora = () => Date.now(), log = () => {}, popPorId = null } = {}) {
    const sla = await CFG.ler(db, 'sla', agora());
    const resumo = { gravar, lidos: 0, migraveis: 0, ja_migrados: 0, migrados: 0, itens: [] };
    for (const status of STATUS_MIGRAVEIS) {
        let depois = null;
        for (;;) {
            let q = db.collection('chamados').where('status', '==', status).orderBy('__name__');
            if (depois) q = q.startAfter(depois);
            const snap = await q.limit(LOTE).get();
            for (const d of snap.docs) {
                resumo.lidos++;
                const c = d.data() || {};
                const ocId = idMigrado(d.id);
                const ocRef = db.collection(OC.COLECAO).doc(ocId);
                if (c.migrado_para?.id) {
                    resumo.ja_migrados++;
                    resumo.itens.push({ chamado: d.id, ocorrencia: c.migrado_para.id, protocolo: c.migrado_para.protocolo ?? null, status: 'ja_migrado' });
                    continue;
                }
                resumo.migraveis++;
                const lig = await ligacaoPorTelefone(db, numeroDe(c.numero).telefone);
                if (lig.pop_id !== null && popPorId) lig.pop = (await popPorId(db, lig.pop_id))?.nome ?? null;
                if (!gravar) {
                    resumo.itens.push({ chamado: d.id, ocorrencia: ocId, pop_id: lig.pop_id, status: 'simulado' });
                    continue;
                }
                const agoraMs = agora();
                const agoraISO = new Date(agoraMs).toISOString();
                const dados = mapear(d.id, c, sla, agoraISO, lig);
                const ano = OC.anoBrt(Date.parse(dados.criada_em));
                const contRef = db.collection(OC.CONTADORES).doc(String(ano));
                const chRef = db.collection('chamados').doc(d.id);
                const r = await db.runTransaction(async (tx) => {
                    const ja = await tx.get(ocRef);
                    if (ja.exists) {
                        // Rodada anterior gravou a ocorrencia e caiu antes de marcar: so marca.
                        const protocolo = ja.data()?.protocolo ?? null;
                        tx.set(chRef, { migrado_para: { colecao: OC.COLECAO, id: ocId, protocolo, em: agoraISO } }, { merge: true });
                        return { protocolo, novo: false };
                    }
                    const cont = await tx.get(contRef);
                    const n = Number(cont.exists ? cont.data()?.ultimo ?? 0 : 0) + 1;
                    const protocolo = OC.protocoloDe(ano, n);
                    tx.set(contRef, { ultimo: n, atualizado_em: agoraISO });
                    tx.set(ocRef, { protocolo, ...dados, versao: 1 });
                    tx.set(ocRef.collection(OC.SUB_EVENTOS).doc('e0-migrada'), {
                        tipo: 'migrada', para: dados.status, texto: `Copiada do chamado ${d.id}`,
                        por: dados.criada_por, em: agoraISO,
                    });
                    tx.set(chRef, { migrado_para: { colecao: OC.COLECAO, id: ocId, protocolo, em: agoraISO } }, { merge: true });
                    return { protocolo, novo: true };
                });
                if (r.novo) resumo.migrados++;
                else resumo.ja_migrados++;
                resumo.itens.push({ chamado: d.id, ocorrencia: ocId, protocolo: r.protocolo, status: r.novo ? 'migrado' : 'ja_migrado' });
                log(`${d.id} -> ${r.protocolo}`);
            }
            if (snap.size < LOTE) break;
            depois = snap.docs[snap.docs.length - 1];
        }
    }
    return resumo;
}

module.exports = { migrarChamados, mapear, numeroDe, ligacaoPorTelefone, idMigrado, STATUS_MIGRAVEIS };
