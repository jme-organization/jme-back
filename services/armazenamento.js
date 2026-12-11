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

// Regras do ARQUIVO (fatia A5; reusadas pelas fotos da OS na E3): ate 5 MB e o
// tipo sai dos BYTES (assinatura), nunca da extensao nem do mime do navegador.
const MAX_BYTES = 5 * 1024 * 1024;
// Assinatura (bytes magicos) -> tipo aceito. Qualquer outra coisa = recusado.
const FORMATOS = [
    { ext: 'pdf', mime: 'application/pdf', bate: (b) => b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-' },
    { ext: 'png', mime: 'image/png', bate: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    { ext: 'jpg', mime: 'image/jpeg', bate: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];
const formatoDe = (buf) => FORMATOS.find((f) => f.bate(buf)) || null;

/**
 * Imagem inteira? JPG termina em FFD9 (EOI) e PNG no chunk IEND — tolera ate 64
 * bytes de lixo depois (alguns aparelhos completam). Pega upload cortado no
 * meio, que os bytes magicos do comeco nao pegam. So para JPG/PNG.
 */
function imagemCompleta(buf, ext) {
    if (!Buffer.isBuffer(buf) || !buf.length) return false;
    const fim = buf.subarray(Math.max(0, buf.length - 64));
    if (ext === 'jpg') { for (let i = fim.length - 2; i >= 0; i--) if (fim[i] === 0xff && fim[i + 1] === 0xd9) return true; return false; }
    if (ext === 'png') return fim.includes(Buffer.from('IEND', 'latin1'));
    return true;
}

/**
 * O arquivo em base64 (com ou sem prefixo `data:...;base64,`), com as regras da
 * A5: tamanho conferido ANTES de decodificar (5 MB), tipo pelos BYTES (PDF, JPG,
 * PNG). Devolve { erro: { mensagem, codigo? } | null, buffer, formato }.
 * Codigos: `arquivo_grande`, `tipo_arquivo` (sem codigo = vazio/base64 ruim).
 * Usado pelos documentos (A5) e pelas fotos da OS (E3).
 */
function lerArquivoBase64(valor, { decodificar = true, maxBytes = MAX_BYTES } = {}) {
    let bruto = typeof valor === 'string' ? valor : '';
    const prefixo = bruto.match(/^data:[^;,]{0,100};base64,/);
    if (prefixo) bruto = bruto.slice(prefixo[0].length);
    bruto = bruto.replace(/\s+/g, '');
    const nada = { buffer: null, formato: null };
    if (!bruto) return { erro: { mensagem: 'arquivo obrigatorio (base64)' }, ...nada };
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(bruto)) return { erro: { mensagem: 'base64 invalido' }, ...nada };
    if (Math.floor((bruto.length * 3) / 4) - (bruto.endsWith('==') ? 2 : bruto.endsWith('=') ? 1 : 0) > maxBytes) {
        return { erro: { mensagem: `arquivo maior que ${Math.round(maxBytes / (1024 * 1024))} MB`, codigo: 'arquivo_grande' }, ...nada };
    }
    if (!decodificar) return { erro: null, ...nada };
    const buffer = Buffer.from(bruto, 'base64');
    const formato = formatoDe(buffer);
    if (!buffer.length) return { erro: { mensagem: 'arquivo vazio' }, buffer, formato: null };
    if (!formato) return { erro: { mensagem: 'so PDF, JPG ou PNG (conferido pelo conteudo do arquivo)', codigo: 'tipo_arquivo' }, buffer, formato: null };
    return { erro: null, buffer, formato };
}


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

module.exports = {
    obter, bucketConfigurado, lerArquivoBase64, imagemCompleta, formatoDe, FORMATOS, MAX_BYTES,
    _definir: (x) => { substituto = x || null; },
};
