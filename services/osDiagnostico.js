// services/osDiagnostico.js
// =====================================================
// Fatia E4 (plano ocorrencias-e-os, secao 4): o retrato da ONU do contrato no
// momento em que a OS de reparo nasce — online, ultima causa de queda
// (dying-gasp = faltou energia na casa; LOS = fibra), sinal. E AVISO na tela
// ("ligue antes de mandar tecnico"), nunca regra.
//
// So LEITURA: o nosso contrato -> o contrato da copia do SGP -> as ONUs dos
// logins dele -> `fttxDiagnostico.diagnosticar` (o mesmo GET da tela da ONU).
// Nada e enviado a OLT. Sem dado (contrato sem SGP, nenhuma ONU ou mais de uma,
// SGP desligado ou mudo) = null, e a OS nasce sem diagnostico. O prazo fica com
// quem chama (services/atendimento/os.js, OS_DIAGNOSTICO_PRAZO_MS).
// =====================================================
'use strict';

const sgpRede = require('./sgpRede');
const fttxDiag = require('./fttxDiagnostico');
const fttx = require('./fttxService');

const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * deps (injetaveis no teste): { db, contratoDaCopia, diagnosticar, ativo, agora }.
 * Devolve `async (contratoId) => snapshot | null`.
 */
function criarDiagnosticoOs({
    db, contratoDaCopia = sgpRede.contratoDaCopia, diagnosticar = fttxDiag.diagnosticar,
    ativo = () => fttx.fttxAtivo(), agora = () => Date.now(),
} = {}) {
    return async function diagnosticoDoContrato(contratoId) {
        if (!ativo()) return null;
        const id = String(contratoId ?? '');
        if (!ID_SEGURO.test(id)) return null;
        const k = await db.collection('cad_contratos').doc(id).get();
        if (!k.exists) return null;
        const sgpId = k.data()?.sgp_contrato_id;
        if (sgpId === undefined || sgpId === null || sgpId === '') return null;
        const copia = await contratoDaCopia(db, sgpId);
        const onus = (copia?.onus || []).filter((o) => o && o.id !== undefined && o.phy_addr);
        // Uma ONU so: com duas, o retrato de uma podia ser lido como o da outra.
        if (onus.length !== 1) return null;
        const onu = onus[0];
        const d = await diagnosticar(String(onu.id));
        if (!d) return null;
        return {
            onu_id: String(onu.id), serial: String(onu.phy_addr).toUpperCase(),
            online: Boolean(d.online), causa: d.causa ?? null, rotulo: d.rotulo ?? null, detalhe: d.detalhe ?? null, acao: d.acao ?? null,
            caiu_em: d.caiuEm ?? null, voltou_em: d.voltouEm ?? null, queda_duracao_s: d.quedaDuracaoS ?? null,
            rx: d.rx ?? null, tx: d.tx ?? null, olt_rx: d.oltRx ?? null,
            recomendacao: d.recomendacao ?? null,
            em: new Date(agora()).toISOString(),
        };
    };
}

module.exports = { criarDiagnosticoOs };
