// services/redeOs.js
// =====================================================
// Fatia E4 (plano ocorrencias-e-os, secao 5): a ponte entre as rotas de rede
// (routes/rede.js, routes/fttx.js) e a OS. Confere, ANTES de qualquer envio,
// que a acao pedida com `os_id` e do MESMO contrato da OS (pela copia do SGP)
// e, depois que o job nasce, anota o job na linha do tempo da OS.
//
// Nao escreve na rede: so le a copia (`sgpRede.contratoDaCopia`) e chama
// services/atendimento/osRede.js. Com OS_ENABLED ou REDE_ACOES_ENABLED
// desligado, `preparar` devolve { os: null } e a rota segue exatamente como
// antes (o `os_id` e ignorado).
// =====================================================
'use strict';

const sgpRede = require('./sgpRede');
const osRede = require('./atendimento/osRede');
const escopo = require('../middleware/permissao');

const serial = (v) => String(v ?? '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '');
const sgpIdDe = (contrato) => {
    const id = contrato?.sgp_contrato_id;
    if (id === undefined || id === null) return null;
    const s = String(id).trim();
    return s || null;
};

function criarRedeOs({ db, sse = null, contratoDaCopia = sgpRede.contratoDaCopia, agora = () => Date.now() } = {}) {
    /** O contrato da acao (id da copia do SGP) e o da OS? Nunca casa com o nosso id cru. */
    const mesmoContrato = (alvoId, contrato) => {
        const a = String(alvoId ?? '').trim();
        const sgpId = sgpIdDe(contrato);
        if (!a || !sgpId) return false;
        return a === sgpId;
    };

    /** A ONU (id + serial) e de um login do contrato da OS, pela copia do SGP? */
    async function onuDoContrato(onu, contrato) {
        const sgpId = sgpIdDe(contrato);
        if (!sgpId) return false;
        const copia = await contratoDaCopia(db, sgpId);
        if (!copia) return false;
        return (copia.onus || []).some((o) => String(o.id) === String(onu.onuId) && serial(o.phy_addr) === serial(onu.phyAddr));
    }

    /** O login PPPoE pertence ao contrato da OS, pela copia do SGP? */
    async function loginDoContrato(login, contrato) {
        const sgpId = sgpIdDe(contrato);
        const alvo = typeof login === 'string' ? login.trim().toLowerCase() : '';
        if (!sgpId || !alvo) return false;
        const copia = await contratoDaCopia(db, sgpId);
        if (!copia) return false;
        return (copia.logins || []).some((l) => typeof l === 'string' && l.trim().toLowerCase() === alvo);
    }

    /**
     * Antes da acao. `alvo`: { contratoId, login? } (sessao, MAC, autorizar) ou
     * { onu: { onuId, phyAddr } } (reset, desautorizar). Devolve:
     *   { os: null }                     -> sem vinculo (flag desligada ou sem os_id e sem exige_os)
     *   { os: { id, numero } }           -> acao ligada a esta OS
     *   { falha: { status, corpo } }     -> recusada: nada foi enviado
     */
    async function preparar(req, perm, alvo = {}) {
        if (!osRede.vinculoAtivo()) return { os: null };
        const osId = req.body?.os_id;
        const semOs = osId === undefined || osId === null || osId === '';
        if (semOs) {
            if (osRede.exigeOs(req.acesso, perm)) {
                return { falha: { status: 403, corpo: { ok: false, codigo: 'exige_os', erro: 'Esta acao so de dentro de uma OS do cliente (exige_os): abra pela OS.' } } };
            }
            return { os: null };
        }
        const restrito = escopo.filtroDePop(req) !== null;
        const podePop = (pop) => !restrito || (pop !== null && escopo.popPermitido(req, pop));
        const r = await osRede.carregar(db, osId, { ator: req.ator, podeQualquer: escopo.temPermissao(req.acesso, 'os.despachar'), podePop });
        if (r.falha) return { falha: r.falha };
        if (!sgpIdDe(r.contrato)) {
            return { falha: { status: 409, corpo: { ok: false, codigo: 'contrato_sem_sgp', erro: 'O contrato desta OS ainda nao tem cadastro no SGP.' } } };
        }
        const outro = { falha: { status: 409, corpo: { ok: false, codigo: 'os_de_outro_contrato', erro: 'Esta OS e de outro contrato: a acao tem que ser no cliente da OS.' } } };
        if (alvo.onu) {
            if (!(await onuDoContrato(alvo.onu, r.contrato))) return outro;
        } else {
            if (!mesmoContrato(alvo.contratoId, r.contrato)) return outro;
            if (alvo.login !== undefined && alvo.login !== null && alvo.login !== '') {
                if (!(await loginDoContrato(alvo.login, r.contrato))) {
                    return { falha: { status: 409, corpo: { ok: false, codigo: 'login_de_outro_contrato', erro: 'Este login PPPoE nao pertence ao contrato desta OS.' } } };
                }
            }
        }
        return { os: { id: r.os.id, numero: r.os.numero ?? null } };
    }

    /** Depois que o job nasceu: anota na OS (melhor esforco; o job ja existe). */
    async function anotar(os, job, { acao, origem, alvo = null, ator = null } = {}) {
        if (!os?.id || !job?.id) return;
        try {
            const ok = await osRede.anotarJob(db, os.id, { job_id: job.id, acao, origem, alvo, ator, agora: agora() });
            if (ok && sse) { try { sse.notificar('os'); } catch (_) { /* aviso nao derruba */ } }
        } catch (e) {
            console.error('⚠️ OS (anotar job de rede):', e?.message);
        }
    }

    return { preparar, anotar };
}

module.exports = { criarRedeOs };
