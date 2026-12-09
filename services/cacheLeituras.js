// services/cacheLeituras.js
// Cache em memoria pras rotas de painel que leem muito e mudam pouco
// (alertas, resumo da planilha, contagens de base, graficos).
//
// Por que existe: o painel rebusca essas rotas a cada evento SSE e a cada
// polling, e cada rebusca lia a colecao inteira de novo. Com o cache, rebusca
// dentro do TTL custa zero leitura no Firestore.
//
// Regras:
//  - TTL curto (30-60s): o pior caso e o numero ficar ate o TTL atrasado, que e
//    o mesmo atraso que o polling de 60s do painel ja tinha.
//  - `invalidar()` apaga TUDO e nunca lanca. E chamado depois de escrita
//    (middleware de POST/PUT/DELETE em routes/index.js, sseService.notificar,
//    baixaService.aplicarPagamento), pra que a tela que rebusca depois de uma
//    baixa veja o numero novo, e nao o do cache.
//  - Geracao: calculo que comecou ANTES de uma invalidacao nao e guardado ao
//    terminar (ele pode ter lido o dado velho).
//  - Calculos simultaneos da mesma chave compartilham a mesma promessa.
//  - Erro nunca fica no cache: a proxima chamada tenta de novo.
'use strict';

const entradas = new Map();   // chave -> { valor, expira }
const emVoo = new Map();      // chave -> { promessa, geracao }
let geracao = 0;

async function lembrar(chave, ttlMs, produzir) {
    const agora = Date.now();
    const e = entradas.get(chave);
    if (e && e.expira > agora) return e.valor;

    const voando = emVoo.get(chave);
    if (voando && voando.geracao === geracao) return voando.promessa;

    const minhaGeracao = geracao;
    const promessa = (async () => {
        try {
            const valor = await produzir();
            if (minhaGeracao === geracao) entradas.set(chave, { valor, expira: Date.now() + ttlMs });
            return valor;
        } finally {
            const atual = emVoo.get(chave);
            if (atual && atual.promessa === promessa) emVoo.delete(chave);
        }
    })();
    emVoo.set(chave, { promessa, geracao: minhaGeracao });
    return promessa;
}

function invalidar() {
    try {
        geracao++;
        entradas.clear();
        emVoo.clear();
    } catch (_) { /* invalidar nunca derruba quem escreveu */ }
}

// Middleware: toda escrita pela API (metodo que nao e leitura em /api/*)
// invalida o cache quando a resposta termina, ou seja, depois do commit.
// POST que nao escreve nada que as leituras mostram (o chat da IA so le e grava ia_logs).
const NAO_ESCREVEM = new Set(['/api/ia/chat']);

function invalidarEmEscrita(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && req.path.startsWith('/api/')
        && !NAO_ESCREVEM.has(req.path.replace(/\/+$/, '').toLowerCase())) {
        res.on('finish', invalidar);
    }
    next();
}

module.exports = { lembrar, invalidar, invalidarEmEscrita };
