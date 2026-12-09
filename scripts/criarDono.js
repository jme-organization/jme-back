// scripts/criarDono.js
// Cria o 1o usuario DONO (bootstrap). A API nao cria dono de proposito: ele so
// nasce por aqui, de dentro do container.
//
//   docker exec -it <container> node scripts/criarDono.js --login dono --nome "Fulano de Tal"
//   (pede a senha sem mostrar na tela)
//
// A SENHA NUNCA VAI EM ARGUMENTO: argumento aparece no `ps`, no historico do
// shell e no log do docker. Vem da variavel DONO_SENHA ou do stdin
// (terminal: digitada sem eco; pipe: primeira linha).
'use strict';

function argumento(argv, nome) {
    const i = argv.indexOf(`--${nome}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
}

function lerSenhaDoTerminal(pergunta) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        if (!stdin.isTTY) {
            let dados = '';
            stdin.setEncoding('utf8');
            stdin.on('data', (c) => { dados += c; });
            stdin.on('end', () => resolve(dados.split(/\r?\n/)[0] || ''));
            stdin.on('error', reject);
            return;
        }
        process.stdout.write(pergunta);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        let senha = '';
        const aoDigitar = (ch) => {
            if (ch === '\r' || ch === '\n' || ch === '\u0004') {
                stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', aoDigitar);
                process.stdout.write('\n');
                resolve(senha);
            } else if (ch === '\u0003') {
                stdin.setRawMode(false);
                reject(new Error('cancelado'));
            } else if (ch === '\u007f' || ch === '\b') {
                senha = senha.slice(0, -1);
            } else {
                senha += ch;
            }
        };
        stdin.on('data', aoDigitar);
    });
}

async function main(argv = process.argv.slice(2), { db = null, senha = null } = {}) {
    if (argv.some((a) => /^--senha/.test(a))) {
        console.error('❌ Senha nao vai em argumento. Use DONO_SENHA=... ou digite quando pedir.');
        return 1;
    }
    const login = argumento(argv, 'login');
    const nome = argumento(argv, 'nome') || login;
    if (!login) {
        console.error('Uso: node scripts/criarDono.js --login <login> [--nome "Nome"]  (senha por DONO_SENHA ou stdin)');
        return 1;
    }
    let s = senha ?? process.env.DONO_SENHA ?? null;
    if (!s) {
        s = await lerSenhaDoTerminal('Senha do dono (min. 6 caracteres): ');
        if (process.stdin.isTTY) {
            const conf = await lerSenhaDoTerminal('Repita a senha: ');
            if (conf !== s) { console.error('❌ As senhas nao conferem.'); return 1; }
        }
    }
    if (!db) {
        if (process.env.NODE_ENV !== 'production') { try { require('dotenv').config(); } catch (_) {} }
        db = require('../config/firebase').db;
    }
    const usuarios = require('../services/usuarios');
    try {
        const u = await usuarios.criarDono(db, { login, nome, senha: s });
        console.log(`✅ Dono criado: ${u.login} (${u.nome}). Entre no painel com este usuario.`);
        return 0;
    } catch (e) {
        console.error(`❌ ${e.message}`);
        return 1;
    }
}

if (require.main === module) {
    main().then((codigo) => process.exit(codigo)).catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { main };
