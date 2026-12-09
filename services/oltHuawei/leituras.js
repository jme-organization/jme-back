// services/oltHuawei/leituras.js
// =====================================================
// Leituras de alto nivel da OLT: usam o operador (serial, so `display`) e devolvem
// objeto. Nada aqui escreve na OLT. Nenhuma funcao faz laco de comando por ONU:
// o lote vem de UM comando por PON (ont info ... all / optical-info ... all).
// =====================================================
'use strict';

const P = require('./parsers');
const { diagnosticarQueda } = require('./diagnostico');
const { ErroOlt } = require('./allowlist');

// Limite de paginas "More" lidas nos alarmes: a OLT real devolveu ~230 alarmes
// em ~90 KB (45 s). 12 paginas pegam os mais recentes, que e o que importa.
const PAGINAS_ALARMES = 12;

const inteiro = (v, nome, max = 255) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > max) throw new ErroOlt('parametro_invalido', `${nome} invalido`);
    return n;
};

function criarLeituras(operador) {
    // display version + display board 0
    async function estadoGeral() {
        const versaoTxt = await operador.executar('display version');
        const placasTxt = await operador.executar('display board 0');
        return { ...P.parseVersao(versaoTxt), placas: P.parsePlacas(placasTxt) };
    }

    // Todas as ONUs de uma PON, estado + descricao, em UM comando.
    async function listarOnusDaPon(frame, slot, pon) {
        const f = inteiro(frame, 'frame', 9), s = inteiro(slot, 'slot', 30), p = inteiro(pon, 'pon', 31);
        const txt = await operador.executar(`display ont info ${f} ${s} ${p} all`);
        return P.parseOnusDaPon(txt);
    }

    // Sinal de todas as ONUs ONLINE da PON, em UM comando (interface gpon F/S).
    async function sinaisDaPon(frame, slot, pon) {
        const f = inteiro(frame, 'frame', 9), s = inteiro(slot, 'slot', 30), p = inteiro(pon, 'pon', 31);
        const txt = await operador.executarNaInterface(f, s, `display ont optical-info ${p} all`);
        return P.parseSinais(txt);
    }

    // Estado + sinal da PON inteira: a OLT so responde sinal das ONUs online.
    async function estadoESinalDaPon(frame, slot, pon) {
        const onus = await listarOnusDaPon(frame, slot, pon);
        const sinais = await sinaisDaPon(frame, slot, pon);
        const porId = new Map(sinais.map((x) => [x.id, x]));
        return onus.map((o) => ({ ...o, sinal: porId.get(o.id) || null }));
    }

    // Completa uma ONU ja lida (detalhe): sinal so se online + diagnostico.
    async function completarOnu(onu) {
        let sinal = null;
        if (String(onu.estado).toLowerCase() === 'online') {
            const sTxt = await operador.executarNaInterface(onu.frame, onu.slot, `display ont optical-info ${onu.pon} ${onu.id}`);
            sinal = P.parseSinais(sTxt)[0] || null;
            if (sinal) sinal.id = onu.id;
        }
        return { onu, sinal, diagnostico: diagnosticarQueda(onu, sinal) };
    }

    function exigirOnu(txt) {
        const onu = P.parseOnuDetalhe(txt);
        if (!onu || onu.frame == null || onu.id == null) {
            throw new ErroOlt('onu_nao_encontrada', P.falhaDaOlt(txt) || 'ONU nao encontrada na OLT');
        }
        return onu;
    }

    // Uma ONU: detalhe (last down cause, distancia...) + sinal se online + diagnostico.
    async function sinalDaOnu(frame, slot, pon, id) {
        const f = inteiro(frame, 'frame', 9), s = inteiro(slot, 'slot', 30), p = inteiro(pon, 'pon', 31), i = inteiro(id, 'onu', 255);
        const txt = await operador.executar(`display ont info ${f} ${s} ${p} ${i}`);
        return completarOnu(exigirOnu(txt));
    }

    // Mesma coisa, achando a ONU pelo serial (16 hex) em vez de F/S/P/id.
    async function sinalDaOnuPorSerial(serial) {
        const sn = String(serial || '').toUpperCase();
        if (!/^[0-9A-F]{16}$/.test(sn)) throw new ErroOlt('parametro_invalido', 'serial invalido');
        const txt = await operador.executar(`display ont info by-sn ${sn}`);
        return completarOnu(exigirOnu(txt));
    }

    async function registroDaOnu(frame, slot, pon, id) {
        const f = inteiro(frame, 'frame', 9), s = inteiro(slot, 'slot', 30), p = inteiro(pon, 'pon', 31), i = inteiro(id, 'onu', 255);
        const txt = await operador.executarNaInterface(f, s, `display ont register-info ${p} ${i}`);
        return P.parseRegistro(txt);
    }

    async function alarmesAtivos({ maxPaginas = PAGINAS_ALARMES } = {}) {
        const { texto, truncado } = await operador.executarDetalhado('display alarm active all', { maxPaginas });
        return { alarmes: P.parseAlarmes(texto), truncado };
    }

    async function autofind() {
        const txt = await operador.executar('display ont autofind all');
        return P.parseAutofind(txt);
    }

    return { estadoGeral, listarOnusDaPon, sinaisDaPon, estadoESinalDaPon, sinalDaOnu, sinalDaOnuPorSerial, registroDaOnu, alarmesAtivos, autofind };
}

module.exports = { criarLeituras, PAGINAS_ALARMES };
