// services/whatsappEngine/diagnosticoConexao.js
//
// Memoria curta de por que o WhatsApp esta fora. Em dez/2026 o bot passou ~5 dias
// em loop de `codigo 405` (o WhatsApp recusa o handshake quando a versao do
// protocolo anunciada envelheceu) e o log so repetia "codigo 405" a cada 30s:
// nada dizia que aquilo era um problema de versao, nem ha quanto tempo durava.
//
// Este modulo e puro (sem I/O) para ser testavel: conta desconexoes seguidas do
// mesmo codigo sem que o socket tenha chegado a emitir QR ou abrir, e monta os
// campos que o painel mostra.

const CODIGO_HANDSHAKE_RECUSADO = 405;
const LIMITE_PADRAO = Number(process.env.WA_405_LIMITE || 3);

function criarDiagnostico({ limite = LIMITE_PADRAO, agora = Date.now } = {}) {
    let ultimo = null;        // { motivo, codigo, em }
    let seguidas = 0;         // desconexoes seguidas do mesmo codigo, sem QR/open no meio
    let foraDesde = null;

    return {
        // Devolve o que o chamador precisa decidir: `recusaVersao` (405 repetido),
        // `cruzou` (acabou de atingir o limite) e `rebuscarVersao` (momento de
        // invalidar o cache de versao: a cada `limite` repeticoes, nao a cada volta
        // de 30s, para nao bater no servidor do WhatsApp sem parar).
        registrarDesconexao(motivo, codigo) {
            const cod = codigo ?? null;
            seguidas = ultimo && ultimo.codigo === cod ? seguidas + 1 : 1;
            ultimo = { motivo: String(motivo || ''), codigo: cod, em: agora() };
            if (foraDesde === null) foraDesde = ultimo.em;
            const recusaVersao = cod === CODIGO_HANDSHAKE_RECUSADO && seguidas >= limite;
            return {
                seguidas,
                recusaVersao,
                cruzou: recusaVersao && seguidas === limite,
                rebuscarVersao: recusaVersao && seguidas % limite === 0,
            };
        },

        // QR emitido ou conexao aberta: o handshake foi aceito, a serie acaba.
        registrarHandshakeAceito() { seguidas = 0; },

        registrarConectado() {
            seguidas = 0;
            foraDesde = null;
        },

        zerar() {
            ultimo = null;
            seguidas = 0;
            foraDesde = null;
        },

        recusaVersao() {
            return ultimo?.codigo === CODIGO_HANDSHAKE_RECUSADO && seguidas >= limite;
        },

        // Campos que SO SE ADICIONAM ao /api/status. `desde` e opcional: o alerta
        // persiste o inicio da queda no Firestore e sobrevive a restart; o
        // diagnostico em memoria nao.
        camposStatus({ online, desde = null } = {}) {
            if (online) {
                return { ultimoMotivoDesconexao: null, foraDesde: null, foraHaMinutos: null, desconexoesSeguidas: 0, versaoProtocoloRecusada: false };
            }
            const inicio = desde ?? foraDesde;
            return {
                ultimoMotivoDesconexao: ultimo?.motivo || null,
                foraDesde: inicio,
                foraHaMinutos: inicio ? Math.max(0, Math.floor((agora() - inicio) / 60000)) : null,
                desconexoesSeguidas: seguidas,
                versaoProtocoloRecusada: this.recusaVersao(),
            };
        },
    };
}

module.exports = { criarDiagnostico, CODIGO_HANDSHAKE_RECUSADO };
