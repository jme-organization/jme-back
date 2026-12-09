// services/oltHuawei/operador.js
// =====================================================
// Operador serial da OLT Huawei MA5680T — SOMENTE LEITURA.
//
// - Uma sessao SSH (lib ssh2, algoritmos legados) reaproveitada entre comandos.
// - UM comando por vez (fila/mutex): a OLT trava com acesso concorrente e
//   fecha a sessao se receber comandos colados — manda um, espera o prompt.
// - Trata a paginacao "---- More ( Press 'Q' to break ) ----" respondendo espaco
//   (ou `q`, se o chamador limitou as paginas).
// - Allowlist rigida (./allowlist.js): comando fora dela e recusado ANTES de
//   entrar na fila, nunca chega na OLT.
// - Circuit breaker: apos N falhas seguidas de conexao/timeout, para de tentar
//   por um tempo (nao martelar uma OLT que ja esta ruim).
//
// Este modulo nunca le o .env: quem cria o operador passa a config.
// =====================================================
'use strict';

const { exigirPermitido, exigirPermitidoNaInterface, ErroOlt } = require('./allowlist');

// Prompt no fim do buffer: "MA5680T>" (usuario) ou "MA5680T#" (privilegiado),
// opcionalmente com modo entre parenteses. Exigido no FIM da ultima linha.
const RE_PROMPT = /MA5680T(?:\([^)\r\n]*\))?[>#]\s*$/;
const RE_MORE = /-{2,}\s*More\s*\(\s*Press\s*'?Q'?\s*to\s*break\s*\)\s*-{2,}\s*$/i;
const RE_MORE_EM_LINHA = /-{2,}\s*More\s*\(/i;
// "{ <cr>|...}:" — a OLT pede parametro opcional; Enter executa como esta.
const RE_PARAM = /\{\s*<cr>[^}]*\}:\s*$/;
// Sequencias de escape ANSI/VT100 e backspaces com que a OLT apaga a linha de More.
const RE_ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>]|[\x00\x07\x08]/g;

const PADROES = {
    timeoutConexaoMs: 10000,
    timeoutComandoMs: 20000,   // sem NENHUM dado novo por este tempo
    timeoutTotalMs: 90000,     // teto absoluto de um comando paginado
    maxBytes: 2 * 1024 * 1024,
    maxPaginas: 400,
    falhasParaAbrir: 3,
    circuitoMs: 5 * 60 * 1000,
    ociosoMs: 60 * 1000,
};

const ALGORITMOS_LEGADOS = {
    kex: ['diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1',
        'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group14-sha256',
        'ecdh-sha2-nistp256', 'diffie-hellman-group-exchange-sha256'],
    serverHostKey: ['ssh-rsa', 'ssh-dss', 'rsa-sha2-256', 'rsa-sha2-512'],
    cipher: ['aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'aes128-cbc', '3des-cbc', 'aes256-cbc'],
};

// Sessao real: abre ssh2 + shell com pty. Devolve { stream, fechar }.
// `stream` emite 'data' (Buffer/string), 'close', 'error' e aceita write().
function sessaoSsh2(cfg, timeoutMs) {
    const { Client } = require('ssh2');
    return new Promise((resolve, reject) => {
        const cliente = new Client();
        let pronto = false;
        const falhar = (err) => {
            if (pronto) return;
            try { cliente.end(); } catch (_) {}
            reject(new ErroOlt('conexao', `Falha ao conectar na OLT: ${err && err.message ? err.message : err}`));
        };
        cliente.on('ready', () => {
            cliente.shell({ term: 'vt100', cols: 200, rows: 50 }, (err, stream) => {
                if (err) return falhar(err);
                pronto = true;
                resolve({ stream, fechar: () => { try { stream.end(); } catch (_) {} try { cliente.end(); } catch (_) {} } });
            });
        });
        cliente.on('error', falhar);
        cliente.on('keyboard-interactive', (_n, _i, _l, _p, finish) => finish([cfg.pass]));
        cliente.connect({
            host: cfg.host,
            port: cfg.port,
            username: cfg.user,
            password: cfg.pass,
            readyTimeout: timeoutMs,
            keepaliveInterval: 15000,
            algorithms: ALGORITMOS_LEGADOS,
            tryKeyboard: true,
        });
    });
}

function limpar(texto) {
    return texto.replace(RE_ANSI, '').replace(/\r\n?/g, '\n');
}

class Operador {
    constructor(cfg, opcoes = {}) {
        this.cfg = cfg;
        this.op = { ...PADROES, ...opcoes };
        this.abrirSessao = opcoes.abrirSessao || sessaoSsh2;
        this.agora = opcoes.agora || (() => Date.now());
        this.sessao = null;
        this.fila = Promise.resolve();
        this.falhas = 0;
        this.abertoAte = 0;
        this.timerOcioso = null;
        this.leitor = null; // consumidor corrente dos dados do stream
    }

    // ---- API publica ------------------------------------------------------

    // Comando `display` do modo privilegiado. Recusa fora da allowlist ja na
    // chamada (rejeita sem entrar na fila).
    executar(comando, opcoes) {
        return this.executarDetalhado(comando, opcoes).then((r) => r.texto);
    }

    // Igual a executar, mas devolve { texto, truncado }. `opcoes.maxPaginas`
    // limita quantas paginas "More" ler: passou disso, manda `q` (a propria OLT
    // oferece "Press 'Q' to break"), devolve o que juntou e marca truncado:true.
    // Serve pra listas que podem ter milhares de linhas (alarmes).
    executarDetalhado(comando, opcoes = {}) {
        let cmd;
        try { cmd = exigirPermitido(comando); } catch (e) { return Promise.reject(e); }
        return this._enfileirar(async () => {
            await this._garantirSessao();
            return this._enviar(cmd, opcoes.maxPaginas);
        });
    }

    // Alguns `display ont ...` (optical-info, register-info) so existem dentro de
    // `interface gpon F/S`. Entrar e sair da interface NAO altera configuracao
    // nenhuma: a sequencia e fixa (config -> interface gpon F/S -> <display> ->
    // quit -> quit), montada aqui a partir de dois inteiros validados, e o unico
    // comando livre e o `display` que passa pela allowlist de interface.
    executarNaInterface(frame, slot, comando, opcoes = {}) {
        let cmd;
        const inteiroSeguro = (v) => ((typeof v === 'number' || /^[0-9]{1,3}$/.test(String(v))) && String(v).trim() !== '' ? Number(v) : NaN);
        const f = inteiroSeguro(frame);
        const s = inteiroSeguro(slot);
        try {
            if (!Number.isInteger(f) || !Number.isInteger(s) || f < 0 || s < 0 || f > 9 || s > 30) {
                throw new ErroOlt('comando_recusado', 'Frame/slot invalido');
            }
            cmd = exigirPermitidoNaInterface(comando);
        } catch (e) { return Promise.reject(e); }
        return this._enfileirar(async () => {
            await this._garantirSessao();
            let resultado;
            try {
                await this._enviar('config', undefined, true);
                await this._enviar(`interface gpon ${f}/${s}`, undefined, true);
                resultado = await this._enviar(cmd, opcoes.maxPaginas);
            } finally {
                // Volta ao modo privilegiado mesmo se o display falhou. Se nem isso der,
                // a sessao inteira e descartada (em _enfileirar) e a proxima nasce limpa.
                await this._enviar('quit', undefined, true).then(() => this._enviar('quit', undefined, true))
                    .catch(() => this._derrubar());
            }
            return resultado.texto;
        });
    }

    estadoCircuito() {
        return { falhas: this.falhas, aberto: this.agora() < this.abertoAte, abertoAte: this.abertoAte };
    }

    fechar() {
        clearTimeout(this.timerOcioso);
        this._derrubar();
    }

    // ---- internos ---------------------------------------------------------

    _enfileirar(tarefa) {
        const rodar = () => this._serial(tarefa);
        const p = this.fila.then(rodar, rodar);
        this.fila = p.catch(() => {});
        return p;
    }

    async _serial(tarefa) {
        if (this.agora() < this.abertoAte) {
            throw new ErroOlt('circuito_aberto', 'OLT indisponivel: muitas falhas seguidas, aguardando para tentar de novo');
        }
        clearTimeout(this.timerOcioso);
        try {
            const r = await tarefa();
            this.falhas = 0;
            this._agendarOcioso();
            return r;
        } catch (e) {
            // Estado da sessao desconhecido (timeout no meio de um More, queda...):
            // joga fora e reconecta no proximo comando.
            this._derrubar();
            if (e.codigo !== 'saida_grande' && e.codigo !== 'comando_recusado') this._registrarFalha();
            throw e instanceof ErroOlt ? e : new ErroOlt('erro', e && e.message);
        }
    }

    _registrarFalha() {
        this.falhas += 1;
        if (this.falhas >= this.op.falhasParaAbrir) {
            this.abertoAte = this.agora() + this.op.circuitoMs;
            this.falhas = 0;
        }
    }

    async _garantirSessao() {
        if (this.sessao) return;
        const sessao = await this.abrirSessao(this.cfg, this.op.timeoutConexaoMs);
        this.sessao = sessao;
        sessao.stream.on('data', (d) => { if (this.leitor) this.leitor(String(d)); });
        const cair = () => { if (this.sessao === sessao) { this.sessao = null; if (this.leitor) this.leitor(null); } };
        sessao.stream.on('close', cair);
        sessao.stream.on('error', cair);
        // banner + prompt de usuario; depois sobe pra modo privilegiado.
        await this._esperarPrompt(this.op.timeoutConexaoMs, undefined, undefined, this.op.timeoutConexaoMs);
        await this._enviar('enable', undefined, true);
    }

    // `interno` = comando fixo do proprio operador (enable/config/interface/quit);
    // o caminho publico (`executar*`) sempre valida na allowlist antes de chegar aqui.
    async _enviar(cmd, maxPaginas, interno = false) {
        if (!this.sessao) throw new ErroOlt('sessao_caiu', 'A OLT fechou a sessao');
        const espera = this._esperarPrompt(this.op.timeoutComandoMs, cmd, maxPaginas, this.op.timeoutTotalMs);
        this.sessao.stream.write(`${cmd}\r`);
        const r = await espera;
        return interno ? r.texto : r;
    }

    // Le ate o prompt, respondendo espaco a cada "More". Resolve { texto, truncado }
    // (texto sem eco do comando nem prompt final). `timeoutMs` conta desde o ULTIMO
    // dado recebido; `totalMs` e o teto absoluto.
    _esperarPrompt(timeoutMs, cmd, maxPaginas, totalMs) {
        return new Promise((resolve, reject) => {
            let bruto = '';
            let paginas = 0;
            let truncado = false;
            const stream = this.sessao.stream;
            let timer;
            const limiteTotal = setTimeout(() => fim(reject, new ErroOlt('timeout', `Timeout total aguardando a OLT${cmd ? ` (${cmd})` : ''}`)), totalMs || timeoutMs);
            const armar = () => {
                clearTimeout(timer);
                timer = setTimeout(() => fim(reject, new ErroOlt('timeout', `Timeout aguardando a OLT${cmd ? ` (${cmd})` : ''}`)), timeoutMs);
            };
            const fim = (fn, valor) => {
                clearTimeout(timer);
                clearTimeout(limiteTotal);
                this.leitor = null;
                fn(valor);
            };
            armar();
            this.leitor = (dado) => {
                if (dado === null) return fim(reject, new ErroOlt('sessao_caiu', 'A OLT fechou a sessao'));
                armar();
                bruto += dado;
                if (bruto.length > this.op.maxBytes) return fim(reject, new ErroOlt('saida_grande', 'Saida da OLT maior que o limite'));
                const limpo = limpar(bruto);
                const ultima = limpo.slice(limpo.lastIndexOf('\n') + 1);
                if (RE_MORE.test(ultima)) {
                    paginas += 1;
                    const teto = maxPaginas || this.op.maxPaginas;
                    if (paginas >= teto) {
                        if (maxPaginas) { truncado = true; stream.write('q'); bruto += '\n'; }
                        else return fim(reject, new ErroOlt('saida_grande', 'Paginas demais na saida da OLT'));
                    } else {
                        stream.write(' ');
                    }
                    // O marcador fica no buffer; _extrair o tira. Marca com \n pra a
                    // proxima verificacao nao reler o mesmo marcador como "ultima linha".
                    bruto += '\n';
                    return;
                }
                if (RE_PARAM.test(ultima)) { stream.write('\r'); bruto += '\n'; return; }
                if (RE_PROMPT.test(ultima)) return fim(resolve, { texto: this._extrair(limpo, cmd), truncado });
            };
        });
    }

    _extrair(limpo, cmd) {
        let linhas = limpo.split('\n');
        linhas.pop(); // linha do prompt final
        // Marcador de More (e a linha de apagar) e o pedido de parametro "{ <cr>|...}:".
        linhas = linhas
            .map((l) => l.replace(/-{2,}\s*More\s*\([^)]*\)\s*-{2,}/gi, ''))
            .filter((l) => !RE_PARAM.test(l));
        // Eco do comando (primeira linha nao vazia que o contem).
        const i = cmd ? linhas.findIndex((l) => l.trim() !== '') : -1;
        if (i >= 0 && linhas[i].replace(/\s+/g, '').includes(cmd.replace(/\s+/g, ''))) linhas.splice(i, 1);
        return linhas.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
    }

    _agendarOcioso() {
        clearTimeout(this.timerOcioso);
        this.timerOcioso = setTimeout(() => this._derrubar(), this.op.ociosoMs);
        if (this.timerOcioso.unref) this.timerOcioso.unref();
    }

    _derrubar() {
        const s = this.sessao;
        this.sessao = null;
        this.leitor = null;
        if (s) { try { s.fechar(); } catch (_) {} }
    }
}

module.exports = { Operador, ErroOlt, RE_PROMPT, RE_MORE, limpar, PADROES, sessaoSsh2 };
