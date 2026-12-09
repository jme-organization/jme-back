// scripts/migration-telefone-sufixo.js
// Uso: node scripts/migration-telefone-sufixo.js [--aplicar]
//
// Sem --aplicar apenas RELATA (dry-run). Com --aplicar grava.
//
// Preenche `telefones` e `telefones_sufixo` nos clientes já existentes. O sufixo
// de 8 dígitos é o que permite achar o cliente pelo número que chega do WhatsApp
// sem varrer a coleção — antes disso a busca caía num
// `db.collection('clientes').get()` sem `where`, o único scan do projeto.
//
// Idempotente: recalcula a partir do que já existe no documento e só escreve
// quando o resultado difere. Rodar de novo não faz nada.

require('dotenv').config();

const { db } = require('../config/firebase');
const { camposTelefoneDoDoc } = require('../database/camposTelefone');

const APLICAR = process.argv.includes('--aplicar');
const PAGINA = 300;

const iguais = (a = [], b = []) =>
    a.length === b.length && a.every((v, i) => v === b[i]);

(async () => {
    console.log('='.repeat(64));
    console.log(`📞 MIGRACAO telefones[] + telefones_sufixo[]  ${APLICAR ? '(APLICANDO)' : '(dry-run)'}`);
    console.log('='.repeat(64));

    let ultimo = null;
    let lidos = 0;
    let semTelefone = 0;
    let jaOk = 0;
    const paraGravar = [];

    // Paginado por documentId, que é sempre indexado — não é scan sem controle,
    // e é a única forma de percorrer a coleção inteira numa migração.
    for (;;) {
        let q = db.collection('clientes').orderBy('__name__').limit(PAGINA);
        if (ultimo) q = q.startAfter(ultimo);
        const pagina = await q.get();
        if (pagina.empty) break;

        for (const doc of pagina.docs) {
            lidos++;
            const dados = doc.data();
            const campos = camposTelefoneDoDoc(dados);

            if (!campos.telefones.length) {
                semTelefone++;
                continue;
            }
            if (iguais(dados.telefones, campos.telefones)
                && iguais(dados.telefones_sufixo, campos.telefones_sufixo)) {
                jaOk++;
                continue;
            }
            paraGravar.push({
                ref: doc.ref,
                nome: dados.nome || '(sem nome)',
                dados: {
                    telefones: campos.telefones,
                    telefones_sufixo: campos.telefones_sufixo,
                },
            });
        }

        ultimo = pagina.docs[pagina.docs.length - 1];
        if (pagina.size < PAGINA) break;
    }

    console.log(`\nClientes lidos:            ${lidos}`);
    console.log(`Sem telefone nenhum:       ${semTelefone}  (nao ha o que gravar)`);
    console.log(`Ja corretos:               ${jaOk}`);
    console.log(`A gravar:                  ${paraGravar.length}`);

    if (paraGravar.length) {
        console.log('\nExemplos (ate 5):');
        paraGravar.slice(0, 5).forEach(x => {
            console.log(`   ${x.nome}: telefones=${JSON.stringify(x.dados.telefones)} sufixo=${JSON.stringify(x.dados.telefones_sufixo)}`);
        });
    }

    if (!APLICAR) {
        console.log('\nDry-run. Rode com --aplicar pra gravar.');
        console.log('='.repeat(64));
        process.exit(0);
    }

    let gravados = 0;
    for (let i = 0; i < paraGravar.length; i += 400) {
        const lote = paraGravar.slice(i, i + 400);
        const batch = db.batch();
        lote.forEach(x => batch.update(x.ref, x.dados));
        await batch.commit();
        gravados += lote.length;
        console.log(`   gravados ${gravados}/${paraGravar.length}`);
    }

    console.log(`\n✅ Migracao concluida: ${gravados} cliente(s) atualizado(s).`);
    console.log('='.repeat(64));
    process.exit(0);
})().catch(e => {
    console.error('❌ FALHOU:', e.message);
    process.exit(1);
});
