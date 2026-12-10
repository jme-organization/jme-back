// scripts/migrarAgendamentos.js
// Copia os agendamentos futuros e nao concluidos para ocorrencia + OS (fatia E2).
//
//   node scripts/migrarAgendamentos.js            -> SIMULA (so conta, nao grava nada)
//   node scripts/migrarAgendamentos.js --gravar   -> grava
//
// --gravar so na virada, junto com a tela nova de OS no painel; com as flags
// desligadas o script avisa. Idempotente (rodar duas vezes nao duplica), nunca
// apaga, nao muda o status do agendamento (so marca `migrado_para`). Regra em
// services/atendimento/migrarAgendamentos.js.
'use strict';

require('dotenv').config();

async function main() {
    const gravar = process.argv.includes('--gravar');
    const { db } = require('../config/firebase');
    const { migrarAgendamentos } = require('../services/atendimento/migrarAgendamentos');
    console.log(gravar ? 'Modo GRAVAR: as ocorrencias e OS serao criadas.' : 'Modo SIMULAR (padrao): nada sera gravado. Use --gravar para gravar.');
    if (process.env.OS_ENABLED !== 'true' || process.env.ATENDIMENTO_V2_ENABLED !== 'true') {
        console.warn('AVISO: OS_ENABLED e/ou ATENDIMENTO_V2_ENABLED estao desligadas. A migracao com --gravar e para a');
        console.warn('       virada, junto com a tela nova de OS no painel; antes disso, so simular.');
    }
    const r = await migrarAgendamentos(db, { gravar, popPorId: require('../services/popRede').popPorId, log: (m) => console.log(`  ${m}`) });
    console.log(`Hoje (BRT): ${r.hoje} | lidos: ${r.lidos} | passados (ficam): ${r.passados} | a migrar: ${r.migraveis} | ja migrados: ${r.ja_migrados} | migrados agora: ${r.migrados}`);
    if (!gravar) for (const it of r.itens.filter((x) => x.status === 'simulado')) console.log(`  ${it.agendamento}: ${it.data} ${it.periodo ?? ''} contrato=${it.contrato_id ?? '-'} pop=${it.pop_id ?? '-'}`);
    if (r.sem_contrato.length) console.log(`Sem contrato (OS com sem_contrato:true, ligar a mao): ${r.sem_contrato.join(', ')}`);
    if (!gravar && r.migraveis) console.log('Rode de novo com --gravar para criar as ocorrencias e as OS.');
}

main().then(() => process.exit(0)).catch((e) => {
    console.error('Falhou:', e?.stack || e);
    process.exit(1);
});
