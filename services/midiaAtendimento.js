// services/midiaAtendimento.js
//
// =====================================================
// ARQUIVO DE MIDIA DO ATENDIMENTO (imagem e audio)
//
// Ate 06/09/2026 a foto do comprovante e o audio do cliente viravam so uma
// etiqueta no painel — o arquivo nunca saia do WhatsApp, e o dono tinha que
// abrir o celular pra ver o que chegou. Aqui o arquivo passa a ser baixado e
// guardado no DISCO DA VPS (volume `jme_data`, montado em /data), nao no
// Firebase Storage: Storage exigiria sair do plano Spark pro Blaze, e a maquina
// tem 104 GB livres parados.
//
// Tres regras deste arquivo, todas com motivo:
//
//   1. NOME SORTEADO, nunca o telefone. Telefone no nome do arquivo vaza em
//      backup e pra quem tiver acesso ao disco.
//   2. DOWNLOAD EM STREAM, abortado ao cruzar 16 MB (teto do proprio WhatsApp).
//      Baixar pra Buffer e so entao conferir o tamanho deixa estourar memoria
//      antes da checagem.
//   3. MIME POR ALLOWLIST. O mime chega numa mensagem controlada pelo
//      remetente; deixa-lo escolher o que o servidor guarda e serve e injecao.
//
// Plano: .specs/planos/midia-atendimento-e-ttl.md
// =====================================================

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

// Raiz configuravel so pra teste — em producao e sempre o volume montado.
const RAIZ = process.env.MIDIA_DIR || '/data/midia';

const LIMITE_BYTES = 16 * 1024 * 1024;   // teto do WhatsApp
const TIMEOUT_DOWNLOAD_MS = 60 * 1000;   // teto do download inteiro
const MANIFESTO = 'manifesto.jsonl';

// Allowlist unica: vale pra decidir se baixa, pra decidir se serve, e pra
// escolher a extensao. Duplicar essa lista em outro arquivo foi exatamente o
// que causou o bug do tipo 'limite' faltando num dos tres lugares.
const MIMES = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
};

/** O mime do WhatsApp costuma vir com parametro (`audio/ogg; codecs=opus`). */
function normalizarMime(mime) {
    return String(mime || '').split(';')[0].trim().toLowerCase();
}

function mimePermitido(mime) {
    return Object.prototype.hasOwnProperty.call(MIMES, normalizarMime(mime));
}

/** Particao do mes em BRT — a mesma conta de data do resto do projeto. */
function particaoAtual(agora = Date.now()) {
    return new Date(agora - 3 * 60 * 60 * 1000).toISOString().slice(0, 7); // aaaa-mm
}

/**
 * Caminho absoluto de um caminho relativo canonico (`aaaa-mm/<id><ext>`).
 * Devolve null pra qualquer coisa fora do formato: e este null que impede
 * `..%2f`, encoding duplo e caminho absoluto de virarem leitura de disco.
 */
function caminhoAbsoluto(relativo) {
    const rel = String(relativo || '');
    if (!/^\d{4}-\d{2}\/[a-f0-9]{32}\.[a-z0-9]{2,4}$/.test(rel)) return null;
    const raiz = path.resolve(RAIZ);
    const alvo = path.resolve(raiz, rel);
    // Cinto e suspensorio: mesmo com a regex acima, so serve o que esta DENTRO
    // da raiz. Um dia a regex afrouxa e esta linha continua valendo.
    if (!alvo.startsWith(raiz + path.sep)) return null;
    return alvo;
}

/**
 * Baixa um stream pro disco e devolve o registro da midia.
 *
 * `abrirStream` e uma funcao que devolve o stream do Baileys — vem do motor,
 * pra este arquivo nao precisar conhecer a API do WhatsApp.
 *
 * Erros sao lancados com motivo legivel; quem chama grava a mensagem sem midia
 * e segue. Anexo nunca pode custar a mensagem.
 */
async function baixarParaDisco(abrirStream, mimeBruto) {
    const mime = normalizarMime(mimeBruto);
    if (!mimePermitido(mime)) throw new Error(`mime fora da allowlist: ${mime || 'vazio'}`);

    const particao = particaoAtual();
    const id = crypto.randomBytes(16).toString('hex');
    const relativo = `${particao}/${id}${MIMES[mime]}`;
    const destino = path.resolve(RAIZ, relativo);

    await fsp.mkdir(path.dirname(destino), { recursive: true });

    const stream = await abrirStream();
    let bytes = 0;
    let abortado = false;

    // O timeout DESTROI o stream. Promise abandonada (o que o comTimeout faz
    // sozinho) deixa o socket vivo consumindo banda ate o fim dos tempos.
    const relogio = setTimeout(() => {
        abortado = true;
        stream.destroy(new Error(`Timeout (${TIMEOUT_DOWNLOAD_MS / 1000}s): download de midia`));
    }, TIMEOUT_DOWNLOAD_MS);

    stream.on('data', (pedaco) => {
        bytes += pedaco.length;
        if (bytes > LIMITE_BYTES && !abortado) {
            abortado = true;
            stream.destroy(new Error(`midia maior que ${LIMITE_BYTES} bytes`));
        }
    });

    try {
        await pipeline(stream, fs.createWriteStream(destino));
    } catch (e) {
        clearTimeout(relogio);
        // Arquivo parcial nao pode ficar: seria orfao com menos de 24 h, que e
        // justamente a faixa que o reconciliador nao toca.
        await fsp.unlink(destino).catch(() => {});
        throw e;
    }
    clearTimeout(relogio);

    if (!bytes) {
        await fsp.unlink(destino).catch(() => {});
        throw new Error('midia vazia');
    }

    return { midia_id: id, midia_caminho: relativo, midia_mime: mime, midia_bytes: bytes };
}

/**
 * Registra no manifesto do mes. E o que permite o reconciliador comparar
 * diretorio contra manifesto sem varrer o Firestore inteiro (proibido pela
 * regra do projeto).
 *
 * Falha aqui nao derruba a ingestao: sem a linha, o arquivo vira candidato a
 * orfao e o reconciliador confirma no Firestore por `midia_id` indexado antes
 * de apagar. Perder o manifesto custa uma leitura, nao um arquivo.
 */
async function registrarNoManifesto(registro, { numero, wa_id } = {}) {
    const particao = String(registro.midia_caminho).split('/')[0];
    const linha = JSON.stringify({
        midia_id: registro.midia_id,
        caminho: registro.midia_caminho,
        numero: numero || null,
        wa_id: wa_id || null,
        em: new Date().toISOString(),
    }) + '\n';
    try {
        await fsp.appendFile(path.resolve(RAIZ, particao, MANIFESTO), linha, 'utf8');
    } catch (e) {
        console.error(`⚠️ midia: manifesto de ${particao} nao escrito — ${e.message}`);
    }
}

/** Le o manifesto de uma particao. Linha corrompida e ignorada, nao derruba. */
async function lerManifesto(particao) {
    try {
        const bruto = await fsp.readFile(path.resolve(RAIZ, particao, MANIFESTO), 'utf8');
        const itens = [];
        for (const linha of bruto.split('\n')) {
            if (!linha.trim()) continue;
            try { itens.push(JSON.parse(linha)); } catch (_) { /* linha torta: pula */ }
        }
        return itens;
    } catch (_) {
        return [];
    }
}

/** Apaga o arquivo. `true` quando sumiu (inclusive se ja nao existia). */
async function apagarArquivo(relativo) {
    const alvo = caminhoAbsoluto(relativo);
    if (!alvo) return false;
    try {
        await fsp.unlink(alvo);
        return true;
    } catch (e) {
        if (e.code === 'ENOENT') return true;
        console.error(`⚠️ midia: nao apagou ${relativo} — ${e.message}`);
        return false;
    }
}

/** Lista os arquivos de midia de uma particao (sem o manifesto). */
async function listarParticao(particao) {
    try {
        const nomes = await fsp.readdir(path.resolve(RAIZ, particao));
        return nomes.filter(n => /^[a-f0-9]{32}\.[a-z0-9]{2,4}$/.test(n));
    } catch (_) {
        return [];
    }
}

/** As particoes existentes, mais nova primeiro. */
async function listarParticoes() {
    try {
        const nomes = await fsp.readdir(RAIZ);
        return nomes.filter(n => /^\d{4}-\d{2}$/.test(n)).sort().reverse();
    } catch (_) {
        return [];
    }
}

/** Idade do arquivo em ms — o reconciliador nunca toca em nada com < 24 h. */
async function idadeArquivo(relativo) {
    const alvo = caminhoAbsoluto(relativo);
    if (!alvo) return null;
    try {
        const st = await fsp.stat(alvo);
        return Date.now() - st.mtimeMs;
    } catch (_) {
        return null;
    }
}

/**
 * Uso do volume, em percentual. Disco cheio transforma TODA midia recebida em
 * falha silenciosa, e o dono so descobre quando alguem reclama que a foto nao
 * aparece — por isso isto vira alerta, nao so log.
 */
async function usoDoVolume() {
    try {
        // statfs entrou no Node 18; sem ele o aviso simplesmente nao sai.
        if (typeof fsp.statfs !== 'function') return null;
        const s = await fsp.statfs(RAIZ);
        const total = s.blocks * s.bsize;
        const livre = s.bavail * s.bsize;
        if (!total) return null;
        return { total, livre, usadoPct: Math.round(((total - livre) / total) * 100) };
    } catch (_) {
        return null;
    }
}

module.exports = {
    RAIZ,
    MIMES,
    LIMITE_BYTES,
    MANIFESTO,
    normalizarMime,
    mimePermitido,
    particaoAtual,
    caminhoAbsoluto,
    baixarParaDisco,
    registrarNoManifesto,
    lerManifesto,
    apagarArquivo,
    listarParticao,
    listarParticoes,
    idadeArquivo,
    usoDoVolume,
};
