// Motor do WhatsApp. Desde 04/09/2026 existe um só: Baileys.
//
// O interruptor de dois motores foi andaime, e cumpriu o papel dele — permitiu
// pôr o Baileys em produção com rollback de uma linha no .env. O whatsapp-web.js
// saiu do projeto porque parou de funcionar de verdade: o Client.inject morria
// deterministicamente no pareamento (11 dias offline em agosto, 30min em 02/09),
// e ele carregava um Chrome inteiro embarcado — 1,7 GB de imagem, ~700 MB de RAM
// e a falha HIGH do extract-zip, que só existia por causa do puppeteer.
//
// ENGINE continua exportado porque o resto do projeto lê essa constante; agora é
// sempre 'baileys'. WHATSAPP_ENGINE apontando pra outra coisa falha na cara, em
// vez de cair silenciosamente num motor que não existe mais.
const ENGINE = 'baileys';

function criarNovoClient() {
    const pedido = (process.env.WHATSAPP_ENGINE || '').trim().toLowerCase();
    if (pedido && pedido !== 'baileys') {
        throw new Error(
            `WHATSAPP_ENGINE=${pedido} não existe mais — o whatsapp-web.js foi removido do projeto em 04/09/2026. ` +
            'Use WHATSAPP_ENGINE=baileys ou remova a variável do .env.',
        );
    }
    return require('./baileysEngine').criarClient();
}

module.exports = { ENGINE, criarNovoClient };
