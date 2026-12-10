// services/sseService.js
const cacheLeituras = require('./cacheLeituras');

// Recursos cujo evento significa "dado lido pelas rotas cacheadas mudou"
// (clientes, promessas, chamados, cancelamentos: ver routes/dashboard.js,
// clientes.js, relatorios.js). Qualquer outro ('conversas', 'fttx', 'carne'...)
// avisa o painel mas deixa o cache em paz.
// 'ocorrencias' (fatia E1) tambem fica de fora de proposito: nenhuma rota
// cacheada le `atd_ocorrencias` (a fila e lida direto, com limite e cursor), e a
// escrita pela API ja invalida o cache no routes/index.js. O mesmo vale para
// 'os' (fatia E2): a lista e a "Minhas OS" leem `atd_os` direto.
const RECURSOS_QUE_INVALIDAM = new Set(['clientes', 'promessas', 'chamados', 'cancelamentos']);

class SSEService {
    constructor() {
        this.clients = [];
        this.heartbeats = new Map();
        this.maxClients = 20;
        // Teto POR IP. O /api/status-stream e publico (EventSource nao manda
        // header Authorization, entao nao da pra exigir token) e o rate limiter
        // pula ele de proposito, porque a conexao e longa. Sem este teto,
        // qualquer anonimo abria as 20 vagas de uma vez e o painel do dono
        // passava a levar 429: negacao de servico de graca, sem autenticacao.
        // 08/12/2026: 3 vagas nao cobriam o uso real. A casa toda (PC, celular,
        // abas) sai pelo MESMO IP do provedor, e depois de uma queda de energia
        // as conexoes dos aparelhos que perderam a rede ficam penduradas ate o
        // heartbeat perceber. Resultado: o painel do dono levou 429 e "morreu".
        // Agora o teto e maior e, cheio, a conexao MAIS ANTIGA daquele IP cede a
        // vaga (quase sempre e a pendurada). Um anonimo so derruba conexao do
        // proprio IP, entao o teto contra DoS continua valendo.
        this.maxPorIp = Math.max(1, parseInt(process.env.SSE_MAX_POR_IP, 10) || 8);
        this.ipsPorCliente = new Map();
        // Conexao aberta com ticket (POST /api/auth/ticket-sse) -> { uid, v }. Revogar
        // a pessoa (desativar, resetar senha, sair de todos) fecha as conexoes dela.
        this.donoPorCliente = new Map();
    }

    _ipDe(req) {
        // Depende do `trust proxy` do index.js: sem ele, atras do Caddy todo
        // mundo chega com o mesmo IP e o teto por IP viraria teto global.
        return req.ip || req.socket?.remoteAddress || 'desconhecido';
    }

    _quantosDoIp(ip) {
        let n = 0;
        for (const cliente of this.clients) {
            if (this.ipsPorCliente.get(cliente) === ip) n++;
        }
        return n;
    }

    /** Fecha a conexao mais antiga deste IP (a ordem de `clients` e a de chegada). */
    _cederVagaDoIp(ip) {
        const antiga = this.clients.find((c) => this.ipsPorCliente.get(c) === ip);
        if (!antiga) return false;
        try { antiga.end(); } catch (_) { /* ja morta */ }
        this.removeClient(antiga);
        return true;
    }

    init(ctx) { this.ctx = ctx; }

    // Remove clientes mortos antes de qualquer operação
    _cleanDeadClients() {
        const before = this.clients.length;
        this.clients = this.clients.filter(client => {
            try {
                // Verifica se o socket ainda está vivo
                return client && !client.destroyed && !client.writableEnded && client.socket && !client.socket.destroyed;
            } catch(e) {
                return false;
            }
        });
        
        // Limpa heartbeats dos clientes mortos
        for (const [client, interval] of this.heartbeats) {
            if (!this.clients.includes(client)) {
                clearInterval(interval);
                this.heartbeats.delete(client);
            }
        }

        // E o IP anotado deles — senao o Map cresce sem parar e o teto por IP
        // passa a contar conexao que ja morreu.
        for (const client of this.ipsPorCliente.keys()) {
            if (!this.clients.includes(client)) this.ipsPorCliente.delete(client);
        }
        
        if (before !== this.clients.length) {
            console.log(`📡 SSE: Limpeza automática - ${before} → ${this.clients.length} clientes`);
        }
    }

    addClient(res) {
        this._cleanDeadClients();
        
        // Limite máximo
        if (this.clients.length >= this.maxClients) {
            console.warn(`📡 SSE: Limite de ${this.maxClients} conexões atingido, rejeitando`);
            try { res.end(); } catch(e) {}
            return false;
        }
        
        this.clients.push(res);
        return true;
    }

    removeClient(res) {
        this.clients = this.clients.filter(client => client !== res);
        this.ipsPorCliente.delete(res);
        this.donoPorCliente.delete(res);

        // Limpa heartbeat deste cliente
        if (this.heartbeats.has(res)) {
            clearInterval(this.heartbeats.get(res));
            this.heartbeats.delete(res);
        }
    }

    notificar(recurso) {
        // "recurso X mudou" e exatamente o momento em que o cache de leitura
        // das rotas de painel fica velho: o painel vai rebuscar ao receber
        // este evento e precisa ver o dado novo. Invalida antes de avisar.
        // So os recursos de que o cache depende; 'conversas' muda o tempo todo e
        // nao toca em nada cacheado (invalidar a cada mensagem zeraria o cache).
        if (RECURSOS_QUE_INVALIDAM.has(recurso)) cacheLeituras.invalidar();
        this._cleanDeadClients(); // limpa antes de notificar
        
        if (this.clients.length === 0) return;
        
        const data = `event: update\ndata: ${JSON.stringify({ recurso, ts: Date.now() })}\n\n`;
        let removidos = 0;
        
        this.clients.forEach(client => {
            try {
                client.write(data);
            } catch(e) {
                removidos++;
                this.removeClient(client);
            }
        });
        
        if (removidos > 0) console.log(`📡 SSE: ${removidos} clientes mortos removidos`);
    }

    getCurrentStatus() {
        return {
            botAtivo: this.ctx?.botAtivo || false,
            online: this.ctx?.botIniciadoEm ? true : false,
            iniciadoEm: this.ctx?.botIniciadoEm || null,
            atendimentosAtivos: 0,
            situacaoRede: this.ctx?.situacaoRede || 'normal',
            previsaoRetorno: this.ctx?.previsaoRetorno || 'sem previsão',
            motivoRede: this.ctx?.motivoRede || '',
            qrTs: this.ctx?.ultimoQRts || null,
        };
    }

    broadcast() {
        this._cleanDeadClients(); // limpa antes de broadcast
        
        const status = this.getCurrentStatus();
        const data = `data: ${JSON.stringify(status)}\n\n`;
        let removidos = 0;
        
        this.clients.forEach(client => {
            try {
                client.write(data);
            } catch(e) {
                removidos++;
                this.removeClient(client);
            }
        });
        
        if (removidos > 0) console.log(`📡 SSE: ${removidos} clientes mortos removidos no broadcast`);
    }

    handleConnection(req, res) {
        // Verifica limite ANTES de enviar headers
        this._cleanDeadClients();
        if (this.clients.length >= this.maxClients) {
            console.warn(`📡 SSE: Limite de ${this.maxClients} conexões atingido, rejeitando`);
            res.status(429).json({ erro: 'Limite de conexões SSE atingido' });
            return;
        }

        const ip = this._ipDe(req);
        if (this._quantosDoIp(ip) >= this.maxPorIp) {
            // Cheio: a mais antiga do mesmo IP cede a vaga (ver construtor).
            this._cederVagaDoIp(ip);
            console.warn(`📡 SSE: ${ip} tinha ${this.maxPorIp} conexões abertas; a mais antiga cedeu a vaga`);
        }

        // Headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        // Envia status inicial
        const initialStatus = this.getCurrentStatus();
        res.write(`data: ${JSON.stringify(initialStatus)}\n\n`);

        // Adiciona cliente
        if (this.addClient(res)) {
            this.ipsPorCliente.set(res, ip);
            if (req.usuarioSse) this.donoPorCliente.set(res, req.usuarioSse);
        }

        // Heartbeat mais longo (30s) e com cleanup automático
        const heartbeat = setInterval(() => {
            try {
                if (res.destroyed || res.writableEnded) {
                    clearInterval(heartbeat);
                    this.removeClient(res);
                    return;
                }
                const status = this.getCurrentStatus();
                res.write(`data: ${JSON.stringify(status)}\n\n`);
            } catch(e) {
                clearInterval(heartbeat);
                this.removeClient(res);
            }
        }, 15000);
        
        this.heartbeats.set(res, heartbeat);

        // Remove quando desconectar
        req.on('close', () => {
            clearInterval(heartbeat);
            this.heartbeats.delete(res);
            this.removeClient(res);
        });
    }
}

SSEService.prototype.fecharDoUsuario = function fecharDoUsuario(uid) {
    let fechadas = 0;
    for (const [res, dono] of [...this.donoPorCliente]) {
        if (dono && dono.uid === uid) {
            try { res.end(); } catch (_) {}
            this.removeClient(res);
            fechadas++;
        }
    }
    return fechadas;
};

module.exports = new SSEService();