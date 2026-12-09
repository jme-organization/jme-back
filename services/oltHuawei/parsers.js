// services/oltHuawei/parsers.js
// =====================================================
// Texto cru da OLT Huawei MA5680T -> objeto. Funcoes puras (sem rede), calibradas
// com saidas REAIS capturadas em 06/12/2026 (ver test/fixtures/olt/).
//
// A saida chega com residuo da paginacao: linhas com ~40 espacos na frente (sobra
// do "---- More ----" apagado) e quebras no meio de linha longa (ex.: o fuso
// "+\n08:00" de um horario). Os parsers tolerantes a isso: sempre `trim()` e
// regex sem ancora de coluna fixa.
// =====================================================
'use strict';

const num = (v) => {
    if (v == null) return null;
    const s = String(v).trim();
    if (s === '' || s === '-') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
};

// "2026-08-06 21:17:26+08:00" -> "2026-08-06T21:17:26+08:00" (ISO, Date-parseavel).
// "-" ou vazio -> null.
function dataOlt(v) {
    if (!v) return null;
    const m = String(v).trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}:\d{2})?$/);
    if (!m) return null;
    return `${m[1]}T${m[2]}${m[3] || ''}`;
}

// "Key : value" -> [key, value]. So aceita chave que comeca com letra.
function kv(linha) {
    const m = linha.match(/^\s*([A-Za-z][A-Za-z0-9 ()/.\-]*?)\s*:\s*(.*?)\s*$/);
    return m ? [m[1].trim(), m[2]] : null;
}

const linhas = (texto) => String(texto || '').replace(/\r\n?/g, '\n').split('\n');

function falhaDaOlt(texto) {
    const m = String(texto || '').match(/^\s*(Failure|% [A-Za-z ]+error|% Unknown command)[^\n]*/im);
    return m ? m[0].trim() : null;
}

// ---- display version --------------------------------------------------------

function parseVersao(texto) {
    const t = String(texto || '');
    const pega = (re) => { const m = t.match(re); return m ? m[1].trim() : null; };
    const up = t.match(/Uptime is\s+(\d+)\s+day\(s\),\s*(\d+)\s+hour\(s\),\s*(\d+)\s+minute\(s\),\s*(\d+)\s+second\(s\)/i);
    return {
        versao: pega(/VERSION\s*:\s*(\S+)/),
        patch: pega(/PATCH\s*:\s*(\S+)/),
        produto: pega(/PRODUCT\s*:\s*(\S+)/),
        uptimeSegundos: up ? ((+up[1] * 24 + +up[2]) * 60 + +up[3]) * 60 + +up[4] : null,
    };
}

// ---- display board 0 ----------------------------------------------------------

// Linhas com placa: "  7       H806GPFD   Normal". Slots vazios ("  0     ") nao entram.
function parsePlacas(texto) {
    const placas = [];
    for (const l of linhas(texto)) {
        const m = l.match(/^\s*(\d{1,2})\s+([A-Z][A-Za-z0-9]{3,})\s+([A-Za-z_]+)/);
        if (!m) continue;
        placas.push({
            slot: Number(m[1]),
            placa: m[2],
            estado: m[3],
            // H806GPFD, H805GPBH... "GP" no nome = GPON. Heuristica, validada so na H806GPFD.
            gpon: /GP/.test(m[2]),
        });
    }
    return placas;
}

// ---- display ont info F S P all ---------------------------------------------

// Duas tabelas na mesma saida: (1) estado por ONU, (2) descricao por ONU.
function parseOnusDaPon(texto) {
    const porId = new Map();
    let segunda = false;
    for (const l of linhas(texto)) {
        if (/ONT-ID\s+Description/i.test(l)) { segunda = true; continue; }
        if (!segunda) {
            const m = l.match(/^\s*(\d+)\/\s*(\d+)\/\s*(\d+)\s+(\d+)\s+([0-9A-Fa-f]{16})\s+(\S+)\s+(online|offline)\s+(\S+)\s+(\S+)/);
            if (!m) continue;
            porId.set(`${m[1]}-${m[2]}-${m[3]}-${m[4]}`, {
                frame: +m[1], slot: +m[2], pon: +m[3], id: +m[4],
                serial: m[5].toUpperCase(),
                controle: m[6],
                estado: m[7],
                config: m[8],
                match: m[9],
                descricao: null,
            });
        } else {
            const m = l.match(/^\s*(\d+)\/\s*(\d+)\/\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/);
            if (!m) continue;
            const onu = porId.get(`${m[1]}-${m[2]}-${m[3]}-${m[4]}`);
            if (onu) onu.descricao = m[5];
        }
    }
    return [...porId.values()];
}

// ---- display ont info F S P <id> (detalhe de uma ONU) ---------------------------

// So o primeiro bloco (ate o segundo separador de tracos) interessa: o resto e
// perfil de linha/servico, T-CONT, GEM...
function parseOnuDetalhe(texto) {
    const campos = {};
    let separadores = 0;
    for (const l of linhas(texto)) {
        if (/^\s*-{20,}\s*$/.test(l)) {
            separadores += 1;
            if (separadores >= 2) break;
            continue;
        }
        const par = kv(l);
        if (par && !(par[0] in campos)) campos[par[0]] = par[1];
    }
    if (!campos['ONT-ID'] && !campos['F/S/P']) return null;
    const fsp = (campos['F/S/P'] || '').match(/(\d+)\/\s*(\d+)\/\s*(\d+)/);
    const sn = (campos.SN || '').match(/^([0-9A-Fa-f]{16})(?:\s*\((.*)\))?/);
    return {
        frame: fsp ? +fsp[1] : null,
        slot: fsp ? +fsp[2] : null,
        pon: fsp ? +fsp[3] : null,
        id: num(campos['ONT-ID']),
        serial: sn ? sn[1].toUpperCase() : null,
        serialLegivel: sn && sn[2] ? sn[2] : null,
        controle: campos['Control flag'] || null,
        estado: campos['Run state'] || null,
        config: campos['Config state'] || null,
        match: campos['Match state'] || null,
        distanciaM: num(campos['ONT distance(m)']),
        descricao: campos.Description && campos.Description !== '-' ? campos.Description : null,
        ultimaCausaQueda: campos['Last down cause'] && campos['Last down cause'] !== '-' ? campos['Last down cause'] : null,
        ultimoOnline: dataOlt(campos['Last up time']),
        ultimoOffline: dataOlt(campos['Last down time']),
        ultimoDyingGasp: dataOlt(campos['Last dying gasp time']),
        tempoOnline: campos['ONT online duration'] && campos['ONT online duration'] !== '-' ? campos['ONT online duration'] : null,
    };
}

// ---- display ont optical-info <pon> all|<id> (dentro da interface) ------------

const NUM = '(-?\\d+(?:\\.\\d+)?|-)';
const RE_OPTICA = new RegExp(`^\\s*(\\d+)\\s+${NUM}\\s+${NUM}\\s+${NUM}\\s+${NUM}\\s+${NUM}\\s+${NUM}\\s*$`);

// Duas formas de saida: tabela (all) e "Chave : valor" (uma ONU).
// ONU offline responde "Failure: The ONT is not online" -> lista vazia.
function parseSinais(texto) {
    const out = [];
    for (const l of linhas(texto)) {
        const m = l.match(RE_OPTICA);
        if (!m) continue;
        out.push({
            id: +m[1],
            rxDbm: num(m[2]),        // o que a ONU recebe da OLT (downstream)
            txDbm: num(m[3]),        // o que a ONU emite
            oltRxDbm: num(m[4]),     // o que a OLT recebe da ONU (upstream)
            temperaturaC: num(m[5]),
            tensaoV: num(m[6]),
            correnteMa: num(m[7]),
        });
    }
    if (out.length) return out;
    // Consulta de UMA ONU (optical-info <pon> <id>) vem em "Chave : valor", nao em tabela.
    const c = {};
    for (const l of linhas(texto)) {
        const par = kv(l);
        if (par && !(par[0] in c)) c[par[0]] = par[1];
    }
    if (c['Rx optical power(dBm)'] === undefined) return out;
    return [{
        id: null,
        rxDbm: num(c['Rx optical power(dBm)']),
        txDbm: num(c['Tx optical power(dBm)']),
        oltRxDbm: num(c['OLT Rx ONT optical power(dBm)']),
        temperaturaC: num(c['Temperature(C)']),
        tensaoV: num(c['Voltage(V)']),
        correnteMa: num(c['Laser bias current(mA)']),
    }];
}

// ---- display ont register-info <pon> <id> -----------------------------------------

// Historico de registro, do mais novo pro mais antigo.
function parseRegistro(texto) {
    const eventos = [];
    let atual = null;
    for (const l of linhas(texto)) {
        const par = kv(l);
        if (!par) continue;
        const [k, v] = par;
        if (k === 'Index') {
            atual = { indice: num(v), serial: null, subiu: null, caiu: null, causa: null };
            eventos.push(atual);
        } else if (!atual) {
            continue;
        } else if (k === 'SN') {
            const m = v.match(/^([0-9A-Fa-f]{16})/);
            atual.serial = m ? m[1].toUpperCase() : null;
        } else if (k === 'UpTime') atual.subiu = dataOlt(v);
        else if (k === 'DownTime') atual.caiu = dataOlt(v);
        else if (k === 'DownCause') atual.causa = v && v !== '-' ? v : null;
    }
    return eventos;
}

// ---- display alarm active all ---------------------------------------------------

// alarmid -> tipo. Os ids vem da saida real e da tabela do guia.
const TIPOS_DE_ALARME = {
    '0x2e11a00b': 'dying-gasp',   // DGi: ONU avisou que perdeu energia
    '0x2e11a001': 'los',          // LOS: OLT nao recebe sinal nenhum da PON (tronco)
    '0x2e112007': 'losi-lobi',    // LOSi/LOBi: perdeu UMA ONU (drop/conector)
    '0x2e112002': 'lcdgi',        // perda de delineamento GEM (qualidade da fibra)
    '0x2e11999c': 'ranging',      // ONU(s) falhando no ranging da porta
    '0x2e21a102': 'config-ont',   // recuperacao de configuracao da ONU falhou
    '0x2e314021': 'rogue-ont',    // guia [nao visto na OLT real]
    '0x2e314022': 'rogue-ont',
    '0x2e305015': 'autenticacao', // guia [nao visto na OLT real]
};

function parseParametros(s) {
    const o = {};
    for (const par of String(s || '').split(/,\s*(?=[A-Za-z])/)) {
        const m = par.match(/^\s*([^:]+?)\s*:\s*(.+?)\s*$/);
        if (m) o[m[1]] = m[2];
    }
    return {
        frame: num(o.FrameID),
        slot: num(o.SlotID),
        pon: num(o.PortID),
        ontId: num(o['ONT ID']),
        afetadas: num(o['The number of affected ONTs']),
        bruto: o,
    };
}

function parseAlarmes(texto) {
    // O horario quebra de linha no fuso ("...+\n08:00"): cola de volta.
    const t = linhas(texto).join('\n').replace(/([+-])\s*\n\s*(\d{2}:\d{2})/g, '$1$2');
    const RE_CAB = /ALARM\s+(\d+)\s+(\w+)\s+(\w+)\s+(0x[0-9a-fA-F]+)\s+(.+?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2})\s*$/;
    const alarmes = [];
    let atual = null;
    let campo = null;
    for (const bruta of t.split('\n')) {
        const l = bruta.trim();
        const cab = l.match(RE_CAB);
        if (cab) {
            atual = {
                id: +cab[1], tipoFalha: cab[2], nivel: cab[3], alarmId: cab[4].toLowerCase(),
                categoria: cab[5].trim(), quando: dataOlt(cab[6]),
                tipo: TIPOS_DE_ALARME[cab[4].toLowerCase()] || 'outro',
                nome: '', parametros: null, descricao: '',
            };
            alarmes.push(atual);
            campo = null;
            continue;
        }
        if (!atual) continue;
        if (/^---\s*END/.test(l)) { campo = null; continue; }
        const par = l.match(/^(ALARM NAME|SRVEFF|PARAMETERS|DESCRIPTION|CAUSE|ADVICE)\s*:\s*(.*)$/);
        if (par) {
            campo = par[1];
            if (campo === 'ALARM NAME') atual.nome = par[2];
            else if (campo === 'PARAMETERS') atual.parametros = par[2];
            else if (campo === 'DESCRIPTION') atual.descricao = par[2];
            continue;
        }
        if (!l) continue;
        // continuacao de linha do campo anterior
        if (campo === 'ALARM NAME') atual.nome += ` ${l}`;
        else if (campo === 'PARAMETERS') atual.parametros += ` ${l}`;
        else if (campo === 'DESCRIPTION') atual.descricao += ` ${l}`;
    }
    return alarmes.map((a) => ({
        ...a,
        nome: a.nome.replace(/\s+/g, ' ').trim(),
        descricao: a.descricao.replace(/\s+/g, ' ').trim(),
        parametros: parseParametros(a.parametros),
    }));
}

// ---- display ont autofind all -------------------------------------------------------

// Sem ONU esperando autorizacao a OLT responde "Failure: The automatically found
// ONTs do not exist" (visto na OLT real). O formato COM ONUs nao foi capturado:
// o parser le blocos "Chave : valor" separados por tracos, e deve ser recalibrado
// quando houver uma ONU em autofind.
function parseAutofind(texto) {
    const blocos = [];
    let atual = null;
    for (const l of linhas(texto)) {
        if (/^\s*-{20,}\s*$/.test(l)) { atual = null; continue; }
        const par = kv(l);
        if (!par) continue;
        if (!atual) { atual = {}; blocos.push(atual); }
        atual[par[0]] = par[1];
    }
    return blocos.map((b) => {
        const sn = String(b['Ont SN'] || b.SN || '').match(/^([0-9A-Fa-f]{16})/);
        const fsp = String(b['F/S/P'] || '').match(/(\d+)\/\s*(\d+)\/\s*(\d+)/);
        return {
            serial: sn ? sn[1].toUpperCase() : null,
            frame: fsp ? +fsp[1] : null, slot: fsp ? +fsp[2] : null, pon: fsp ? +fsp[3] : null,
            bruto: b,
        };
    }).filter((x) => x.serial);
}

module.exports = {
    parseVersao, parsePlacas, parseOnusDaPon, parseOnuDetalhe, parseSinais,
    parseRegistro, parseAlarmes, parseAutofind, falhaDaOlt, dataOlt, TIPOS_DE_ALARME,
};
