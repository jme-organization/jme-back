// scripts/migrarChamados.js
// Copia os chamados abertos/em atendimento para atd_ocorrencias (fatia E1).
//
//   node scripts/migrarChamados.js            -> SIMULA (so conta, nao grava nada)
//   node scripts/migrarChamados.js --gravar   -> grava
//
// --gravar so na virada da E5 (plano ocorrencias-e-os, "Como se prova"); com a flag
// desligada o script avisa. Idempotente (rodar duas vezes nao duplica), nunca apaga, nao muda o status do
// chamado (so marca `migrado_para`). Regra em services/atendimento/migrarChamados.js.
'use strict';

require('dotenv').config();

async function main() {
    const gravar = process.argv.includes('--gravar');
    const { db } = require('../config/firebase');
    const { migrarChamados } = require('../services/atendimento/migrarChamados');
    console.log(gravar ? 'Modo GRAVAR: as ocorrencias serao criadas.' : 'Modo SIMULAR (padrao): nada sera gravado. Use --gravar para gravar.');
    if (process.env.ATENDIMENTO_V2_ENABLED !== 'true') {
        console.warn('AVISO: ATENDIMENTO_V2_ENABLED esta desligada. A migracao com --gravar e para a virada da E5,');
        console.warn('       junto com a fila nova do painel; antes disso, so simular.');
    }
    const r = await migrarChamados(db, { gravar, popPorId: require('../services/popRede').popPorId, log: (m) => console.log(`  ${m}`) });
    console.log(`Lidos: ${r.lidos} | a migrar: ${r.migraveis} | ja migrados: ${r.ja_migrados} | migrados agora: ${r.migrados}`);
    if (!gravar && r.migraveis) console.log('Rode de novo com --gravar para criar as ocorrencias.');
}

main().then(() => process.exit(0)).catch((e) => {
    console.error('Falhou:', e?.stack || e);
    process.exit(1);
});
