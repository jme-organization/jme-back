// Equivalente ao useMultiFileAuthState do Baileys, mas persistindo no Firestore
// em vez de arquivo local — o container é recriado a cada deploy (/opt/jme-back
// não é repo git, o deploy é scp + docker build), então authState em disco se
// perderia a cada atualização de código.
const { initAuthCreds, proto, BufferJSON } = require('@whiskeysockets/baileys');

const writeData = (data) => JSON.parse(JSON.stringify(data, BufferJSON.replacer));
const readData = (data) => JSON.parse(JSON.stringify(data), BufferJSON.reviver);

// Firestore só aceita até 500 escritas por batch — 450 dá folga.
const TAMANHO_BATCH = 450;

async function useFirestoreAuthState(db, sessionId) {
    const docRef = db.collection('whatsapp_baileys_auth').doc(sessionId);
    const keysCol = docRef.collection('keys');

    const snap = await docRef.get();
    const creds = snap.exists && snap.data().creds ? readData(snap.data().creds) : initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(ids.map(async (id) => {
                        const doc = await keysCol.doc(`${type}-${id}`).get();
                        if (!doc.exists) return;
                        let value = readData(doc.data().value);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }));
                    return data;
                },
                // keys.set() dispara em rajada durante o pareamento/histórico inicial —
                // por isso escreve em lote (db.batch()) em vez de 1 write por chamada.
                set: async (data) => {
                    const ops = [];
                    for (const type of Object.keys(data)) {
                        for (const id of Object.keys(data[type])) {
                            const value = data[type][id];
                            const ref = keysCol.doc(`${type}-${id}`);
                            ops.push(value ? { ref, data: { value: writeData(value) } } : { ref, delete: true });
                        }
                    }
                    for (let i = 0; i < ops.length; i += TAMANHO_BATCH) {
                        const batch = db.batch();
                        for (const op of ops.slice(i, i + TAMANHO_BATCH)) {
                            if (op.delete) batch.delete(op.ref);
                            else batch.set(op.ref, op.data);
                        }
                        await batch.commit();
                    }
                },
            },
        },
        saveCreds: () => docRef.set({ creds: writeData(creds) }, { merge: true }),
    };
}

// Usado pelo reset de sessão (/api/whatsapp/resetar-sessao, ramo baileys) —
// apaga doc + subcoleção `keys` paginado, nunca um scan sem limite.
async function apagarAuthState(db, sessionId) {
    const docRef = db.collection('whatsapp_baileys_auth').doc(sessionId);
    const keysCol = docRef.collection('keys');

    let apagou = true;
    while (apagou) {
        const pagina = await keysCol.limit(TAMANHO_BATCH).get();
        if (pagina.empty) { apagou = false; break; }
        const batch = db.batch();
        pagina.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
    }

    await docRef.delete().catch(() => {});
}

module.exports = { useFirestoreAuthState, apagarAuthState };
