// database/camposTelefone.js
//
// Um cliente pode ter telefone gravado em três campos, e a razão é histórica:
//   `telefone`          string, legado das planilhas importadas
//   `telefones`         array, formato atual (migração de 02/09/2026)
//   `telefones_sufixo`  array dos últimos 8 dígitos — existe só pra poder BUSCAR
//
// O terceiro nasceu de um problema concreto: achar cliente pelo número que chega
// do WhatsApp exige comparar sufixo, porque o mesmo telefone aparece com e sem o
// 55 e com e sem o 9 do celular. Sufixo não se indexa em Firestore, então a
// busca caía num `db.collection('clientes').get()` sem `where` — o único scan do
// projeto, contra a regra número 1. Gravando o sufixo no cadastro, a busca virou
// `array-contains`, que é indexado.
//
// Este módulo é o único lugar que decide o formato desses campos. Toda rota que
// cria ou edita cliente passa por aqui; foi assim que o `POST /api/clientes`
// deixou de gravar só a string legada e passou a manter o array em dia.

// Aceita string ('81 99000-0002'), array, ou os dois campos de um documento.
// Devolve sempre os três campos, prontos pra gravar — ou null em `telefone` e
// arrays vazios quando não há telefone nenhum (17 clientes da base estão assim).
function camposTelefone(entrada) {
    const brutos = Array.isArray(entrada) ? entrada : [entrada];

    // `telefone` guarda o texto como a pessoa digitou ('81 99000-0002'), porque
    // e esse campo que o painel e os relatorios exibem. So os arrays viram
    // digitos — eles existem pra buscar, nao pra ler.
    const primeiroBruto = brutos
        .map(t => (t === null || t === undefined ? '' : String(t).trim()))
        .find(t => t.replace(/\D/g, '').length > 0) || null;

    const digitos = brutos
        .map(t => String(t ?? '').replace(/\D/g, ''))
        .filter(Boolean);

    // Preserva o formato como veio (com ou sem 55) — normalizar aqui quebraria o
    // casamento com dados antigos. Quem envia mensagem já normaliza no
    // enviarMensagemSegura, e quem busca gera as variantes.
    const telefones = [...new Set(digitos)];

    // Sufixo de 8 dígitos: o que sobra igual em toda variante do mesmo número.
    // Número curto demais pra ter sufixo (fixo antigo, dado sujo) fica de fora em
    // vez de virar sufixo parcial, que casaria com quem não devia.
    const telefones_sufixo = [...new Set(
        telefones.filter(t => t.length >= 8).map(t => t.slice(-8)),
    )];

    return {
        telefone: primeiroBruto,
        telefones,
        telefones_sufixo,
    };
}

// Recalcula a partir de um documento de cliente já existente, juntando os dois
// campos que podem conter número. Usado pela migração e por edição parcial.
function camposTelefoneDoDoc(doc = {}) {
    return camposTelefone([
        ...(Array.isArray(doc.telefones) ? doc.telefones : []),
        doc.telefone,
    ]);
}

module.exports = { camposTelefone, camposTelefoneDoDoc };
