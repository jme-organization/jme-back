// services/atendimento/osRede.js
// =====================================================
// Fatia E4 do plano ocorrencias-e-os (secao 5, "Acoes de rede dentro da OS"):
// as acoes da fase D (derrubar sessao, trocar MAC, reset/desautorizar/autorizar
// ONU) podem ser disparadas de dentro de uma OS, levando o `os_id`. Este modulo
// so LE e ANOTA no Firestore — nunca fala com a rede, o SGP ou o WhatsApp (o
// teste de fronteira confere os imports). Quem casa o alvo da acao com o
// contrato da OS e services/redeOs.js (la fora, porque precisa da copia do SGP).
//
// Regras:
//   - Tudo so vale com OS_ENABLED **e** REDE_ACOES_ENABLED ligados. Qualquer um
//     desligado = `os_id` ignorado e nada muda nas rotas de rede (paridade).
//   - `exige_os` (limite da `rede.autorizar_onu` no catalogo, secao 9 do plano):
//     com REDE_EXIGE_OS=true (padrao DESLIGADO), quem nao tem acesso total so
//     faz as acoes pesadas e o reset de ONU de dentro de uma OS. Derrubar sessao
//     fica livre (o atendente derruba pelo telefone, sem visita).
//   - A OS tem que estar em aberto, e quem clica tem que ser o tecnico ou um
//     auxiliar dela (ou ter `os.despachar`/acesso total). Fora disso = 404.
//   - O job criado e anotado em `jobs_rede` da OS e vira evento da linha do tempo
//     (id do evento = id do job: anotar duas vezes nao duplica).
// =====================================================
'use strict';

const OS = require('./os');

// Acoes que o `exige_os` prende (permissao da porta).
const ACOES_EXIGEM_OS = ['rede.autorizar_onu', 'rede.reset_onu', 'rede.desautorizar_onu', 'rede.trocar_mac'];
const MAX_JOBS = 50;
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;

/** O vinculo OS <-> acao de rede so existe com as duas flags ligadas. */
const vinculoAtivo = () => OS.ligado() && process.env.REDE_ACOES_ENABLED === 'true';
/** `exige_os` ligado (padrao desligado). */
const exigeOsLigado = () => process.env.REDE_EXIGE_OS === 'true';

/** Esta pessoa, nesta acao, so pode agir de dentro de uma OS? */
function exigeOs(acesso, perm) {
    if (!vinculoAtivo() || !exigeOsLigado()) return false;
    if (acesso?.acessoTotal) return false;
    return ACOES_EXIGEM_OS.includes(perm);
}

const falha = (status, codigo, erro, extra = {}) => ({ status, corpo: { ok: false, erro, codigo, ...extra } });

const popGravado = (os) => (os.pop_id === null || os.pop_id === undefined ? null : { id: String(os.pop_id), nome: os.pop ?? null });

/**
 * Le a OS para uma acao de rede: existe, no POP de quem pede, em aberto, e
 * quem pede e da equipe (ou `podeQualquer`). Devolve { os, contrato } ou
 * { falha: { status, corpo } }.
 * `contrato` = o nosso (cad_contratos) da OS, para o casamento com a copia do SGP.
 */
async function carregar(db, osId, { ator = null, podeQualquer = false, podePop = () => true } = {}) {
    const id = typeof osId === 'string' || typeof osId === 'number' ? String(osId) : '';
    const nao = falha(404, 'os_nao_encontrada', 'OS nao encontrada');
    if (!ID_SEGURO.test(id)) return { falha: nao };
    const d = await db.collection(OS.COLECAO).doc(id).get();
    if (!d.exists) return { falha: nao };
    const os = d.data() || {};
    if (!podePop(popGravado(os))) return { falha: nao };
    const membro = Boolean(ator?.id) && Array.isArray(os.equipe) && os.equipe.includes(String(ator.id));
    if (!podeQualquer && !membro) return { falha: nao };
    if (!os.em_aberto) return { falha: falha(409, 'os_fechada', 'OS concluida ou cancelada nao dispara acao de rede', { status: os.status ?? null }) };
    let contrato = null;
    if (os.contrato_id && ID_SEGURO.test(String(os.contrato_id))) {
        const k = await db.collection('cad_contratos').doc(String(os.contrato_id)).get();
        contrato = k.exists ? { id: k.id, ...k.data() } : null;
    }
    return { os: { id, ...os }, contrato };
}

/**
 * Anota o job na OS: `jobs_rede` (ate 50) + evento `job_rede` na linha do tempo.
 * Idempotente pelo id do job. Melhor esforco para quem chama (o job ja existe).
 */
async function anotarJob(db, osId, { job_id: jobId, acao, origem, alvo = null, ator = null, agora = Date.now() } = {}) {
    if (!ID_SEGURO.test(String(osId ?? '')) || !jobId) return false;
    const ref = db.collection(OS.COLECAO).doc(String(osId));
    const quando = new Date(agora).toISOString();
    const por = { id: ator?.id ?? null, nome: ator?.nome || ator?.id || 'painel' };
    const evId = `j${String(jobId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60)}`;
    await db.runTransaction(async (tx) => {
        const d = await tx.get(ref);
        if (!d.exists) return;
        const ev = await tx.get(ref.collection(OS.SUB_EVENTOS).doc(evId));
        if (ev.exists) return;
        const atuais = Array.isArray(d.data()?.jobs_rede) ? d.data().jobs_rede : [];
        const item = { job_id: String(jobId), acao: String(acao || ''), origem: origem || null, alvo, por, em: quando };
        tx.update(ref, { jobs_rede: [...atuais.filter((j) => j?.job_id !== String(jobId)), item].slice(-MAX_JOBS) });
        tx.set(ref.collection(OS.SUB_EVENTOS).doc(evId), { tipo: 'job_rede', job_id: String(jobId), acao: item.acao, origem: item.origem, alvo, texto: null, por, em: quando });
    });
    return true;
}

module.exports = { vinculoAtivo, exigeOsLigado, exigeOs, carregar, anotarJob, ACOES_EXIGEM_OS };
