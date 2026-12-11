// config/firebase.js
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

let serviceAccount;
let db;

// Verifica se está em produção (VPS InterServer, Docker)
if (process.env.NODE_ENV === 'production') {
    // Em produção a credencial vem do .env injetado no container, nunca de arquivo.
    console.log('🔥 Firebase: Modo produção (VPS)');
    
    const credsJson = process.env.FIREBASE_CREDENTIALS_JSON;
    if (!credsJson) {
        throw new Error('❌ FIREBASE_CREDENTIALS_JSON não configurado no /opt/jme-back/.env');
    }
    
    try {
        serviceAccount = JSON.parse(credsJson);
    } catch (e) {
        throw new Error('❌ Erro ao parsear FIREBASE_CREDENTIALS_JSON: ' + e.message, { cause: e });
    }
    
} else {
    // Em desenvolvimento: usa o arquivo local
    console.log('🔥 Firebase: Modo desenvolvimento (local)');
    serviceAccount = require('../firebasekey.json');
}

// Inicializa o Firebase Admin
if (!getApps().length) {
    initializeApp({
        credential: cert(serviceAccount)
    });
}

// Cria a instância do Firestore
db = getFirestore();

// Exporta APENAS o db
module.exports = { db };