// scripts/migration-nome-normalizado.js
// Uso:   node scripts/migration-nome-normalizado.js
// Teste: node scripts/migration-nome-normalizado.js --dry-run
//
// Preenche `nome_normalizado` em quem nao tem. O campo e escrito no cadastro e
// na edicao (routes/clientes.js), mas quem entrou antes disso ficou sem — em
// 02/09/2026 eram 43 dos 69 clientes.
//
// Importa porque `buscarClientePorNome` tenta primeiro a busca por
// `nome_normalizado` (acento e caixa ja resolvidos) e so cai no fallback por
// `nome` quando ela nao acha nada. O fallback compara o nome cru capitalizado,
// entao "MARLENE" ou "adriana" nao batem, e o cliente some da busca do painel.

require('dotenv').config();

const { db } = require('../config/firebase');

const BATCH_SIZE = 400;

const normalizar = (nome) => (nome || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

async function migrar(dryRun = false) {
    console.log('='.repeat(60));
    console.log('🔄 MIGRAÇÃO: preenche nome_normalizado');
    console.log(`🧪 Modo DRY_RUN: ${dryRun ? 'SIM' : 'NÃO'}`);
    console.log('='.repeat(60));

    const snapshot = await db.collection('clientes').get();
    console.log(`\n📊 Total de clientes na base: ${snapshot.size}`);

    const paraMigrar = [];
    snapshot.docs.forEach(doc => {
        const data = doc.data();
        const esperado = normalizar(data.nome);
        if (!esperado) return;                       // cliente sem nome: nada a derivar
        if (data.nome_normalizado === esperado) return;
        paraMigrar.push({ id: doc.id, nome: data.nome, de: data.nome_normalizado, para: esperado });
    });

    console.log(`🎯 Clientes para atualizar: ${paraMigrar.length}`);
    if (paraMigrar.length === 0) {
        console.log('\n✅ Nenhum cliente precisa de migração.');
        return;
    }

    if (dryRun) {
        console.log('\n🧪 DRY RUN — O que seria feito:');
        console.log('─'.repeat(60));
        paraMigrar.forEach(c => console.log(`   ${c.nome} (${c.id}): ${c.de === undefined ? '(vazio)' : `"${c.de}"`} → "${c.para}"`));
        console.log('─'.repeat(60));
        console.log(`\n📊 Total: ${paraMigrar.length} clientes seriam atualizados.`);
        return;
    }

    let atualizados = 0, erros = 0, lote = 0;
    for (let i = 0; i < paraMigrar.length; i += BATCH_SIZE) {
        const fatia = paraMigrar.slice(i, i + BATCH_SIZE);
        lote++;
        const batch = db.batch();
        fatia.forEach(c => batch.update(db.collection('clientes').doc(c.id), { nome_normalizado: c.para }));
        try {
            await batch.commit();
            atualizados += fatia.length;
            console.log(`   ✅ Batch ${lote} concluído: ${fatia.length} atualizados`);
        } catch (error) {
            erros += fatia.length;
            console.error(`   ❌ Erro no batch ${lote}:`, error.message);
        }
    }

    console.log('\n' + '='.repeat(60));
    console.log(`✅ Atualizados: ${atualizados}   ❌ Erros: ${erros}`);
    console.log('='.repeat(60));
    if (erros > 0) process.exit(1);
}

migrar(process.argv.includes('--dry-run')).catch(e => {
    console.error('\n❌ ERRO FATAL NA MIGRAÇÃO:', e);
    process.exit(1);
});
