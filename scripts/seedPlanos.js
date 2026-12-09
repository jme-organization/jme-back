// scripts/seedPlanos.js
// Copia sgp_planos para a colecao `planos` (nossa tabela). Dry-run por padrao.
//   node scripts/seedPlanos.js            # so mostra o que criaria
//   node scripts/seedPlanos.js --gravar   # grava (nunca sobrescreve plano com o mesmo origem_sgp_id)
'use strict';

const { planejarSeed, gravarSeed } = require('../services/efi/planos');

async function main(argv = process.argv.slice(2), db = null) {
    const gravar = argv.includes('--gravar');
    if (!db) {
        require('dotenv').config();
        db = require('../config/firebase').db;
    }
    const { criar, pular } = await planejarSeed(db);
    console.log(`${gravar ? 'GRAVAR' : 'DRY-RUN'}: ${criar.length} plano(s) a criar, ${pular.length} pulado(s).`);
    criar.forEach((p) => console.log(`  + ${p.nome} | ${p.tipo} | ${p.velocidade_mb || '?'} Mb | R$ ${(p.valor_centavos / 100).toFixed(2)} | sgp:${p.origem_sgp_id}`));
    pular.forEach((p) => console.log(`  - ${p.nome || '(sem nome)'} sgp:${p.origem_sgp_id} -> ${p.motivo}`));
    if (gravar) console.log(`Gravados: ${await gravarSeed(db, criar)}`);
    else console.log('Nada gravado. Use --gravar para criar.');
    return { criar, pular };
}

if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });

module.exports = { main };
