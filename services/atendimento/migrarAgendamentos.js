// services/atendimento/migrarAgendamentos.js
// =====================================================
// Copia os agendamentos FUTUROS e nao concluidos (`agendamentos`, status
// 'agendado', data de hoje em diante em BRT) para uma ocorrencia + uma OS
// (plano ocorrencias-e-os, secao 7; fatia E2). Regras:
//   - SIMULA por padrao (`gravar: false`): so conta e mostra o que faria.
//   - Idempotente: ids `mig-agendamentos-<id>` na ocorrencia e na OS; rodar de
//     novo nao duplica nem gasta numero (a transacao confere se ja existe).
//   - NUNCA apaga nem muda o status do agendamento: so acrescenta `migrado_para`
//     (a tela /agendamentos de hoje continua lendo a colecao velha).
//   - Passados (data antes de hoje) e concluidos/cancelados ficam onde estao.
//   - A OS nasce `aberta` com a agenda (dia + janela) ja preenchida e SEM
//     tecnico: agendamento antigo nao tem tecnico, e OS `agendada` exige um.
//     Quem despacha escolhe o tecnico e confirma pelo "agendar". Periodo
//     'noite' vira janela 'horario' as 18:00.
//   - Cliente/contrato/POP: o `cliente_id` do agendamento (lista de cobranca)
//     casa com UM contrato (`cad_contratos.cobranca_cliente_id`); senao vale a
//     regra do telefone da migracao dos chamados (ultimos 8 digitos, so se der
//     um POP so). Sem casamento = POP null: so quem ve todos os POPs enxerga.
//     OS sem contrato ganha `sem_contrato: true` e sai listada no relatorio.
//   - Prazo, criacao e o ano do numero/protocolo sao os da MIGRACAO (a OS nasce
//     agora); a data original do agendamento fica em `legado.criado_em`.
//   - Rodar com --gravar so na virada, junto com a tela nova de OS no painel.
//   - Nada de mensagem, rede ou SGP.
// =====================================================
'use strict';

const CFG = require('./config');
const OC = require('./ocorrencias');
const OS = require('./os');
const { ligacaoPorTelefone, numeroDe: numeroDoChamado } = require('./migrarChamados');

const LOTE = 200;
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;
const DATA_OK = /^\d{4}-\d{2}-\d{2}$/;
const JANELA_DO_PERIODO = {
    manha: { janela: 'manha', hora: null },
    tarde: { janela: 'tarde', hora: null },
    noite: { janela: 'horario', hora: '18:00' },
};
const AUTOR = { id: 'migracao', nome: 'Migracao de agendamentos' };

const idMigrado = (agendamentoId) => `mig-agendamentos-${agendamentoId}`;
const isoDe = (v, reserva) => {
    if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
    if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
    if (v && typeof v.toDate === 'function') { try { return v.toDate().toISOString(); } catch (_) { /* reserva */ } }
    return reserva;
};

/** Contrato/cliente/POP do agendamento. So leitura, com limite. */
async function ligacaoDoAgendamento(db, a) {
    const cobrancaId = a.cliente_id === undefined || a.cliente_id === null ? '' : String(a.cliente_id);
    if (ID_SEGURO.test(cobrancaId)) {
        const ks = await db.collection('cad_contratos').where('cobranca_cliente_id', '==', cobrancaId).limit(5).get();
        if (ks.size === 1) {
            const k = ks.docs[0].data() || {};
            return {
                contrato_id: ks.docs[0].id,
                cliente_id: k.cliente_id === undefined || k.cliente_id === null ? null : String(k.cliente_id),
                pop_id: k.pop_id === undefined || k.pop_id === null ? null : String(k.pop_id),
                endereco: k.endereco_instalacao ?? null,
            };
        }
    }
    const lig = await ligacaoPorTelefone(db, numeroDoChamado(a.numero).telefone);
    return { contrato_id: null, cliente_id: lig.cliente_id, pop_id: lig.pop_id, endereco: null };
}

/** Ocorrencia e OS que um agendamento vira (sem protocolo/numero nem versao). */
function mapear(id, a, lig, sla, agoraISO) {
    const { conversa, telefone } = numeroDoChamado(a.numero);
    // A OS nasce agora: prazo e ano do numero contam da migracao, nao do agendamento.
    const criada = agoraISO;
    const periodo = String(a.periodo ?? '');
    const jp = JANELA_DO_PERIODO[periodo] || JANELA_DO_PERIODO.manha;
    const agenda = { data: String(a.data), janela: jp.janela, hora: jp.hora };
    const nome = a.cliente_nome ? String(a.cliente_nome).slice(0, 80) : null;
    const enderecoTexto = a.endereco ? String(a.endereco).slice(0, 300) : null;
    const descricao = `Agendamento antigo (${periodo || 'sem periodo'}) copiado para a OS. Escolha o tecnico e confirme a agenda.`
        + (enderecoTexto ? ` Endereco informado: ${enderecoTexto}` : '');
    const contato = { nome, telefone };
    const legado = { colecao: 'agendamentos', id: String(id), criado_em: isoDe(a.criado_em, null) };
    const comum = {
        cliente_id: lig.cliente_id, contrato_id: lig.contrato_id, pop_id: lig.pop_id, pop: lig.pop ?? null,
        prioridade: 'normal', descricao, contato, criada_por: AUTOR, criada_em: criada, atualizada_em: agoraISO, legado,
    };
    const ocorrencia = {
        ...comum,
        tipo: 'outro', setor: 'suporte', origem: 'whatsapp', classificacoes: [], obs_interna: null,
        conversa_numero: conversa, prazo_em: OC.prazoDe(criada, 'normal', sla),
        status: 'aberta', em_aberto: true, responsavel_id: null, responsavel_nome: null,
        grupo_id: null, solucao: null, motivo_cancelamento: null, encerrada_em: null,
    };
    const os = {
        ...comum,
        cliente_nome: nome, servico_id: null, motivo: 'outro', externa: false,
        sem_contrato: !lig.contrato_id,
        prazo_em: OC.prazoDe(criada, 'normal', sla),
        endereco: lig.endereco ?? null, endereco_texto: enderecoTexto,
        tecnico_id: null, tecnico_nome: null, auxiliares: [], auxiliares_nomes: [], equipe: [],
        agenda, agenda_data: agenda.data, status: 'aberta', em_aberto: true,
        checkin: null, checkout: null, servico_prestado: null, pendencia: null,
        diagnostico: null, motivo_cancelamento: null, concluida_em: null,
    };
    return { ocorrencia, os };
}

/**
 * @returns {{ gravar, hoje, lidos, migraveis, passados, ja_migrados, migrados, itens }}
 */
async function migrarAgendamentos(db, { gravar = false, agora = () => Date.now(), log = () => {}, popPorId = null } = {}) {
    const hoje = OS.hojeBrt(agora());
    const sla = await CFG.ler(db, 'sla', agora());
    const resumo = { gravar, hoje, lidos: 0, migraveis: 0, passados: 0, ja_migrados: 0, migrados: 0, sem_contrato: [], itens: [] };
    let depois = null;
    for (;;) {
        let q = db.collection('agendamentos').where('status', '==', 'agendado').orderBy('__name__');
        if (depois) q = q.startAfter(depois);
        const snap = await q.limit(LOTE).get();
        for (const d of snap.docs) {
            resumo.lidos++;
            const a = d.data() || {};
            const mid = idMigrado(d.id);
            if (a.migrado_para?.os) {
                resumo.ja_migrados++;
                resumo.itens.push({ agendamento: d.id, ocorrencia: a.migrado_para.ocorrencia ?? null, os: a.migrado_para.os, status: 'ja_migrado' });
                continue;
            }
            if (!DATA_OK.test(String(a.data ?? '')) || String(a.data) < hoje) {
                resumo.passados++;
                continue;
            }
            resumo.migraveis++;
            const lig = await ligacaoDoAgendamento(db, a);
            if (lig.pop_id !== null && popPorId) lig.pop = (await popPorId(db, lig.pop_id))?.nome ?? null;
            const semContrato = !lig.contrato_id;
            if (semContrato) resumo.sem_contrato.push(d.id);
            if (!gravar) {
                resumo.itens.push({ agendamento: d.id, ocorrencia: mid, os: mid, data: a.data, periodo: a.periodo ?? null, contrato_id: lig.contrato_id, pop_id: lig.pop_id, sem_contrato: semContrato, status: 'simulado' });
                continue;
            }
            const agoraISO = new Date(agora()).toISOString();
            const { ocorrencia, os } = mapear(d.id, a, lig, sla, agoraISO);
            const ano = OC.anoBrt(agora());
            const ocRef = db.collection(OC.COLECAO).doc(mid);
            const osRef = db.collection(OS.COLECAO).doc(mid);
            const contOc = db.collection(OC.CONTADORES).doc(String(ano));
            const contOs = db.collection(OC.CONTADORES).doc(`${OS.CONTADOR_PREFIXO}${ano}`);
            const agRef = db.collection('agendamentos').doc(d.id);
            const r = await db.runTransaction(async (tx) => {
                const ja = await tx.get(osRef);
                const jaOc = await tx.get(ocRef);
                if (ja.exists && jaOc.exists) {
                    // Rodada anterior gravou e caiu antes de marcar: so marca.
                    const marca = { ocorrencia: mid, os: mid, protocolo: jaOc.data()?.protocolo ?? null, numero: ja.data()?.numero ?? null, em: agoraISO };
                    tx.set(agRef, { migrado_para: marca }, { merge: true });
                    return { ...marca, novo: false };
                }
                const cOc = await tx.get(contOc);
                const cOs = await tx.get(contOs);
                const nOc = Number(cOc.exists ? cOc.data()?.ultimo ?? 0 : 0) + 1;
                const nOs = Number(cOs.exists ? cOs.data()?.ultimo ?? 0 : 0) + 1;
                const protocolo = OC.protocoloDe(ano, nOc);
                const numero = OS.numeroDe(ano, nOs);
                const texto = `Copiada do agendamento ${d.id}`;
                tx.set(contOc, { ultimo: nOc, atualizado_em: agoraISO });
                tx.set(contOs, { ultimo: nOs, atualizado_em: agoraISO });
                tx.set(ocRef, { protocolo, ...ocorrencia, os_ids: [mid], versao: 1 });
                tx.set(ocRef.collection(OC.SUB_EVENTOS).doc('e0-migrada'), { tipo: 'migrada', para: 'aberta', texto, por: AUTOR, em: agoraISO });
                tx.set(osRef, { numero, ocorrencia_id: mid, protocolo, ...os, versao: 1 });
                tx.set(osRef.collection(OS.SUB_EVENTOS).doc('e0-migrada'), { tipo: 'migrada', para: 'aberta', agenda: os.agenda, texto, por: AUTOR, em: agoraISO });
                const marca = { ocorrencia: mid, os: mid, protocolo, numero, em: agoraISO };
                tx.set(agRef, { migrado_para: marca }, { merge: true });
                return { ...marca, novo: true };
            });
            if (r.novo) resumo.migrados++;
            else resumo.ja_migrados++;
            resumo.itens.push({ agendamento: d.id, ocorrencia: mid, os: mid, protocolo: r.protocolo, numero: r.numero, sem_contrato: semContrato, status: r.novo ? 'migrado' : 'ja_migrado' });
            log(`${d.id} -> ${r.protocolo} / ${r.numero}`);
        }
        if (snap.size < LOTE) break;
        depois = snap.docs[snap.docs.length - 1];
    }
    return resumo;
}

module.exports = { migrarAgendamentos, mapear, ligacaoDoAgendamento, idMigrado, JANELA_DO_PERIODO };
