// services/resetSessaoWhatsapp.js
//
// "Desconectar e limpar sessao": zera o pareamento de verdade para o bot subir
// com QR novo. O reset antigo (so apagar o authState e chamar a reinicializacao)
// nao funcionava justamente quando era mais necessario, em loop de 405:
//   1. a reinicializacao tem trava contra chamada duplicada e, com uma tentativa
//      "em andamento" (o loop de 405 mantem uma quase sempre), ignorava o pedido
//      em silencio;
//   2. o socket velho continuava vivo com as credenciais em memoria e podia
//      regravar o authState recem-apagado.
// Aqui a ordem e: derrubar o socket, apagar a sessao, limpar o cache de versao
// do protocolo, soltar a trava da reinicializacao e so entao reiniciar.
//
// Todas as dependencias entram por parametro, para o teste rodar com socket
// de mentira. Nao exige socket aberto: sem client, ou com client sem conexao,
// pula o logout e segue.

function criarResetSessao({
    getClient,                 // () => client | undefined
    apagarAuthState,           // async () => void  (apaga a sessao no Firestore)
    limparCacheVersao,         // () => void
    aoLimparEstado,            // () => void  (zera QR, botIniciadoEm, diagnostico, SSE)
    reiniciar,                 // () => Promise|void  (solta a trava e chama a inicializacao)
    comTimeout = (p) => p,
    log = console,
    agora = () => new Date(),
    timeoutLogoutMs = 15000,
}) {
    let emAndamento = null;

    async function executar(quem) {
        const passos = [];
        const client = getClient();

        if (client) {
            // Logout so faz sentido com conexao aberta; com 405 nao ha o que deslogar.
            let conectado = false;
            try { conectado = (await client.getState?.()) === 'CONNECTED'; } catch (_) {}
            if (conectado) {
                try {
                    await comTimeout(client.logout(), timeoutLogoutMs, 'logout');
                    passos.push('logout');
                } catch (e) {
                    log.warn(`⚠️ Reset: logout falhou (${e.message}) — seguindo`);
                }
            }
            try { client.removeAllListeners?.(); } catch (_) {}
            try { await client.destroy?.(); passos.push('destroy'); } catch (_) {}
        }

        await apagarAuthState();
        passos.push('authState apagado');

        limparCacheVersao();
        passos.push('cache de versao limpo');

        aoLimparEstado();
        await reiniciar();
        passos.push('reinicializacao pedida');
        return passos;
    }

    return {
        emAndamento: () => !!emAndamento,

        // Idempotente: uma segunda chamada enquanto a primeira roda reaproveita a
        // mesma execucao e devolve `jaEmAndamento: true`, sem apagar nada de novo.
        async resetar(quem = 'desconhecido') {
            if (emAndamento) {
                log.log(`🔁 Reset de sessao ja em andamento — pedido de ${quem} ignorado`);
                await emAndamento.catch(() => {});
                return { ok: true, jaEmAndamento: true };
            }
            const inicio = agora();
            log.warn(`🧹 Reset de sessao WhatsApp pedido por ${quem} em ${inicio.toISOString()}`);
            emAndamento = executar(quem);
            try {
                const passos = await emAndamento;
                log.warn(`🧹 Reset de sessao concluido (${passos.join(' > ')})`);
                return { ok: true, jaEmAndamento: false, passos };
            } finally {
                emAndamento = null;
            }
        },
    };
}

module.exports = { criarResetSessao };
