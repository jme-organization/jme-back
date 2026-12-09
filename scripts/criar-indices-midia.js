// scripts/criar-indices-midia.js
//
// Cria (ou confere) os dois indices de COLLECTION GROUP que a retencao das
// conversas exige. Sem eles a limpeza das 3h quebra na primeira query e para em
// silencio — e ninguem olha o que nao avisa.
//
//   mensagens/retencao_em (asc)  → limpeza dos 180 dias
//   mensagens/midia_id    (asc)  → reconciliador semanal de arquivo orfao
//
// O Firestore cria indice de campo unico sozinho SO no escopo `collection`;
// no escopo `collection group` ele nao cria nada, e e esse que usamos.
//
// Idempotente: 409 significa "ja existe". Rodar:
//
//   node scripts/criar-indices-midia.js
//
// Usa a mesma service account do bot (firebasekey.json) e a Firestore Admin
// API — o Admin SDK nao cria indice.

'use strict';

const { GoogleAuth } = require('google-auth-library');
const chave = require('../firebasekey.json');

const BASE = `https://firestore.googleapis.com/v1/projects/${chave.project_id}`
    + '/databases/(default)/collectionGroups/mensagens/indexes';

const INDICES = [
    { queryScope: 'COLLECTION_GROUP', fields: [{ fieldPath: 'retencao_em', order: 'ASCENDING' }] },
    { queryScope: 'COLLECTION_GROUP', fields: [{ fieldPath: 'midia_id', order: 'ASCENDING' }] },
];

(async () => {
    const auth = new GoogleAuth({
        credentials: chave,
        scopes: ['https://www.googleapis.com/auth/datastore'],
    });
    const token = (await (await auth.getClient()).getAccessToken()).token;
    const cabecalho = { Authorization: `Bearer ${token}` };

    const listagem = await fetch(BASE, { headers: cabecalho });
    const atual = await listagem.json();
    if (!listagem.ok) {
        console.error('❌ nao consegui listar os indices:', listagem.status, JSON.stringify(atual).slice(0, 400));
        process.exit(1);
    }
    console.log(`Indices de collection group em 'mensagens' hoje: ${(atual.indexes || []).length}`);
    for (const i of atual.indexes || []) {
        const campos = i.fields.map(f => `${f.fieldPath}:${f.order || f.arrayConfig}`).join(', ');
        console.log(`  · ${i.queryScope} [${campos}] ${i.state}`);
    }

    let falhou = false;
    for (const corpo of INDICES) {
        const campo = corpo.fields[0].fieldPath;
        const r = await fetch(BASE, {
            method: 'POST',
            headers: { ...cabecalho, 'Content-Type': 'application/json' },
            body: JSON.stringify(corpo),
        });
        const texto = await r.text();
        if (r.ok) console.log(`✅ ${campo}: criado (leva alguns minutos pra ficar READY)`);
        else if (r.status === 409) console.log(`✅ ${campo}: ja existia`);
        else { falhou = true; console.error(`❌ ${campo}: ${r.status} ${texto.slice(0, 300)}`); }
    }
    process.exit(falhou ? 1 : 0);
})();
