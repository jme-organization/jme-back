// services/promessaService.js
// Fonte única de duas coisas que estavam espalhadas e divergentes:
//
//   1. COMO SE LÊ `data_promessa`. O campo chega em três formatos conforme a
//      origem do registro — 'YYYY-MM-DD' (painel de hoje), 'DD/MM/YYYY'
//      (importação antiga) e ISO completo. O `index.js` comparava string com
//      string depois de um split ingênuo, e quebrava em '2/10/2026' (sem zero à
//      esquerda): '2026-10-2' > '2026-09-21' dá certo por sorte, mas
//      '2026-10-2' < '2026-10-15' dá ERRADO — dia 2 pareceria depois do dia 15.
//      Aqui a data vira sempre 'YYYY-MM-DD' com zero à esquerda, ou null.
//
//   2. QUAL CLIENTE É O DONO DA PROMESSA. As rotas de promessa resolviam por
//      `buscarClientePorNome(nome)[0]`, e essa busca é por PREFIXO: "Marine de
//      Andrade" casa com "Marine de Andrade Costa", e "Maria" casaria com toda
//      Maria da base. Pegar o [0] de um prefixo ambíguo é mandar cobrança (e o
//      boleto) para o cliente errado. Aqui a ordem é cliente_id → telefone →
//      nome, do identificador mais forte para o mais fraco, e nome ambíguo
//      RECUSA em vez de escolher.

const banco = require('../database/funcoes-firebase');

// Data da promessa (normalizar, hoje, vencida): modulo puro, sem Firebase, para
// quem so precisa ler a data (ex.: ferramentas da IA) nao carregar o banco.
const { normalizarDataPromessa, hojeBRT, estaVencida } = require('./dataPromessa');

/**
 * Acha o cliente dono da promessa, do identificador mais forte para o mais
 * fraco. Nunca devolve um palpite silencioso: ou vem um cliente com o motivo da
 * escolha, ou vem o motivo da recusa.
 *
 * @returns {Promise<{cliente: object|null, via: string, erro: string|null, candidatos?: Array}>}
 */
async function resolverClienteDaPromessa(firebaseDb, promessa) {
    // 1. cliente_id gravado no documento — só existe em promessa criada depois
    //    desta tarefa, e é a única forma sem ambiguidade nenhuma.
    if (promessa?.cliente_id) {
        const doc = await firebaseDb.collection('clientes').doc(promessa.cliente_id).get().catch(() => null);
        if (doc?.exists) return { cliente: { id: doc.id, ...doc.data() }, via: 'cliente_id', erro: null };
        // cliente_id apontando para documento apagado: cai para os outros
        // caminhos em vez de falhar, mas o `via` do resultado vai dizer qual foi.
    }

    // 2. Telefone. É identificador forte: a busca já cobre as variantes com e
    //    sem o 9, com e sem DDI.
    if (promessa?.numero) {
        const cli = await banco.buscarClientePorTelefone(promessa.numero).catch(() => null);
        if (cli) return { cliente: cli, via: 'telefone', erro: null };
    }

    // 3. Nome. Busca por PREFIXO — só aceita quando casa em um cliente só.
    if (promessa?.nome) {
        const achados = await banco.buscarClientePorNome(promessa.nome).catch(() => []);
        const lista = Array.isArray(achados) ? achados : [];

        if (lista.length === 1) return { cliente: lista[0], via: 'nome', erro: null };

        if (lista.length > 1) {
            // Empate: um nome exato entre os candidatos desempata; vários, não.
            const alvo = String(promessa.nome).trim().toLowerCase();
            const exatos = lista.filter(c => String(c.nome || '').trim().toLowerCase() === alvo);
            if (exatos.length === 1) return { cliente: exatos[0], via: 'nome_exato', erro: null };

            return {
                cliente: null,
                via: 'nome',
                erro: `O nome "${promessa.nome}" casa com ${lista.length} clientes da base. Não dá para saber de quem é a promessa — abra a ficha do cliente certo e cobre por lá.`,
                candidatos: lista.slice(0, 5).map(c => ({ id: c.id, nome: c.nome, status: c.status })),
            };
        }
    }

    return {
        cliente: null,
        via: 'nenhum',
        erro: 'Nenhum cliente da base bate com esta promessa (nem por telefone, nem por nome).',
    };
}

module.exports = {
    normalizarDataPromessa,
    hojeBRT,
    estaVencida,
    resolverClienteDaPromessa,
};
