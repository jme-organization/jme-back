// services/whatsappService.js

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Executa uma promise com timeout. Se demorar mais que ms, rejeita.
function comTimeout(promise, ms = 30000, label = '') {
    let timer;
    const limite = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${ms/1000}s)${label ? ': ' + label : ''}`)), ms);
    });
    // Limpa o relogio ao terminar: sem isso cada envio deixava um timer vivo ate o teto.
    return Promise.race([promise, limite]).finally(() => clearTimeout(timer));
}

// Marca "digitando..." antes de enviar e espera um tempo proporcional ao
// tamanho do texto.
//
// Mensagem que aparece do nada, instantanea e em sequencia, e um dos padroes
// que o WhatsApp usa pra separar robo de pessoa — nenhuma pessoa manda tres
// paragrafos em zero segundo. O teto de 9s evita arrastar um disparo grande.
//
// Falhar aqui nunca pode impedir o envio: numero com quem nunca se conversou
// pode nao ter chat resolvivel, e nesse caso seguimos direto pro sendMessage.
async function simularDigitacao(client, chatId, mensagem) {
    try {
        const chat = await comTimeout(client.getChatById(chatId), 15000, `getChatById ${chatId}`);
        // comTimeout obrigatorio aqui: sendStateTyping cai num pupPage.evaluate, que
        // NAO rejeita quando a pagina do WhatsApp Web congela — simplesmente nunca
        // retorna. Como o disparo percorre os clientes em serie, um unico travamento
        // sem teto congelaria o lote inteiro em silencio.
        await comTimeout(chat.sendStateTyping(), 10000, `sendStateTyping ${chatId}`);
        const base = Math.min(1500 + mensagem.length * 20, 9000);
        await sleep(base + Math.floor(Math.random() * 1500));
    } catch (_) {
        // sem digitacao e melhor que sem mensagem
    }
}

// Envia mensagem resolvendo o numero via getNumberId ANTES de enviar.
// sendMessage() direto num numero nao resolvido pode "suceder" sem erro
// (sistema de LID do WhatsApp) mas nunca sair de verdade — por isso sempre
// resolvemos o contato real primeiro em vez de tentar formatos no chute.
async function enviarMensagemSegura(client, numeroLimpo, mensagem, opts = {}) {
    const { digitar = true } = opts;
    try {
        const contato = await comTimeout(client.getNumberId(numeroLimpo), 15000, `getNumberId ${numeroLimpo}`);
        if (!contato?._serialized) {
            return { sucesso: false, erro: `Número ${numeroLimpo} não registrado no WhatsApp` };
        }
        if (digitar) await simularDigitacao(client, contato._serialized, mensagem);
        // linkPreview desligado: a chave PIX por e-mail vira link automatico e o
        // WhatsApp cola um cartao de preview do gmail.com no topo da cobranca. Fica
        // feio e, em mensagem enviada em lote, preview de link conta como sinal de
        // spam. A lib so respeita quando o valor e exatamente false (Client.js).
        const enviada = await comTimeout(client.sendMessage(contato._serialized, mensagem, { linkPreview: false }), 30000, `sendMessage ${contato._serialized}`);
        // `id` e o id da mensagem no WhatsApp (quem grava historico usa pra dedupe).
        return { sucesso: true, numero: contato._serialized, id: enviada?.key?.id || null };
    } catch (error) {
        return { sucesso: false, erro: error.message };
    }
}

module.exports = { enviarMensagemSegura, comTimeout, simularDigitacao, sleep };
