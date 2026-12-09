// test/helpers/ambienteSeguro.js
//
// Prepara o processo de teste para exercitar o app SEM Firestore nem WhatsApp:
//   - env de producao da VPS (NODE_ENV nao definido: a imagem do bot nao define);
//   - config/firebase substituido por um banco falso no require.cache;
//   - captura de console para os testes de log.
// Deve ser o PRIMEIRO require do arquivo de teste (antes de qualquer service).
'use strict';

const path = require('node:path');

delete process.env.NODE_ENV;
delete process.env.PERMITIR_API_ABERTA;
process.env.ADMIN_SENHA = 'senha-do-painel-fake-9f3k';
process.env.JWT_SECRET = 'jwt-secret-fake-com-bem-mais-de-32-caracteres-0123456789';
process.env.ALLOWED_ORIGINS = 'https://painel.jme.test';
delete process.env.TRUST_PROXY;
process.env.SGP_APP = 'app_fake_sgp';
process.env.SGP_TOKEN = 'tok_sgp_FAKE_7c1e9d2b4a';
process.env.SGP_URL = 'https://provedor-teste.sgp.tsmx.com.br';

// Banco falso: guarda o caminho e responde por ele. Query (where/limit/orderBy)
// sempre volta vazia; so o que o teste registrar em `docs` existe.
function criarDbFalso(docs = {}) {
    const adicionados = [];
    const ref = (caminho, consulta = false) => ({
        collection: (n) => ref([...caminho, n]),
        doc: (id) => ref([...caminho, String(id)]),
        where: () => ref(caminho, true),
        limit: () => ref(caminho, true),
        orderBy: () => ref(caminho, true),
        select: () => ref(caminho, true),
        async get() {
            if (consulta) return { empty: true, size: 0, docs: [], forEach() {} };
            const chave = caminho.join('/');
            const alvo = Object.keys(docs).find(k => chave.endsWith(k));
            return alvo
                ? { exists: true, id: caminho.at(-1), data: () => docs[alvo] }
                : { exists: false, id: caminho.at(-1), data: () => undefined };
        },
        async set() {}, async update() {}, async delete() {},
        async add(d) { adicionados.push({ caminho: caminho.join('/'), dados: d }); return { id: 'novo' }; },
    });
    const db = { ...ref([]), batch: () => ({ set() {}, update() {}, delete() {}, async commit() {} }) };
    db.adicionados = adicionados;
    return db;
}

function instalarFirebaseFalso(db) {
    const alvo = require.resolve(path.join(__dirname, '..', '..', 'config', 'firebase.js'));
    require.cache[alvo] = { id: alvo, filename: alvo, loaded: true, exports: { db }, children: [], paths: [] };

    // `firebase-admin/firestore` puxa @google-cloud/firestore, dependencia
    // opcional que exige Node >= 22 e nao e instalada no Node 20 do CI. Os
    // services so usam FieldValue/FieldPath/Timestamp como valores de marcacao.
    const fs = require.resolve('firebase-admin/firestore');
    const marca = (nome) => (...args) => ({ __marca: nome, args });
    const exportsFalsos = {
        getFirestore: () => db,
        FieldPath: { documentId: marca('documentId') },
        FieldValue: { serverTimestamp: marca('serverTimestamp'), increment: marca('increment'), delete: marca('delete'), arrayUnion: marca('arrayUnion'), arrayRemove: marca('arrayRemove') },
        Timestamp: { now: () => new Date(), fromDate: (d) => d, fromMillis: (ms) => new Date(ms) },
    };
    require.cache[fs] = { id: fs, filename: fs, loaded: true, exports: exportsFalsos, children: [], paths: [] };
}

// Captura console.log/info/warn/error; devolve { linhas(), restaurar() }.
function capturarConsole() {
    const originais = {};
    const buffer = [];
    for (const nivel of ['log', 'info', 'warn', 'error']) {
        originais[nivel] = console[nivel];
        console[nivel] = (...args) => {
            buffer.push(args.map(a => (typeof a === 'string' ? a : (a?.stack || JSON.stringify(a)))).join(' '));
        };
    }
    return {
        linhas: () => buffer.join('\n'),
        limpar: () => { buffer.length = 0; },
        restaurar: () => { for (const n of Object.keys(originais)) console[n] = originais[n]; },
    };
}

module.exports = { criarDbFalso, instalarFirebaseFalso, capturarConsole };
