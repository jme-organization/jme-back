// services/senha.js
// Hash de senha com crypto.scrypt do proprio Node (plano acesso-e-auditoria,
// decisao 1): sem bcrypt/argon2 no package.json e sem binario nativo no build.
// Formato gravado: scrypt$N$r$p$<sal base64>$<hash base64>.
'use strict';

const crypto = require('node:crypto');

const N = 2 ** 15;
const R = 8;
const P = 1;
const TAMANHO = 64;
const SAL = 16;
// N=2^15, r=8 usa 32 MiB; o padrao do Node (32 MiB) estoura no limite exato.
const MAXMEM = 64 * 1024 * 1024;

const SENHA_MIN = 6; // decisao do dono (06/12): 6; tentativa repetida ja e travada por login+IP
const SENHA_MAX = 200;

function scrypt(senha, sal, n, r, p, tamanho) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(senha, sal, tamanho, { N: n, r, p, maxmem: MAXMEM }, (e, chave) => (e ? reject(e) : resolve(chave)));
    });
}

async function gerarHash(senha) {
    if (typeof senha !== 'string' || !senha) throw new Error('senha vazia');
    const sal = crypto.randomBytes(SAL);
    const hash = await scrypt(senha.normalize('NFKC'), sal, N, R, P, TAMANHO);
    return `scrypt$${N}$${R}$${P}$${sal.toString('base64')}$${hash.toString('base64')}`;
}

// Hash de mentira, gerado uma vez: login inexistente tambem paga o custo do
// scrypt, entao o tempo de resposta nao conta quais logins existem.
let hashFalso = null;
async function hashDeMentira() {
    if (!hashFalso) hashFalso = await gerarHash(crypto.randomBytes(16).toString('hex'));
    return hashFalso;
}

/** Confere a senha em tempo constante. Hash ausente ou malformado = false. */
async function conferir(senha, gravado) {
    const alvo = typeof gravado === 'string' && gravado.startsWith('scrypt$') ? gravado : await hashDeMentira();
    const partes = alvo.split('$');
    if (partes.length !== 6) return false;
    const [, n, r, p, salB64, hashB64] = partes;
    const esperado = Buffer.from(hashB64, 'base64');
    let obtido;
    try {
        obtido = await scrypt(String(senha ?? '').normalize('NFKC'), Buffer.from(salB64, 'base64'),
            Number(n), Number(r), Number(p), esperado.length);
    } catch (_) { return false; }
    const ok = obtido.length === esperado.length && crypto.timingSafeEqual(obtido, esperado);
    return ok && alvo === gravado;
}

/** null se a senha serve; senao o motivo em portugues. */
function problemaNaSenha(senha) {
    if (typeof senha !== 'string') return 'Senha obrigatoria';
    if (senha.length < SENHA_MIN) return `Senha precisa de pelo menos ${SENHA_MIN} caracteres`;
    if (senha.length > SENHA_MAX) return `Senha com mais de ${SENHA_MAX} caracteres`;
    return null;
}

/** Senha temporaria legivel (mostrada uma vez ao dono). */
function senhaTemporaria() {
    const alfabeto = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(14);
    let s = '';
    for (const b of bytes) s += alfabeto[b % alfabeto.length];
    return `${s.slice(0, 7)}-${s.slice(7)}`;
}

module.exports = { gerarHash, conferir, problemaNaSenha, senhaTemporaria, SENHA_MIN };
