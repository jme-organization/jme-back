// helpers/erroHttp.js
//
// Um lugar so pra responder erro de servidor. Antes cada handler fazia
// `res.status(500).json({ erro: e.message })`, e a mensagem que ia pro cliente
// era a do Firestore, crua: nome de colecao, nome de campo, indice composto que
// falta ("The query requires an index... create it here: <URL do console>"),
// as vezes o ID do projeto. Isso desenha o banco pra quem estiver do lado de
// fora e some com a informacao pra quem esta do lado de dentro, porque o erro
// nao ia pro log — ia pro navegador do dono e morria ali.
//
// Agora e o contrario dos dois: o log recebe o erro inteiro (com stack), e a
// resposta recebe uma frase generica. Em ambiente local a mensagem original
// continua vindo junto, que e onde ela ajuda de verdade.

const AMBIENTE_LOCAL = () => ['development', 'test'].includes(process.env.NODE_ENV);

// `falhou(res, erro, contexto)` — devolve 500 e devolve o `res`, pra caber em
// `catch (e) { return falhou(res, e, 'rota X'); }` sem mudar o formato de quem
// ja fazia `return res.status(...)`.
// `extra` preserva o formato que o painel ja espera de cada rota: algumas
// respondem `{ ok: false, ... }`, uma responde `{ success: false, ... }`, e
// trocar isso silenciosamente por `{ erro }` faria o front achar que deu certo.
function falhou(res, erro, contexto = '', extra = {}) {
    const marca = contexto ? ` [${contexto}]` : '';
    console.error(`❌ Erro 500${marca}:`, erro?.stack || erro?.message || erro);

    const corpo = { ...extra, erro: 'Erro interno no servidor' };
    if (AMBIENTE_LOCAL() && erro?.message) corpo.detalhe = erro.message;
    return res.status(500).json(corpo);
}

module.exports = { falhou };
