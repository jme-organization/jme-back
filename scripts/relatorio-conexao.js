// scripts/relatorio-conexao.js
// Uso: node scripts/relatorio-conexao.js [dias]   (padrao: 7)
//
// Le a colecao log_conexao e responde a pergunta aberta em 02/09/2026: o evento
// `ready` que reaparece sozinho, sem `disconnected` antes, e rotina do
// whatsapp-web.js recarregando a pagina, ou e o vizinho das quedas?
//
// O criterio esta escrito aqui pra decisao nao virar impressao: se a maioria das
// quedas acontece logo depois de uma reemissao de `ready`, e causa e vale
// investigar a navegacao da pagina. Se as quedas aparecem espalhadas, e rotina e
// o assunto fecha.

require('dotenv').config();

const { db } = require('../config/firebase');

const JANELA_MIN = 15;   // minutos entre a reemissao e a queda pra contar como "logo depois"

const hora = (iso) => new Date(iso).toISOString().replace('T', ' ').slice(0, 19) + 'Z';

(async () => {
    const dias = Number(process.argv[2]) || 7;
    const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();

    const snap = await db.collection('log_conexao')
        .where('criado_em', '>=', desde)
        .orderBy('criado_em', 'asc')
        .limit(1000)
        .get();

    const eventos = snap.docs.map(d => d.data());
    console.log('='.repeat(64));
    console.log(`📈 DIARIO DE CONEXAO — ultimos ${dias} dia(s): ${eventos.length} evento(s)`);
    console.log('='.repeat(64));

    if (eventos.length === 0) {
        console.log('\nNada registrado. Se o bot subiu depois de 02/09/2026, so esperar mais dias.');
        process.exit(0);
    }

    const readys      = eventos.filter(e => e.evento === 'ready');
    const reemissoes  = readys.filter(e => e.reemissao === true);
    const quedas      = eventos.filter(e => e.evento === 'offline');

    console.log(`\nready:      ${readys.length}   (${reemissoes.length} reemissao/reemissoes — chegaram com o bot ja online)`);
    console.log(`offline:    ${quedas.length}`);

    // Quantas quedas vieram logo depois de uma reemissao.
    let quedasAposReemissao = 0;
    for (const q of quedas) {
        const tq = new Date(q.criado_em).getTime();
        const perto = reemissoes.some(r => {
            const dt = tq - new Date(r.criado_em).getTime();
            return dt >= 0 && dt <= JANELA_MIN * 60000;
        });
        if (perto) quedasAposReemissao++;
    }

    console.log('\n--- linha do tempo ---');
    eventos.forEach(e => {
        const marca = e.evento === 'ready' ? (e.reemissao ? 'ready (REEMISSAO)' : 'ready') : e.evento;
        console.log(`  ${hora(e.criado_em)}  ${marca}${e.motivo ? '  — ' + e.motivo : ''}`);
    });

    console.log('\n--- veredito ---');
    if (quedas.length === 0) {
        console.log(`Nenhuma queda no periodo. As ${reemissoes.length} reemissao(oes) de ready nao vieram acompanhadas`);
        console.log('de nada — indicio de que e rotina da lib, nao sintoma. Repetir a leitura numa janela maior');
        console.log('antes de fechar o assunto de vez.');
    } else {
        const pct = Math.round((quedasAposReemissao / quedas.length) * 100);
        console.log(`${quedasAposReemissao} de ${quedas.length} queda(s) (${pct}%) aconteceram ate ${JANELA_MIN}min depois de uma reemissao de ready.`);
        if (pct >= 50) {
            console.log('👉 Padrao: a reemissao PRECEDE a queda. Vale investigar a navegacao da pagina do');
            console.log('   WhatsApp Web (foi "Execution context was destroyed ... because of a navigation"');
            console.log('   que derrubou o bot em 31/08/2026).');
        } else {
            console.log('👉 Sem padrao: as quedas nao seguem as reemissoes. Tratar o ready diario como rotina');
            console.log('   da lib e fechar a pendencia.');
        }
    }
    console.log('='.repeat(64));
    process.exit(0);
})().catch(e => {
    console.error('❌ Erro no relatorio:', e.message);
    process.exit(1);
});
