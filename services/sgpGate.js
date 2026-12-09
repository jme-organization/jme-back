// services/sgpGate.js
// =====================================================
// Um portao unico pra tudo que fala com o SGP.
//
// O SGP e um so, o token e um so, e ate 07/09/2026 duas coisas o chamavam sem
// combinar entre si: o sync de cobranca (a cada 3 min, `middleware/timers.js`)
// e, agora, a operacao de ONU (`services/fttxService.js`). O FTTH tem chamada
// de 13 segundos (`/api/fttx/olt/2/unauth/`, medido) — se ela cair em cima da
// rodada de cobranca, quem perde e a cobranca, que e dinheiro.
//
// Por isso a trava nasce aqui, num modulo que nao pertence a nenhum dos dois, e
// os dois a adquirem. Nao e rate limit: e fila de UMA chamada pesada por vez.
//
// `coalescer` existe pro caso do botao clicado duas vezes: a segunda chamada
// com a mesma chave nao entra na fila, ela espera a primeira e recebe o mesmo
// resultado. Sem isso, "atualizar agora" apertado tres vezes vira tres viagens
// ao SGP pra devolver a mesma lista.
// =====================================================
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// Reentrancia. Uma fila serial tem uma armadilha classica: se alguem chamar o
// portao de DENTRO do portao, o de dentro espera o de fora terminar, o de fora
// espera o de dentro, e o processo trava pra sempre — em producao, calado.
//
// Hoje isso nao acontece (nenhuma chamada `sgp.*` roda dentro de um `entrar`),
// mas a fila de jobs do FTTH vai encostar nisso naturalmente: confirmar uma
// desautorizacao e ler a lista de novo, de dentro de uma operacao. Entao o
// portao ja nasce reentrante: quem ja tem a vez nao pede de novo, executa.
const dentroDoPortao = new AsyncLocalStorage();

// Fila serial: cada `entrar` encadeia no fim da corrente e so roda quando o
// anterior termina. Uma promessa, sem lib e sem timer.
let corrente = Promise.resolve();

// Quantos estao esperando a vez. So pra log e pro /status — decisao nenhuma
// depende disso.
let naFila = 0;

// Chamadas em voo por chave, pra `coalescer`.
const emVoo = new Map();

/**
 * Executa `fn` com o portao na mao. Ninguem mais fala com o SGP enquanto ela
 * roda. Devolve o que `fn` devolver; erro de `fn` sobe pra quem chamou, e o
 * portao e liberado do mesmo jeito.
 *
 * @param {string} rotulo  aparece no log quando a espera passa de 5s
 * @param {() => Promise<any>} fn
 */
function entrar(rotulo, fn) {
    // Ja estamos dentro do portao: executa direto. Pedir a vez de novo seria
    // esperar a si mesmo.
    if (dentroDoPortao.getStore()) return Promise.resolve().then(fn);

    naFila++;
    const pedidoEm = Date.now();

    const minhaVez = corrente.then(async () => {
        const esperou = Date.now() - pedidoEm;
        if (esperou > 5000) {
            console.log(`⏳ sgpGate: ${rotulo} esperou ${(esperou / 1000).toFixed(1)}s pela vez`);
        }
        try {
            return await dentroDoPortao.run(true, fn);
        } finally {
            naFila--;
        }
    });

    // A corrente segue mesmo se `fn` explodir: um erro nao pode travar o portao
    // pra sempre. Por isso o `catch` vazio aqui — quem trata o erro e o chamador,
    // que recebe `minhaVez`, nao esta corrente.
    corrente = minhaVez.catch(() => {});

    return minhaVez;
}

/**
 * Como `entrar`, mas se ja houver uma chamada com a mesma `chave` em voo,
 * devolve a MESMA promessa em vez de enfileirar outra. Pro caso do dono clicar
 * "atualizar" tres vezes: uma viagem ao SGP, tres respostas iguais.
 */
function coalescer(chave, fn) {
    const jaVai = emVoo.get(chave);
    if (jaVai) return jaVai;

    const promessa = entrar(chave, fn).finally(() => {
        emVoo.delete(chave);
    });
    emVoo.set(chave, promessa);
    return promessa;
}

function estado() {
    return { naFila, emVoo: [...emVoo.keys()] };
}

module.exports = { entrar, coalescer, estado };
