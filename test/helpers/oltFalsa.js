// test/helpers/oltFalsa.js
// OLT de mentira: um "stream" que responde como o CLI da MA5680T (eco do comando,
// paginas com "---- More ----" que so avancam com espaco, prompt no fim).
// Nada de rede: o operador recebe isto no lugar do ssh2.
'use strict';

const { EventEmitter } = require('node:events');
const { ErroOlt } = require('../../services/oltHuawei/allowlist');

const MORE = "---- More ( Press 'Q' to break ) ----\u001b[37D                                     \u001b[37D";
const BANNER = '\r\n  Huawei Integrated Access Software (MA5680T).\r\n\r\nMA5680T>';

// respostas: { 'display version': 'texto' | ['pag1', 'pag2'] | (emit) => ... }
function criarOltFalsa(respostas = {}, opcoes = {}) {
    const enviados = [];           // tudo que o operador escreveu (cru)
    let promptAtual = 'MA5680T>';
    let paginas = null;            // paginas restantes do comando em curso
    let ativo = 0;                 // comandos em andamento (prova de serializacao)
    let maxAtivo = 0;
    const stream = new EventEmitter();

    const emitir = (txt) => setImmediate(() => stream.emit('data', Buffer.from(txt)));
    const atualizarPrompt = (cmd) => {
        if (cmd === 'enable') promptAtual = 'MA5680T#';
        else if (cmd === 'config') promptAtual = 'MA5680T(config)#';
        else if (/^interface gpon/.test(cmd)) promptAtual = `MA5680T(config-if-gpon-${cmd.split(' ')[2].replace('/', '-')})#`;
        else if (cmd === 'quit') promptAtual = promptAtual.includes('config-if') ? 'MA5680T(config)#' : 'MA5680T#';
    };
    const proximaPagina = () => {
        const p = paginas.shift();
        if (paginas.length) emitir(`${p}\r\n${MORE}`);
        else { paginas = null; ativo -= 1; emitir(`${p}\r\n\r\n${promptAtual}`); }
    };

    let esperaParametro = null;
    stream.write = (dado) => {
        enviados.push(dado);
        if (esperaParametro && dado === '\r') {
            const r = esperaParametro; esperaParametro = null; ativo -= 1;
            return emitir(`\r\n${r.depois}\r\n\r\n${promptAtual}`);
        }
        if (paginas && (dado === ' ' || dado === 'q')) {
            if (dado === 'q') { paginas = null; ativo -= 1; return emitir(`\r\n${promptAtual}`); }
            return proximaPagina();
        }
        const cmd = String(dado).replace(/\r$/, '');
        ativo += 1; maxAtivo = Math.max(maxAtivo, ativo);
        atualizarPrompt(cmd);
        const eco = `${cmd}\r\n`;
        const r = respostas[cmd];
        if (opcoes.mudoPara && opcoes.mudoPara.includes(cmd)) return; // nunca responde (timeout)
        if (r && r.pedirParametro) {
            esperaParametro = r; return emitir(`${eco}{ <cr>|backplane<K>|frameid/slotid<S><Length 1-15> }:`);
        }
        if (Array.isArray(r)) { paginas = [...r]; return emitir(eco), proximaPagina(); }
        ativo -= 1;
        emitir(`${eco}${r == null ? '' : `${r}\r\n`}\r\n${promptAtual}`);
    };
    stream.end = () => stream.emit('close');

    return {
        stream,
        enviados,
        fechar: () => stream.emit('close'),
        get maxAtivo() { return maxAtivo; },
        inicio: () => emitir(BANNER),
    };
}

// abrirSessao pronto pro Operador; `contar` = quantas vezes conectou.
function abrirSessaoFalsa(respostas, opcoes = {}) {
    const estado = { conexoes: 0, olts: [] };
    const abrir = async () => {
        estado.conexoes += 1;
        if (opcoes.falharConexao) throw new ErroOlt('conexao', 'recusada');
        const olt = criarOltFalsa(respostas, opcoes);
        estado.olts.push(olt);
        olt.inicio();
        return { stream: olt.stream, fechar: olt.fechar };
    };
    return { abrir, estado };
}

module.exports = { criarOltFalsa, abrirSessaoFalsa, MORE };
