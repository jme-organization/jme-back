// services/alertaService.js
//
// Alerta de bot caido. O watchdog ja detecta a queda e reconecta sozinho, mas
// quando a reconexao nao resolve (sessao invalida esperando QR, frozen start,
// Chrome morto) ninguem fica sabendo: o container segue de pe, a API responde,
// e as cobrancas simplesmente nao saem. Foi assim que o bot passou 11 dias
// offline em agosto/2026 sem nenhum aviso.
//
// O canal e um webhook generico (ALERTA_WEBHOOK_URL) porque o WhatsApp nao
// serve pra avisar que o WhatsApp caiu. O formato do corpo sai da propria URL:
// ntfy, Discord, Slack e Telegram sao detectados; qualquer outro endpoint
// recebe JSON { evento, texto, em }.
//
// Sem ALERTA_WEBHOOK_URL configurada o servico continua funcionando: ele so
// registra em log_alertas no Firestore e no console, sem enviar nada.

// Lido a cada uso (nao no require): o teste troca o ambiente, e trocar o .env
// exige restart de qualquer jeito.
//
// ALERTA_WEBHOOK_URL aceita VARIAS URLs separadas por virgula: o aviso sai por
// todas (ex.: ntfy + Discord), porque um canal so que o dono nao ve vira 5 dias
// de bot parado (dez/2026: os lembretes chegaram ao ntfy com HTTP 200 a cada 6h e
// ninguem viu).
const cfg = () => ({
    minutosParaAlertar:  Number(process.env.ALERTA_MINUTOS || 15),
    horasEntreLembretes: Number(process.env.ALERTA_LEMBRETE_HORAS || 6),
    // Queda longa escala: depois de N horas fora o lembrete passa a sair com
    // prioridade maxima e num intervalo curto.
    horasParaEscalar:    Number(process.env.ALERTA_ESCALA_APOS_HORAS || 24),
    horasEntreEscalados: Number(process.env.ALERTA_ESCALA_LEMBRETE_HORAS || 1),
    webhooks: (process.env.ALERTA_WEBHOOK_URL || '').split(',').map(u => u.trim()).filter(Boolean),
    telegramChatId: (process.env.ALERTA_TELEGRAM_CHAT_ID || '').trim(),
});
const TIMEOUT_MS            = 10000;
// Se TODOS os canais falham, tenta de novo em 30min (e nao so no proximo lembrete).
const RETENTAR_FALHA_MS     = 30 * 60000;

// Estado em memoria. O espelho no Firestore (config/alerta_bot) existe pra
// sobreviver a restart do container: sem ele, um bot que reinicia em loop
// enquanto esta caido reenviaria o alerta a cada boot.
let offlineDesde   = null;
let alertado       = false;
let ultimoAlertaEm = null;
let db             = null;

// A restauracao do Firestore corre em paralelo com a conexao do WhatsApp: o
// index.js chama iniciar() e logo em seguida inicializarWhatsApp(), e o 'ready'
// pode chegar antes do get() voltar. Sem trava, a leitura antiga sobrescrevia o
// estado ja reportado — o bot conectado herdava `alertado: true` de uma queda
// velha e disparava um "voltou" (ou um "caiu") que nao existiu. reportarEstado
// espera esta promessa antes de encostar no estado.
let iniciando     = null;
let estadoTocado  = false;

// Ultimo estado conhecido, so pra saber se houve transicao. O log do Docker morre
// junto com o container (um `--force-recreate` levou duas semanas de historico em
// 02/09/2026), entao o que precisa ser medido ao longo do tempo vai pro Firestore.
let ultimoOnline = null;

const agora = () => Date.now();
const minutos = (ms) => Math.round(ms / 60000);

function duracaoLegivel(ms) {
    const m = minutos(ms);
    if (m < 60) return `${m}min`;
    const h = Math.floor(m / 60);
    return `${h}h${String(m % 60).padStart(2, '0')}`;
}

// O corpo muda por destino, mas a decisao sai so da URL — nada de mais uma
// variavel de ambiente pra manter em sincronia com ela.
// `prioridade` (ntfy: min|low|default|high|urgent) so tem efeito no ntfy; header
// HTTP nao aceita acento nem emoji, entao o titulo e ASCII puro.
function montarRequisicao(url, texto, { titulo = 'JME bot', prioridade = 'default', tags = '' } = {}, telegramChatId = '') {
    const json = (obj) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

    if (url.includes('ntfy.sh')) {
        const headers = { 'Content-Type': 'text/plain', Title: titulo, Priority: prioridade };
        if (tags) headers.Tags = tags;
        return { method: 'POST', headers, body: texto };
    }
    if (url.includes('discord.com/api/webhooks')) return json({ content: texto });
    if (url.includes('hooks.slack.com'))          return json({ text: texto });
    if (url.includes('api.telegram.org'))         return json({ chat_id: telegramChatId, text: texto });
    return json({ evento: 'bot_whatsapp', texto, prioridade, em: new Date().toISOString() });
}

async function enviarUm(url, texto, opcoes, telegramChatId) {
    if (url.includes('api.telegram.org') && !telegramChatId) {
        return { enviado: false, motivo: 'ALERTA_TELEGRAM_CHAT_ID nao configurado' };
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
        const r = await fetch(url, { ...montarRequisicao(url, texto, opcoes, telegramChatId), signal: ctrl.signal });
        return r.ok ? { enviado: true } : { enviado: false, motivo: `HTTP ${r.status}` };
    } catch (e) {
        return { enviado: false, motivo: e.name === 'AbortError' ? `timeout ${TIMEOUT_MS}ms` : e.message };
    } finally {
        clearTimeout(t);
    }
}

// Envia por todos os canais. `enviado` e verdadeiro se PELO MENOS UM entregou.
async function enviarWebhook(texto, opcoes = {}) {
    const { webhooks, telegramChatId } = cfg();
    if (!webhooks.length) return { enviado: false, motivo: 'ALERTA_WEBHOOK_URL nao configurada' };
    const resultados = await Promise.all(webhooks.map(u => enviarUm(u, texto, opcoes, telegramChatId)));
    const ok = resultados.filter(r => r.enviado).length;
    if (ok) return { enviado: true, canais: webhooks.length, entregues: ok };
    return { enviado: false, motivo: resultados.map(r => r.motivo).join('; ') };
}

async function registrar(evento, texto, extra = {}, opcoes = {}) {
    const envio = await enviarWebhook(texto, opcoes);
    console.warn(`🔔 Alerta [${evento}]: ${texto}${envio.enviado ? '' : ` (webhook nao enviado: ${envio.motivo})`}`);

    if (!db) return envio;
    try {
        await db.collection('log_alertas').add({
            evento,
            texto,
            enviado_em: new Date().toISOString(),
            webhook_ok: envio.enviado,
            webhook_erro: envio.enviado ? null : envio.motivo,
            ...extra,
        });
    } catch (e) {
        console.error('⚠️ Falha ao gravar log_alertas:', e.message);
    }
    return envio;
}

// Diario de conexao: uma linha por transicao, mais toda reemissao de 'ready'.
// Sao 2 a 5 documentos por dia. Serve pra responder uma pergunta concreta: o
// 'ready' que reaparece sozinho uma vez por dia (sem 'disconnected' antes) e
// rotina, ou e o vizinho das quedas? Com uma semana disso da pra decidir.
async function registrarConexao(evento, extra = {}) {
    if (!db) return;
    try {
        await db.collection('log_conexao').add({
            evento,
            criado_em: new Date().toISOString(),
            uptime_processo_s: Math.round(process.uptime()),
            ...extra,
        });
    } catch (e) {
        console.error('⚠️ Falha ao gravar log_conexao:', e.message);
    }
}

async function salvarEstado() {
    if (!db) return;
    try {
        await db.collection('config').doc('alerta_bot').set({
            offline_desde:    offlineDesde,
            alertado,
            ultimo_alerta_em: ultimoAlertaEm,
            atualizado_em:    new Date().toISOString(),
        });
    } catch (e) {
        console.error('⚠️ Falha ao salvar estado do alerta:', e.message);
    }
}

function iniciar(firebaseDb) {
    db = firebaseDb;
    iniciando = (async () => {
        try {
            const doc = await db.collection('config').doc('alerta_bot').get();
            // Quem chegou primeiro manda: se o WhatsApp ja reportou estado real
            // enquanto o get() vinha, o disco esta velho e nao entra.
            if (doc.exists && !estadoTocado) {
                const d = doc.data();
                offlineDesde   = d.offline_desde ?? null;
                alertado       = !!d.alertado;
                ultimoAlertaEm = d.ultimo_alerta_em ?? null;
            }
        } catch (e) {
            console.error('⚠️ Falha ao restaurar estado do alerta:', e.message);
        }
        const c = cfg();
        console.log(`🔔 Alerta de queda: ${c.webhooks.length ? `${c.webhooks.length} canal(is) configurado(s)` : 'SEM webhook (so grava log_alertas)'} | limiar ${c.minutosParaAlertar}min`);
    })();
    return iniciando;
}

// Unica porta de entrada, chamada quando o estado real do WhatsApp e conhecido:
// no 'ready', no 'disconnected' e a cada volta do watchdog. O servico nao tem
// timer proprio de proposito — assim ele nunca alerta por conta propria.
async function reportarEstado(online, motivo = '', origem = '') {
    if (iniciando) await iniciando;
    estadoTocado = true;

    const mudou = ultimoOnline !== online;
    ultimoOnline = online;

    // O watchdog reporta de 5 em 5 minutos; so a transicao vira registro. Ja o
    // 'ready' entra sempre, porque a reemissao (ready com o bot ja online) e
    // exatamente o fenomeno que se quer medir.
    if (origem === 'ready') {
        await registrarConexao('ready', { reemissao: !mudou, motivo: motivo || null });
    } else if (mudou) {
        await registrarConexao(online ? 'online' : 'offline', { origem: origem || null, motivo: motivo || null });
    }

    if (online) {
        if (alertado && offlineDesde) {
            const fora = agora() - offlineDesde;
            await registrar('bot_voltou', `✅ Bot WhatsApp voltou. Ficou ${duracaoLegivel(fora)} fora.`, { minutos_fora: minutos(fora) });
        }
        if (offlineDesde !== null || alertado) {
            offlineDesde = null;
            alertado = false;
            ultimoAlertaEm = null;
            await salvarEstado();
        }
        return;
    }

    if (offlineDesde === null) {
        offlineDesde = agora();
        await salvarEstado();
        return;
    }

    const fora = agora() - offlineDesde;
    const c = cfg();

    // Queda curta que o watchdog cura sozinho nao vira alerta: em 31/08/2026 o
    // bot caiu e voltou sem QR em poucos minutos. Acordar o dono nesse caso
    // ensina ele a ignorar o alerta, que e o pior estado possivel.
    if (fora < c.minutosParaAlertar * 60000) return;

    const escalado = fora >= c.horasParaEscalar * 3600000;
    const intervalo = (escalado ? c.horasEntreEscalados : c.horasEntreLembretes) * 3600000;

    if (!alertado) {
        alertado = true;
        ultimoAlertaEm = agora();
        await salvarEstado();
        const envio = await registrar(
            'bot_caiu',
            `🔴 Bot WhatsApp fora do ar ha ${duracaoLegivel(fora)}${motivo ? ` (${motivo})` : ''}. Cobranca automatica nao esta saindo.`,
            { minutos_fora: minutos(fora), motivo: motivo || null },
            { titulo: 'JME bot FORA DO AR', prioridade: 'high', tags: 'rotating_light' },
        );
        await agendarRetentativa(envio, intervalo);
        return;
    }

    // Continua caido: lembrete espacado, pra nao virar spam de 5 em 5 minutos.
    if (ultimoAlertaEm && agora() - ultimoAlertaEm < intervalo) return;
    ultimoAlertaEm = agora();
    await salvarEstado();
    const envio = await registrar(
        'bot_caiu_lembrete',
        `🔴 Bot WhatsApp continua fora ha ${duracaoLegivel(fora)}${motivo ? ` (${motivo})` : ''}.${escalado ? ' Sem cobranca saindo: abra o painel e use Desconectar e limpar sessao.' : ''}`,
        { minutos_fora: minutos(fora), motivo: motivo || null, escalado },
        { titulo: escalado ? 'JME bot FORA HA DIAS' : 'JME bot continua fora', prioridade: escalado ? 'urgent' : 'high', tags: 'rotating_light' },
    );
    await agendarRetentativa(envio, intervalo);
}

// Nenhum canal entregou: puxa o proximo envio para daqui a 30min em vez de
// esperar o intervalo inteiro (6h) com o dono sem saber de nada.
async function agendarRetentativa(envio, intervalo) {
    if (envio?.enviado) return;
    ultimoAlertaEm = agora() - Math.max(0, intervalo - RETENTAR_FALHA_MS);
    await salvarEstado();
}

function estado() {
    return {
        webhookConfigurado: cfg().webhooks.length > 0,
        canais:             cfg().webhooks.length,
        limiarMinutos:      cfg().minutosParaAlertar,
        offlineDesde,
        alertado,
        ultimoAlertaEm,
    };
}

// Aviso avulso, pra quem tem algo pontual a dizer no mesmo canal (hoje: a
// checagem semanal do build do WhatsApp Web). Nao mexe na maquina de estado de
// queda — so empurra a mensagem e grava em log_alertas.
async function notificar(evento, texto, extra = {}) {
    await registrar(evento, texto, extra, { titulo: 'JME bot', prioridade: 'high', tags: 'warning' });
}

// So para teste: volta o servico ao estado de boot.
function _resetarParaTeste() {
    offlineDesde = null; alertado = false; ultimoAlertaEm = null; db = null;
    iniciando = null; estadoTocado = false; ultimoOnline = null;
}

module.exports = { iniciar, reportarEstado, estado, notificar, _resetarParaTeste };
