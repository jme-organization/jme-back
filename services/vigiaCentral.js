// services/vigiaCentral.js
// =====================================================
// Vigia da central por ping (08/12/2026).
//
// A queda so era vista pelo radacct do SGP (coleta de 5 em 5 min + confirmacao),
// e quando faltou energia na central o aviso demorou ~1 h. Todas as sessoes PPPoE
// passam pelo NAS da central: se ele para de responder, todo mundo caiu.
//
// A cada 30 s pinga os alvos de VIGIA_CENTRAL_ALVOS (qualquer um responder = ok):
//   - 3 rodadas seguidas sem resposta  -> "central sem resposta" (UMA mensagem);
//   - 2 rodadas seguidas respondendo   -> "central voltou (fora N min)".
//
// Anti alarme falso / anti spam:
//   - so conta falha se o alvo de CONTROLE (VIGIA_CENTRAL_CONTROLE, padrao 1.1.1.1)
//     responder: VPS sem internet nao vira "central caiu";
//   - sem ferramenta de ping (binario ausente) a rodada e indeterminada, nunca falha;
//   - um aviso por queda; cair de novo ate 10 min depois de voltar reabre o MESMO
//     evento, sem novo "caiu";
//   - teto diario de mensagens (VIGIA_CENTRAL_AVISOS_DIA, padrao 10, dia BRT);
//   - aviso que nao saiu tenta de novo nas rodadas seguintes por ate 30 min
//     (WhatsApp desconectado nao gasta tentativa; outro erro, no maximo 5) —
//     vale pro "caiu" e pro "voltou";
//   - timeout no envio = "talvez enviado": conta como avisado e tenta UMA vez
//     mais, 5 min depois (pode duplicar, nunca some); so rejeicao rapida gasta
//     tentativa;
//   - restart com evento aberto no espelho e central de pe: o evento fecha
//     (com "voltou", se a queda tinha sido avisada), nunca fica aberto pra sempre.
//     Avisado ha mais de 2 h: fecha com "voltou — percebido no reinicio do
//     servidor" (a hora da volta e desconhecida). Aberto NAO avisado ha mais
//     de 30 min: descartado no boot, pra nao engolir a queda nova.
//
// Como pinga: alvo "host" usa ICMP pelo binario `ping` (iputils-ping na imagem;
// o Docker da NET_RAW por padrao e o container roda como root). Alvo "host:porta",
// ou VIGIA_CENTRAL_PORTA definida, usa conexao TCP: conectar OU ser recusado
// (RST) prova que o equipamento esta de pe; so timeout/inalcancavel conta falha.
// Com a central toda em TCP, o controle sem porta explicita vira TCP tambem
// (porta 443, aberta no 1.1.1.1): assim o vigia funciona sem binario de ping.
//
// Envio: so ADMIN_PHONE (redeOnline.criarEnvioAdmins, com comTimeout), sem tecnicos.
// Estado em memoria; o Firestore so espelha em `rede_vigia/central` (na mudanca
// e de 10 em 10 min) pro painel. Flag VIGIA_CENTRAL_ENABLED, nasce desligada.
// =====================================================
'use strict';

const net = require('node:net');
const { execFile } = require('node:child_process');

const MIN = 60 * 1000;
const INTERVALO_MS = 30 * 1000;
const PRIMEIRA_RODADA_MS = 60 * 1000;
const TIMEOUT_MS = 2000;
const FALHAS_PARA_CAIR = 3;
const OKS_PARA_VOLTAR = 2;
const JANELA_OSCILACAO_MS = 10 * MIN;
const ESPELHO_MS = 10 * MIN;
const AVISOS_MAX_DIA_PADRAO = 10;
const TENTATIVAS_AVISO = 5;               // erros que nao sao "WhatsApp desconectado"
const PRAZO_REENVIO_MS = 30 * MIN;        // depois disso o aviso que nao saiu e abandonado
const PORTA_CONTROLE_TCP = 443;
const RETRY_TALVEZ_MS = 5 * MIN;          // timeout = "talvez enviado": no maximo 1 reenvio, 5 min depois
const BOOT_EVENTO_VELHO_MS = 2 * 60 * MIN; // evento aberto e avisado ha mais que isso: fecha no boot
const COL = 'rede_vigia';
const DOC = 'central';

const habilitado = () => process.env.VIGIA_CENTRAL_ENABLED === 'true' && alvosDoEnv().length > 0;

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const horaBRT = (ms) => new Date(ms - 3 * 60 * MIN).toISOString().slice(11, 16);
const diaBRT = (ms) => new Date(ms - 3 * 60 * MIN).toISOString().slice(0, 10);

// ─────────────────────────────────────────────────────
// Alvos
// ─────────────────────────────────────────────────────

const HOST_OK = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

/**
 * "203.0.113.10, nas2:22" -> [{ host, porta }]. `porta` null = ICMP.
 * Host fora do formato (espaco, barra, opcao "-x") e ignorado.
 */
function parseAlvos(texto, portaPadrao = null) {
    const padrao = Number(portaPadrao) > 0 && Number(portaPadrao) < 65536 ? Number(portaPadrao) : null;
    const saida = [];
    for (const bruto of String(texto || '').split(',')) {
        const parte = bruto.trim();
        if (!parte) continue;
        const m = parte.match(/^([^:]+)(?::(\d{1,5}))?$/);
        if (!m || !HOST_OK.test(m[1])) continue;
        if (m[2] && !(Number(m[2]) > 0 && Number(m[2]) < 65536)) continue;   // porta invalida: fora
        saida.push({ host: m[1], porta: m[2] ? Number(m[2]) : padrao });
    }
    return saida;
}

const alvosDoEnv = (env = process.env) => parseAlvos(env.VIGIA_CENTRAL_ALVOS, env.VIGIA_CENTRAL_PORTA);
const controleDoEnv = (env = process.env) => parseAlvos(env.VIGIA_CENTRAL_CONTROLE ?? '1.1.1.1')[0] || null;

/**
 * Controle no mesmo modo da central: se todos os alvos sao TCP e o controle nao
 * tem porta, ele vira TCP na 443. Sem isso, imagem sem `ping` deixava o controle
 * sempre indeterminado e o vigia nunca avisava.
 */
function controleCompativel(controle, alvos) {
    if (!controle || controle.porta) return controle;
    if (alvos.length && alvos.every((a) => a.porta)) return { ...controle, porta: PORTA_CONTROLE_TCP };
    return controle;
}

// ─────────────────────────────────────────────────────
// Sondas: { ok: true|false|null, ms }. null = sem como medir (nao conta).
// ─────────────────────────────────────────────────────

let avisouSemPing = false;

function sondarIcmp(host, timeoutMs = TIMEOUT_MS) {
    const inicio = Date.now();
    const segundos = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
    return new Promise((resolve) => {
        // execFile sem shell; host ja validado (nao comeca com "-").
        execFile('ping', ['-n', '-c', '1', '-W', segundos, host], { timeout: timeoutMs + 1500 }, (err, stdout) => {
            if (err && err.code === 'ENOENT') {
                if (!avisouSemPing) { avisouSemPing = true; console.error('⚠️ vigia central: binario `ping` ausente — use VIGIA_CENTRAL_PORTA (TCP) ou iputils-ping na imagem'); }
                return resolve({ ok: null, motivo: 'sem_ping' });
            }
            if (err) return resolve({ ok: false });
            const m = String(stdout).match(/time[=<]\s*([\d.]+)\s*ms/);
            resolve({ ok: true, ms: m ? Math.round(Number(m[1])) : Date.now() - inicio });
        });
    });
}

function sondarTcp(host, porta, timeoutMs = TIMEOUT_MS) {
    const inicio = Date.now();
    return new Promise((resolve) => {
        let feito = false;
        const sock = net.connect({ host, port: porta });
        const fim = (r) => {
            if (feito) return;
            feito = true;
            sock.destroy();
            resolve(r);
        };
        sock.setTimeout(timeoutMs, () => fim({ ok: false }));
        sock.once('connect', () => fim({ ok: true, ms: Date.now() - inicio }));
        // Recusado = o equipamento respondeu com RST: esta de pe.
        sock.once('error', (e) => fim(e?.code === 'ECONNREFUSED' ? { ok: true, ms: Date.now() - inicio } : { ok: false }));
    });
}

const sondarPadrao = (alvo) => (alvo.porta ? sondarTcp(alvo.host, alvo.porta) : sondarIcmp(alvo.host));

// ─────────────────────────────────────────────────────
// Textos
// ─────────────────────────────────────────────────────

function fmtDuracao(min) {
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

function textoCaiu(caiuMs) {
    return [
        '🚨 *Central sem resposta*',
        `O concentrador da central não responde ao ping desde ${horaBRT(caiuMs)} (horário de Brasília), ${FALHAS_PARA_CAIR} tentativas seguidas. A internet do servidor está ok.`,
        'Pode ser falta de energia ou de link na central: os clientes PPPoE devem estar todos fora.',
    ].join('\n');
}

function textoVoltou(caiuMs, voltouMs, oscilacoes = 0) {
    const min = Math.max(1, Math.round((voltouMs - caiuMs) / MIN));
    return [
        `✅ *Central voltou* (fora ${fmtDuracao(min)})`,
        `Respondendo de novo às ${horaBRT(voltouMs)} (horário de Brasília).${oscilacoes ? ` Oscilou ${oscilacoes} vez(es) nesse meio tempo.` : ''}`,
    ].join('\n');
}

function textoVoltouNoReinicio(caiuMs, agoraMs) {
    return [
        '✅ *Central voltou* — percebido no reinício do servidor',
        `A queda começou às ${horaBRT(caiuMs)}; às ${horaBRT(agoraMs)} (horário de Brasília) ela já respondia. A hora exata da volta não foi medida.`,
    ].join('\n');
}

// ─────────────────────────────────────────────────────
// O vigia
// ─────────────────────────────────────────────────────

/**
 * deps:
 *   db                Firestore (espelho em rede_vigia/central)
 *   alvos, controle   [{host, porta}] / {host, porta} (padrao: env)
 *   sondar(alvo)      { ok, ms } (padrao: ICMP ou TCP)
 *   enviarAdmins(t)   { enviado } (padrao: nao envia)
 *   agora()           ms (testes)
 *   avisosMaxDia      teto diario de mensagens
 */
function criarVigia(deps = {}) {
    const db = deps.db;
    const alvos = deps.alvos || alvosDoEnv();
    const controle = controleCompativel(deps.controle === undefined ? controleDoEnv() : deps.controle, alvos);
    const sondar = deps.sondar || sondarPadrao;
    const enviarAdmins = deps.enviarAdmins || (async () => ({ enviado: false, motivo: 'sem_envio' }));
    const agora = deps.agora || Date.now;
    const tetoEnv = Number(process.env.VIGIA_CENTRAL_AVISOS_DIA);
    const avisosMaxDia = deps.avisosMaxDia ?? (tetoEnv > 0 ? tetoEnv : AVISOS_MAX_DIA_PADRAO);

    const est = {
        carregado: false,
        ok: null,                 // null = ainda sem leitura
        desdeMs: null,
        ultimoPingMs: null,
        atualizadoMs: null,
        falhas: 0,
        oks: 0,
        primeiraFalhaMs: null,
        primeiroOkMs: null,
        evento: null,             // { caiu_em, voltou_em, avisado, tentativas, oscilacoes }
        avisosDia: { dia: null, total: 0 },
        ultimoEspelhoMs: 0,
        ultimaRodada: null,
    };
    let rodando = false;

    async function carregar() {
        if (est.carregado || !db) { est.carregado = true; return; }
        est.carregado = true;
        try {
            const d = await db.collection(COL).doc(DOC).get();
            if (!d.exists) return;
            const x = d.data() || {};
            if (x.evento && x.evento.caiu_em) {
                est.evento = {
                    caiu_em: x.evento.caiu_em,
                    voltou_em: x.evento.voltou_em ?? null,
                    avisado: x.evento.avisado === true,
                    tentativas: x.evento.tentativas || 0,
                    oscilacoes: x.evento.oscilacoes || 0,
                    voltou_pendente: x.evento.voltou_pendente === true,
                    voltou_tentativas: x.evento.voltou_tentativas || 0,
                    retry_caiu_em: x.evento.retry_caiu_em ?? null,
                    retry_voltou_em: x.evento.retry_voltou_em ?? null,
                };
                const ev = est.evento;
                // Aberto e nunca avisado, de mais de 30 min: o prazo de aviso ja
                // passou; mante-lo faria a queda de agora continuar calada nele.
                if (!ev.voltou_em && !ev.avisado && agora() - (Date.parse(ev.caiu_em) || 0) > PRAZO_REENVIO_MS) {
                    console.warn('⚠️ vigia central: evento aberto e nao avisado do boot anterior descartado');
                    est.evento = null;
                }
            }
            if (x.avisos_dia && typeof x.avisos_dia === 'object') est.avisosDia = { dia: x.avisos_dia.dia || null, total: x.avisos_dia.total || 0 };
        } catch (e) {
            // Sem o estado anterior o pior caso e um aviso repetido depois do restart.
            console.error('⚠️ vigia central: estado anterior nao lido —', e.message);
        }
    }

    function docEspelho() {
        const ev = est.evento;
        return {
            ok: est.ok,
            desde: iso(est.desdeMs),
            ultimo_ping_ms: est.ultimoPingMs,
            atualizado_em: iso(est.atualizadoMs),
            falhas_seguidas: est.falhas,
            evento: ev ? {
                caiu_em: ev.caiu_em,
                voltou_em: ev.voltou_em,
                duracao_min: ev.voltou_em ? Math.max(1, Math.round((Date.parse(ev.voltou_em) - Date.parse(ev.caiu_em)) / MIN)) : null,
                avisado: ev.avisado,
                tentativas: ev.tentativas,
                oscilacoes: ev.oscilacoes,
                voltou_pendente: Boolean(ev.voltou_pendente),
                voltou_tentativas: ev.voltou_tentativas || 0,
                retry_caiu_em: ev.retry_caiu_em ?? null,
                retry_voltou_em: ev.retry_voltou_em ?? null,
            } : null,
            avisos_dia: { ...est.avisosDia },
        };
    }

    async function espelhar(ms, forcar) {
        if (!db || (!forcar && ms - est.ultimoEspelhoMs < ESPELHO_MS)) return false;
        est.ultimoEspelhoMs = ms;
        try {
            await db.collection(COL).doc(DOC).set(docEspelho());
            return true;
        } catch (e) {
            console.error('⚠️ vigia central: espelho nao gravado —', e.message);
            return false;
        }
    }

    /** Envia respeitando o teto do dia BRT. So conta o que saiu. */
    async function enviarComTeto(texto, ms) {
        const dia = diaBRT(ms);
        if (est.avisosDia.dia !== dia) est.avisosDia = { dia, total: 0 };
        if (est.avisosDia.total >= avisosMaxDia) {
            console.warn('⚠️ vigia central: teto de avisos do dia atingido — nao enviado');
            return { enviado: false, motivo: 'teto_diario' };
        }
        const r = await enviarAdmins(texto).catch(() => ({ enviado: false, motivo: 'erro' }));
        // Timeout pode ter saido: conta no teto tambem.
        if (r?.enviado || r?.motivo === 'timeout') est.avisosDia.total++;
        return r || { enviado: false };
    }

    /**
     * Resultado de um envio que nao saiu: teto do dia = desiste; WhatsApp
     * desconectado = tenta de novo sem gastar tentativa; outro erro = gasta uma.
     * Devolve true se ainda vale tentar.
     */
    function contarFalhaEnvio(ev, campo, r) {
        if (r.motivo === 'teto_diario') { ev[campo] = TENTATIVAS_AVISO; return false; }
        if (r.motivo !== 'whatsapp_offline') ev[campo] = (ev[campo] || 0) + 1;
        return ev[campo] < TENTATIVAS_AVISO;
    }

    /** O unico reenvio de um envio que deu timeout ("talvez enviado"), 5 min depois. */
    async function reenvioTalvez(ev, campo, tipo, texto, ms) {
        if (!ev[campo] || ms < Date.parse(ev[campo])) return null;
        ev[campo] = null;
        const r = await enviarComTeto(texto, ms);
        return { tipo, enviado: Boolean(r.enviado), motivo: r.motivo || null, reenvio: true };
    }

    async function avisarQueda(ms) {
        const ev = est.evento;
        if (!ev || ev.voltou_em) return null;
        if (ev.avisado) return reenvioTalvez(ev, 'retry_caiu_em', 'caiu', textoCaiu(Date.parse(ev.caiu_em)), ms);
        if (ev.tentativas >= TENTATIVAS_AVISO) return null;
        if (ms - (Date.parse(ev.caiu_em) || ms) > PRAZO_REENVIO_MS) {
            ev.tentativas = TENTATIVAS_AVISO;
            console.warn('⚠️ vigia central: aviso de queda nao saiu em 30 min — abandonado');
            return { tipo: 'caiu', enviado: false, motivo: 'prazo_esgotado' };
        }
        const r = await enviarComTeto(textoCaiu(Date.parse(ev.caiu_em)), ms);
        if (r.enviado) ev.avisado = true;
        else if (r.motivo === 'timeout') { ev.avisado = true; ev.retry_caiu_em = iso(ms + RETRY_TALVEZ_MS); }
        else contarFalhaEnvio(ev, 'tentativas', r);
        return { tipo: 'caiu', enviado: Boolean(r.enviado), motivo: r.motivo || null };
    }

    /** "Voltou" de queda avisada; se nao sai, fica pendente pras proximas rodadas boas. */
    async function avisarVolta(ms) {
        const ev = est.evento;
        if (!ev || !ev.voltou_em || !ev.avisado) return null;
        const texto = () => textoVoltou(Date.parse(ev.caiu_em), Date.parse(ev.voltou_em), ev.oscilacoes);
        if (!ev.voltou_pendente) return reenvioTalvez(ev, 'retry_voltou_em', 'voltou', texto(), ms);
        if (ms - (Date.parse(ev.voltou_em) || ms) > PRAZO_REENVIO_MS || (ev.voltou_tentativas || 0) >= TENTATIVAS_AVISO) {
            ev.voltou_pendente = false;
            console.warn('⚠️ vigia central: aviso de volta nao saiu em 30 min — abandonado');
            return { tipo: 'voltou', enviado: false, motivo: 'prazo_esgotado' };
        }
        const r = await enviarComTeto(texto(), ms);
        if (r.motivo === 'timeout') { ev.voltou_pendente = false; ev.retry_voltou_em = iso(ms + RETRY_TALVEZ_MS); }
        else if (r.enviado || !contarFalhaEnvio(ev, 'voltou_tentativas', r)) ev.voltou_pendente = false;
        return { tipo: 'voltou', enviado: Boolean(r.enviado), motivo: r.motivo || null };
    }

    /** 3 falhas seguidas: abre (ou reabre) o evento. */
    async function caiu(ms) {
        const caiuMs = est.primeiraFalhaMs ?? ms;
        const ev = est.evento;
        est.ok = false;
        if (ev && !ev.voltou_em) {
            // Evento aberto (ex.: restart com a central ainda fora): segue o mesmo.
            est.desdeMs = Date.parse(ev.caiu_em) || caiuMs;
            return avisarQueda(ms);
        }
        if (ev && ev.voltou_em && caiuMs - Date.parse(ev.voltou_em) <= JANELA_OSCILACAO_MS) {
            ev.voltou_em = null;
            ev.voltou_pendente = false;   // o "voltou" que nao saiu perdeu o sentido
            ev.voltou_tentativas = 0;
            ev.retry_voltou_em = null;
            ev.oscilacoes++;
            est.desdeMs = Date.parse(ev.caiu_em) || caiuMs;
            console.warn(`⚠️ vigia central: oscilou (${ev.oscilacoes}x) — mesmo evento, sem novo aviso`);
            return { tipo: 'reaberto', enviado: false };
        }
        est.evento = { caiu_em: iso(caiuMs), voltou_em: null, avisado: false, tentativas: 0, oscilacoes: 0, voltou_pendente: false, voltou_tentativas: 0, retry_caiu_em: null, retry_voltou_em: null };
        est.desdeMs = caiuMs;
        console.warn(`🚨 vigia central: sem resposta desde ${horaBRT(caiuMs)} BRT`);
        return avisarQueda(ms);
    }

    /** 2 respostas seguidas depois de cair: fecha o evento. */
    async function voltou(ms) {
        const voltouMs = est.primeiroOkMs ?? ms;
        const ev = est.evento;
        est.ok = true;
        est.desdeMs = voltouMs;
        if (!ev || ev.voltou_em) return null;
        ev.voltou_em = iso(voltouMs);
        ev.retry_caiu_em = null;   // o "voltou" ja diz que caiu
        console.log(`✅ vigia central: voltou (fora ${Math.round((voltouMs - Date.parse(ev.caiu_em)) / MIN)} min)`);
        // "Voltou" so de queda que foi avisada.
        if (!ev.avisado) return { tipo: 'voltou', enviado: false, motivo: 'queda_nao_avisada' };
        ev.voltou_pendente = true;
        ev.voltou_tentativas = 0;
        return avisarVolta(ms);
    }

    async function executar() {
        await carregar();
        const ms = agora();
        const res = await Promise.all(alvos.map((a) => Promise.resolve(sondar(a)).catch(() => ({ ok: false }))));
        const respostas = res.filter((r) => r?.ok === true);
        const antes = est.ok;
        let aviso = null;

        if (res.length && res.every((r) => r?.ok === null)) {
            est.ultimaRodada = 'sem_ferramenta';
            return { indeterminado: 'sem_ferramenta' };
        }

        if (respostas.length) {
            est.atualizadoMs = ms;
            est.ultimoPingMs = Math.min(...respostas.map((r) => (Number.isFinite(r.ms) ? r.ms : Infinity)));
            if (!Number.isFinite(est.ultimoPingMs)) est.ultimoPingMs = null;
            est.falhas = 0;
            est.primeiraFalhaMs = null;
            if (est.oks === 0) est.primeiroOkMs = ms;
            est.oks++;
            if (est.ok === null) {
                // Boot: evento aberto no espelho (o processo caiu com a central
                // fora) conta como "fora" — fecha pela regra normal das 2 respostas.
                const ev = est.evento;
                if (ev && !ev.voltou_em && ms - (Date.parse(ev.caiu_em) || ms) > BOOT_EVENTO_VELHO_MS) {
                    // Aberto ha mais de 2 h e ja de pe no boot: a volta aconteceu
                    // em algum momento do apagao do servidor. Fecha agora; o
                    // "voltou" diz que foi percebido no reinicio, sem duracao.
                    ev.voltou_em = iso(ms);
                    ev.retry_caiu_em = null;
                    ev.voltou_no_reinicio = true;
                    est.ok = true;
                    est.desdeMs = ms;
                    if (ev.avisado) {
                        const r = await enviarComTeto(textoVoltouNoReinicio(Date.parse(ev.caiu_em), ms), ms);
                        aviso = { tipo: 'voltou', enviado: Boolean(r.enviado), motivo: r.motivo || null, no_reinicio: true };
                    } else {
                        aviso = { tipo: 'voltou', enviado: false, motivo: 'queda_nao_avisada', no_reinicio: true };
                    }
                } else if (ev && !ev.voltou_em) { est.ok = false; est.desdeMs = Date.parse(ev.caiu_em) || ms; }
                else { est.ok = true; est.desdeMs = ms; }
            }
            if (aviso) { /* fechado no boot, acima */ }
            else if (est.ok === false && est.oks >= OKS_PARA_VOLTAR) aviso = await voltou(ms);
            else if (est.ok === true) aviso = await avisarVolta(ms);   // "voltou" que nao saiu
        } else {
            // Central muda: so conta se a internet da VPS estiver de pe.
            const ctrl = controle ? await Promise.resolve(sondar(controle)).catch(() => ({ ok: false })) : { ok: true };
            if (ctrl?.ok !== true) {
                est.oks = 0;
                est.ultimaRodada = 'sem_controle';
                return { indeterminado: 'controle_sem_resposta' };
            }
            est.atualizadoMs = ms;
            est.oks = 0;
            est.primeiroOkMs = null;
            if (est.falhas === 0) est.primeiraFalhaMs = ms;
            est.falhas++;
            if (est.falhas >= FALHAS_PARA_CAIR && est.ok !== false) aviso = await caiu(ms);
            else if (est.ok === false) aviso = await avisarQueda(ms);   // aviso que nao saiu tenta de novo
        }
        est.ultimaRodada = respostas.length ? 'ok' : 'falha';
        // WhatsApp fora tenta a cada rodada: nao grava o espelho a cada 30 s por isso.
        const mudou = antes !== est.ok || Boolean(aviso && aviso.motivo !== 'whatsapp_offline');
        await espelhar(ms, mudou);
        return { ok: est.ok, falhas: est.falhas, oks: est.oks, ...(aviso ? { aviso } : {}) };
    }

    async function rodada() {
        if (rodando) return { pulada: 'em_execucao' };
        rodando = true;
        try { return await executar(); } finally { rodando = false; }
    }

    /** O que o painel ve em GET /api/gestao/rede/estado -> central. */
    function estadoPublico() {
        const d = docEspelho();
        return { habilitado: true, ok: d.ok, desde: d.desde, ultimo_ping_ms: d.ultimo_ping_ms, atualizado_em: d.atualizado_em, ultimo_evento: d.evento ? { caiu_em: d.evento.caiu_em, voltou_em: d.evento.voltou_em, duracao_min: d.evento.duracao_min } : null };
    }

    return { rodada, estadoPublico, _estado: est };
}

// ─────────────────────────────────────────────────────
// Instancia unica (timer) e leitura pro painel
// ─────────────────────────────────────────────────────

let instancia = null;

function iniciarVigia(db, deps = {}) {
    if (!instancia) instancia = criarVigia({ db, ...deps });
    return instancia;
}

const vigiaAtual = () => instancia;

/**
 * `central` do GET /api/gestao/rede/estado: da memoria se o vigia roda neste
 * processo; senao do espelho (1 leitura). Desligado e sem espelho: ok null.
 */
async function estadoCentral(db) {
    if (instancia) return instancia.estadoPublico();
    const vazio = { habilitado: habilitado(), ok: null, desde: null, ultimo_ping_ms: null, atualizado_em: null, ultimo_evento: null };
    if (!db) return vazio;
    try {
        const d = await db.collection(COL).doc(DOC).get();
        if (!d.exists) return vazio;
        const x = d.data() || {};
        return {
            habilitado: habilitado(),
            ok: typeof x.ok === 'boolean' ? x.ok : null,
            desde: x.desde ?? null,
            ultimo_ping_ms: x.ultimo_ping_ms ?? null,
            atualizado_em: x.atualizado_em ?? null,
            ultimo_evento: x.evento ? { caiu_em: x.evento.caiu_em ?? null, voltou_em: x.evento.voltou_em ?? null, duracao_min: x.evento.duracao_min ?? null } : null,
        };
    } catch (_) {
        return vazio;
    }
}

module.exports = {
    habilitado,
    parseAlvos,
    alvosDoEnv,
    controleDoEnv,
    controleCompativel,
    sondarIcmp,
    sondarTcp,
    criarVigia,
    iniciarVigia,
    vigiaAtual,
    estadoCentral,
    textoCaiu,
    textoVoltou,
    textoVoltouNoReinicio,
    INTERVALO_MS,
    PRIMEIRA_RODADA_MS,
    FALHAS_PARA_CAIR,
    OKS_PARA_VOLTAR,
    JANELA_OSCILACAO_MS,
    COL,
    DOC,
    _reset: () => { instancia = null; },
};
