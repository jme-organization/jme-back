// services/armazenamento.js
// =====================================================
// Arquivos do cadastro (fatia A5: documentos do cliente) no Firebase Storage,
// pelo firebase-admin que ja inicializa o Firestore (config/firebase.js).
//
// Bucket: `FIREBASE_STORAGE_BUCKET` (ex.: 'meu-projeto.appspot.com'). Sem ele o
// armazenamento fica INDISPONIVEL e quem chama responde 503 claro — nada de
// gravar metadado de arquivo que nao existe.
//
// Seguranca: o objeto nunca e servido pelo nosso Express nem fica publico; quem
// le recebe uma URL ASSINADA curta (padrao 5 min) que forca download
// (`Content-Disposition: attachment`), com o content-type que NOS conferimos
// pelos bytes, nunca o que o navegador disse.
//
// Teste: `_definir(falso)` troca o adaptador (o firebase-admin nao e carregado).
// =====================================================
'use strict';

let substituto = null;

function bucketConfigurado() {
    const nome = String(process.env.FIREBASE_STORAGE_BUCKET || '').trim();
    return nome || null;
}

/** Adaptador real (firebase-admin/storage). So carregado quando o bucket existe. */
function adaptadorFirebase(nomeBucket) {
    let bucket = null;
    const obterBucket = () => {
        if (!bucket) {
            require('../config/firebase');   // garante o initializeApp com a credencial
            const { getStorage } = require('firebase-admin/storage');
            bucket = getStorage().bucket(nomeBucket);
        }
        return bucket;
    };
    return {
        disponivel: true,
        async salvar(caminho, buffer, { contentType, nomeDownload }) {
            await obterBucket().file(caminho).save(buffer, {
                resumable: false,
                contentType,
                metadata: {
                    contentType,
                    contentDisposition: `attachment; filename="${nomeDownload}"`,
                    cacheControl: 'private, no-store',
                },
            });
        },
        async urlAssinada(caminho, { segundos = 300, contentType, nomeDownload }) {
            const [url] = await obterBucket().file(caminho).getSignedUrl({
                version: 'v4',
                action: 'read',
                expires: Date.now() + segundos * 1000,
                responseDisposition: `attachment; filename="${nomeDownload}"`,
                responseType: contentType,
            });
            return url;
        },
        async apagar(caminho) {
            await obterBucket().file(caminho).delete({ ignoreNotFound: true });
        },
    };
}

const INDISPONIVEL = Object.freeze({ disponivel: false });

/** Adaptador em uso: { disponivel, salvar?, urlAssinada?, apagar? }. */
function obter() {
    if (substituto) return substituto;
    const nome = bucketConfigurado();
    return nome ? adaptadorFirebase(nome) : INDISPONIVEL;
}

module.exports = { obter, bucketConfigurado, _definir: (x) => { substituto = x || null; } };
