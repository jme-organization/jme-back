// services/iaWhatsapp/evidencia.js
// =====================================================
// Defesa contra prompt injection das acoes da IA (issue #20).
//
// Toda acao proposta tem que ter os parametros DITOS PELA PESSOA, nunca tirados
// do que uma ferramenta devolveu (nome, observacao, conversa de cliente, campo
// do SGP sao DADO). Aqui so ha funcoes puras que conferem isso contra o texto
// que a pessoa digitou:
//   - o cliente: todas as palavras do nome nas mensagens DELA desta conversa
//     (turno atual + turnos anteriores dela na memoria curta), para valer
//     "escolhido por ele na lista" ("o Pereira" depois de "baixa do Joao");
//   - o mes, a forma de pagamento e a data da promessa: na mensagem do TURNO
//     ATUAL. O que manda executar tem que ter sido dito agora.
// A resposta da IA (role assistant) nunca entra no corpus.
// =====================================================
'use strict';

const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
// Abreviacoes aceitas. "dez" (= 10) e "mar" (= o mar) sao palavras comuns: nao valem
// sozinhas — so "dezembro"/"marco" ou o numero com ano (12/2026).
const ABREV = ['jan', 'fev', null, 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', null];
const PARADAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'o', 'a']);

// Formas aceitas = as do botao do painel (PainelDatas: pix, boleto, dinheiro, cartao, carne).
// 'efi' fica de fora: e a baixa com parcela da Efi, que so o painel monta.
const FORMAS = Object.freeze({
    pix: ['pix'],
    dinheiro: ['dinheiro', 'especie', 'cash'],
    // "credito"/"debito" sozinhos podem ser outra coisa ("tem credito"): so com contexto (ver CARTAO_CONTEXTO).
    'cartão': ['cartao'],
    boleto: ['boleto'],
    'carnê': ['carne'],
});

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const palavras = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

/** Palavras significativas de um nome (sem "de", "da"...). */
const palavrasDoNome = (s) => palavras(s).filter((p) => !PARADAS.has(p));

/** Todas as palavras do `cliente` aparecem nos textos da pessoa? */
function clienteDito(cliente, textos) {
    const tks = palavrasDoNome(cliente);
    if (!tks.length) return false;
    const corpus = new Set([].concat(textos || []).flatMap(palavras));
    return tks.every((t) => corpus.has(t));
}

const hojeBrt = (ms) => new Date(ms - 3 * 60 * 60 * 1000);

/** { mes, ano } do mes do calendario em BRT, `desloc` meses antes/depois. */
function mesCalendario(agoraMs, desloc = 0) {
    const d = hojeBrt(agoraMs);
    const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + desloc;
    return { mes: (total % 12) + 1, ano: Math.floor(total / 12) };
}

/** 'MM/AAAA' ou 'MM-AAAA' -> { mes, ano } | null. */
function lerRef(ref) {
    const m = String(ref ?? '').trim().match(/^(\d{1,2})[/-](\d{4})$/);
    if (!m || +m[1] < 1 || +m[1] > 12) return null;
    return { mes: +m[1], ano: +m[2] };
}

const refTexto = ({ mes, ano }) => `${String(mes).padStart(2, '0')}/${ano}`;

/**
 * O mes `ref` foi dito no texto? Pelo nome ("novembro", "nov"), numero com ano
 * ("11/2026", "11/26") ou relativo ao calendario de hoje em BRT ("este mes",
 * "mes passado").
 */
function mesDito(ref, texto, agoraMs) {
    const r = lerRef(ref);
    if (!r) return false;
    const tks = palavras(texto);
    if (tks.includes(MESES[r.mes - 1]) || (ABREV[r.mes - 1] && tks.includes(ABREV[r.mes - 1]))) return true;
    const t = norm(texto);
    const aa = String(r.ano).slice(-2);
    if (new RegExp(`(^|[^0-9])0?${r.mes}\\s*[/-]\\s*(${r.ano}|${aa})([^0-9]|$)`).test(t)) return true;
    const atual = mesCalendario(agoraMs, 0);
    const anterior = mesCalendario(agoraMs, -1);
    const igual = (x) => x.mes === r.mes && x.ano === r.ano;
    if (igual(atual) && /\b(este|esse|neste|nesse|deste|desse)\s+mes\b|\bmes\s+(atual|corrente)\b/.test(t)) return true;
    if (igual(anterior) && /\bmes\s+(passado|anterior)\b|\bultimo\s+mes\b/.test(t)) return true;
    return false;
}

// "pagou no debito", "no credito", "em debito", "via credito", "cartao de credito".
const CARTAO_CONTEXTO = /\b(no|na|em|via|pagou|pago|paga|pagamento|cartao(\s+de)?)\s+(credito|debito)\b/;

/** Forma canonica (a do painel) de um texto livre, ou null. */
function formaCanonica(v) {
    const tks = palavras(v);
    for (const [canon, sinonimos] of Object.entries(FORMAS)) {
        if (sinonimos.some((s) => tks.includes(s))) return canon;
    }
    // O argumento do modelo pode vir so "credito"/"debito"; quem confere se a pessoa disse e formaDita.
    if (tks.includes('credito') || tks.includes('debito')) return 'cartão';
    return null;
}

/** A forma canonica `forma` foi dita no texto (ou um sinonimo dela)? */
function formaDita(forma, texto) {
    const sinonimos = FORMAS[forma];
    if (!sinonimos) return false;
    const tks = palavras(texto);
    if (sinonimos.some((s) => tks.includes(s))) return true;
    return forma === 'cartão' && CARTAO_CONTEXTO.test(norm(texto).replace(/[^a-z0-9]+/g, ' '));
}

const isoDia = (ms) => hojeBrt(ms).toISOString().slice(0, 10);
const somarDias = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** 'AAAA-MM-DD' real (dia existe) ou null. */
function lerData(v) {
    const m = String(v ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
    return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * A data `iso` foi dita no texto? 'ok' | 'ambigua' | 'nao'.
 * "hoje", "amanha", "depois de amanha", "15/12", "15/12/2026", "15 de dezembro" sao
 * explicitos. "dia 15" sozinho so vale se, na janela de hoje ate `maxDias`, houver
 * UM dia 15 (senao 'ambigua': perguntar o mes, nunca escolher).
 */
function dataDitaDetalhe(iso, texto, agoraMs, maxDias = 30) {
    const data = lerData(iso);
    if (!data) return 'nao';
    const t = norm(texto);
    const hoje = isoDia(agoraMs);
    if (data === hoje && /\bhoje\b/.test(t)) return 'ok';
    if (data === somarDias(hoje, 2) && /\bdepois\s+de\s+amanha\b/.test(t)) return 'ok';
    if (data === somarDias(hoje, 1) && /\bamanha\b/.test(t) && !/\bdepois\s+de\s+amanha\b/.test(t)) return 'ok';
    const dia = +data.slice(8, 10);
    const mes = +data.slice(5, 7);
    const nd = `0?${dia}`;
    const nomeMes = ABREV[mes - 1] ? `${MESES[mes - 1]}|${ABREV[mes - 1]}` : MESES[mes - 1];
    if (new RegExp(`(^|[^0-9])${nd}\\s*[/-]\\s*0?${mes}([^0-9]|$)`).test(t)) return 'ok';
    if (new RegExp(`(^|[^0-9])${nd}\\s+de\\s+(${nomeMes})\\b`).test(t)) return 'ok';
    if (new RegExp(`\\bdia\\s+${nd}\\b`).test(t)) {
        let vezes = 0;
        for (let i = 0; i <= maxDias; i++) if (+somarDias(hoje, i).slice(8, 10) === dia) vezes++;
        return vezes === 1 ? 'ok' : 'ambigua';
    }
    return 'nao';
}


// Motivos da OS (services/atendimento/os.js MOTIVOS) e como a pessoa diz cada um.
// "outro" e palavra comum: so vale escrito como "outro motivo"/"motivo outro".
// "visita" nao vale: toda OS e uma visita, o motivo e o porque dela.
const MOTIVOS_OS = Object.freeze({
    instalacao: ['instalacao', 'instalar'],
    reparo: ['reparo', 'reparar', 'conserto', 'consertar'],
    troca_equipamento: ['troca', 'trocar'],
    mudanca_endereco: ['mudanca', 'mudar'],
    recolhimento: ['recolhimento', 'recolher', 'retirada', 'retirar'],
    preventiva: ['preventiva'],
    outro: [],
});

const MOTIVOS_OS_LISTA = Object.freeze(Object.keys(MOTIVOS_OS));

/** O motivo da OS foi dito no texto? */
function motivoOsDito(motivo, texto) {
    if (!(motivo in MOTIVOS_OS)) return false;
    if (motivo === 'outro') return /\boutro\s+motivo\b|\bmotivo\s+outro\b/.test(palavras(texto).join(' '));
    const tks = palavras(texto);
    if (motivo === 'mudanca_endereco') return MOTIVOS_OS.mudanca_endereco.some((s) => tks.includes(s)) && tks.includes('endereco');
    return MOTIVOS_OS[motivo].some((s) => tks.includes(s));
}

/**
 * A janela da agenda ('manha' | 'tarde') foi dita como PERIODO? "de manha", "pela manha",
 * "a tarde", "na parte da tarde". "amanha" e "mais tarde" nao contam.
 */
function janelaDita(janela, texto) {
    if (janela !== 'manha' && janela !== 'tarde') return false;
    return new RegExp(`\\b(a|de|pela|na|da|parte da|periodo da)\\s+${janela}\\b`).test(palavras(texto).join(' '));
}

/** A hora 'HH:MM' foi dita? "14:30", "14h30", "14h", "14 horas" (os dois ultimos so para :00). */
function horaDita(hora, texto) {
    const m = String(hora ?? '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m) return false;
    const t = norm(texto);
    const h = `0?${+m[1]}`;
    if (new RegExp(`(^|[^0-9])${h}\\s*[:h]\\s*${m[2]}([^0-9]|$)`).test(t)) return true;
    return m[2] === '00' && new RegExp(`(^|[^0-9])${h}\\s*(h|hs|horas?)\\b`).test(t);
}

const dataDita = (iso, texto, agoraMs, maxDias) => dataDitaDetalhe(iso, texto, agoraMs, maxDias) === 'ok';

module.exports = {
    clienteDito, mesDito, formaDita, formaCanonica, dataDita, dataDitaDetalhe, motivoOsDito, janelaDita, horaDita, MOTIVOS_OS, MOTIVOS_OS_LISTA,
    lerRef, refTexto, lerData, mesCalendario, isoDia, somarDias, palavras, palavrasDoNome, norm, FORMAS,
};
