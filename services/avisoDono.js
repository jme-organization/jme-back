// services/avisoDono.js
// Aviso de acesso para o dono: uso da entrada de emergencia, pedido de
// permissao novo. Sai pelo WhatsApp dos numeros do ADMIN_PHONE (sempre com
// comTimeout) e pelo canal de alerta (webhook + log_alertas). Nunca lanca: aviso
// que falha nao pode derrubar o login nem o pedido.
'use strict';

const { comTimeout } = require('./whatsappService');

let estado = { getClient: () => null, administradores: [] };

/** Chamado uma vez no boot pelo index.js. */
function configurar({ getClient, administradores } = {}) {
    estado = {
        getClient: typeof getClient === 'function' ? getClient : () => null,
        administradores: Array.isArray(administradores) ? administradores : [],
    };
}

async function avisar(evento, texto) {
    const enviados = [];
    try {
        await require('./alertaService').notificar(evento, texto);
    } catch (e) {
        console.error('⚠️ aviso ao dono (alerta) falhou:', e.message);
    }
    let client = null;
    try { client = estado.getClient(); } catch (_) {}
    if (!client || typeof client.sendMessage !== 'function') return { whatsapp: 0 };
    for (const adm of estado.administradores) {
        try {
            await comTimeout(client.sendMessage(adm, texto), 30000, 'sendMessage-aviso-acesso');
            enviados.push(adm);
        } catch (e) {
            console.error('⚠️ aviso ao dono (WhatsApp) falhou:', e.message);
        }
    }
    return { whatsapp: enviados.length };
}

/** Numero solto (ex.: '(43) 99999-0000') -> JID do WhatsApp; invalido = null. */
function paraWhatsapp(numero) {
    const d = String(numero || '').replace(/\D/g, '');
    if (d.length < 10 || d.length > 13) return null;
    return `${d.startsWith('55') ? d : `55${d}`}@c.us`;
}

/**
 * Mensagem para os numeros do ADMIN_PHONE (`paraDono`) e/ou numeros avulsos
 * (ex.: socio de POP no relatorio semanal). Sempre com comTimeout; nunca lanca.
 */
async function enviar(texto, { numeros = [], paraDono = false } = {}) {
    let client = null;
    try { client = estado.getClient(); } catch (_) {}
    if (!client || typeof client.sendMessage !== 'function') return { whatsapp: 0, sem_cliente: true };
    const destinos = [...new Set([...(paraDono ? estado.administradores : []), ...numeros.map(paraWhatsapp).filter(Boolean)])];
    let enviados = 0;
    let talvez = 0;
    for (const destino of destinos) {
        try {
            await comTimeout(client.sendMessage(destino, texto), 30000, 'sendMessage-aviso');
            enviados++;
        } catch (e) {
            // Timeout nao prova que nao saiu: quem chama trata como "talvez enviado"
            // e nao reenvia (relatorio semanal, revisao 2 do PR #69, item 10).
            if (/^Timeout/.test(String(e?.message))) talvez++;
            console.error('⚠️ aviso (WhatsApp) falhou:', e.message);
        }
    }
    return { whatsapp: enviados, talvez, destinos: destinos.length };
}

module.exports = { configurar, avisar, enviar, paraWhatsapp };
