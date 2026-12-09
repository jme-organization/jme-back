// scripts/checar-versoes.js
// Uso: node scripts/checar-versoes.js
//
// Leitura sob demanda da versao do motor do WhatsApp. Responde as perguntas que
// decidem quando mexer:
//   1. Ja saiu Baileys estavel? (producao entrou no 7.0.0-rc14 por necessidade)
//   2. A versao instalada ainda esta publicada? (o deploy roda npm install dentro
//      do docker build — pacote despublicado quebra o proximo deploy)
//
// O bot roda essa checagem sozinho toda semana e so avisa quando ha o que fazer.
// Este script e pra olhar na hora que der vontade.
//
// Antes de 04/09/2026 aqui tambem se conferia o pin de build do WhatsApp Web e a
// falha HIGH do extract-zip. As duas sairam com o whatsapp-web.js: o pin existia
// pro Chrome embarcado, e a HIGH vinha da cadeia do puppeteer, que so estava no
// projeto por causa dele.

require('dotenv').config();

const { checarBaileys, resumirBaileys } = require('../services/versaoWhatsApp');

(async () => {
    console.log('='.repeat(64));
    console.log('🔎 CHECAGEM DE VERSAO — motor do WhatsApp (Baileys)');
    console.log('='.repeat(64));

    const b = await checarBaileys();
    console.log('\n' + resumirBaileys(b));

    if (b.instalada && !b.erro) {
        console.log(`\n   Instalado:   ${b.instalada}`);
        console.log(`   npm latest:  ${b.latest || '?'}`);
        console.log(`   npm legacy:  ${b.legacy || '?'}`);
        console.log(`   Ha o que fazer: ${b.acao ? 'SIM' : 'nao'}`);

        if (b.instaladaEhPrerelease && !b.latestEhEstavel) {
            console.log('\n   Nao ha estavel publicado. NAO voltar pra linha 6.x: ela e anterior a');
            console.log('   migracao LID do WhatsApp e entrega mensagem indecifravel — foi o bug de');
            console.log('   04/09/2026, em que o log dizia "3 enviadas, 0 falhas" e ninguem recebia.');
        }
    }

    console.log('\n' + '='.repeat(64));
    process.exit(0);
})();
