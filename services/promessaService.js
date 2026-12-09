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

/**
 * Normaliza `data_promessa` para 'YYYY-MM-DD'. Devolve null quando não dá para
 * ler — quem chama decide o que fazer, mas nunca recebe lixo comparável.
 */
function normalizarDataPromessa(valor) {
    if (!valor) return null;
    if (valor instanceof Date) {
        return Number.isNaN(valor.getTime()) ? null : valor.toISOString().split('T')[0];
    }
    if (typeof valor !== 'string') return null;

    const bruto = valor.trim();
    if (!bruto) return null;

    const doisDigitos = (n) => String(n).padStart(2, '0');

    // 'DD/MM/YYYY' e 'D/M/YYYY'
    const barra = bruto.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (barra) {
        const [, d, m, y] = barra;
        return `${y}-${doisDigitos(m)}-${doisDigitos(d)}`;
    }

    // 'YYYY-MM-DD' e 'YYYY-M-D', com ou sem hora ISO grudada atrás
    const traco = bruto.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (traco) {
        const [, y, m, d] = traco;
        return `${y}-${doisDigitos(m)}-${doisDigitos(d)}`;
    }

    const parseado = new Date(bruto);
    return Number.isNaN(parseado.getTime()) ? null : parseado.toISOString().split('T')[0];
}

/** Hoje em BRT (UTC-3), no mesmo formato de `normalizarDataPromessa`. */
function hojeBRT() {
    return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
}

/** A promessa já passou da data combinada? */
function estaVencida(promessa, hoje = hojeBRT()) {
    const dp = normalizarDataPromessa(promessa?.data_promessa);
    return Boolean(dp) && dp < hoje;
}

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
