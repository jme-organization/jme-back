// services/cadastro/operacao.js
// =====================================================
// Nucleo das escritas da fatia A5 (documentos, lista negra, comodato, titular,
// remover cliente, ofertados): a mesma regra das edicoes da A3, num lugar so.
//
//   - `chave` de idempotencia: o registro da operacao mora em `cad_edicoes`
//     (id = quem + tipo + alvo + chave). Mesma chave e mesmo corpo = a MESMA
//     resposta (`repetido: true`), nada em dobro; mesma chave com outro corpo =
//     409 `chave_reusada`.
//   - Tudo numa transacao: `executar` so LE (pelo `ler` da transacao) e devolve
//     { resposta, campos?, gravar(tx) }; o registro da operacao e as escritas
//     entram juntos — ou tudo, ou nada.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const { ErroCadastro } = require('./contratos');
const { hash } = require('./edicao');

const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;

const idOperacao = (ator, tipo, alvo, chave) => `o${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${tipo}|${alvo}|${chave}`).digest('hex').slice(0, 24)}`;

function exigirChave(corpo) {
    if (typeof corpo?.chave !== 'string' || !CHAVE_OK.test(corpo.chave)) {
        throw new ErroCadastro(400, { erro: 'chave (8 a 100: letras, numeros, _.:-) obrigatoria: clique duplo nao duplica', codigo: 'chave_obrigatoria' });
    }
}

/**
 * Roda `executar` numa transacao com a chave de idempotencia.
 * `normal` = o corpo ja normalizado (o hash identifica o pedido, sem a chave).
 */
async function comChave(db, { tipo, alvo, corpo, normal, ator, agoraISO, executar }) {
    exigirChave(corpo);
    const corpoHash = hash(normal ?? null);
    const ref = db.collection(M.COLECOES.edicoes).doc(idOperacao(ator, tipo, alvo, corpo.chave));
    const quando = agoraISO();
    const r = await db.runTransaction(async (tx) => {
        const ler = (x) => tx.get(x);
        const ja = await ler(ref);
        if (ja.exists) {
            if (ja.data()?.corpo_hash !== corpoHash) throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outros dados: gere uma chave nova.', codigo: 'chave_reusada' });
            return { repetido: ja.data().resposta };
        }
        const p = await executar({ tx, ler, quando });
        p.gravar(tx);
        const resposta = { ok: true, repetido: false, ...p.resposta };
        tx.set(ref, {
            alvo: { tipo, id: String(alvo) }, corpo_hash: corpoHash, campos: p.campos || [],
            usuario_id: ator?.id ?? null, usuario_nome: ator?.nome || ator?.id || 'painel', quando, resposta,
        });
        return { resposta };
    });
    if (r.repetido) return { ...r.repetido, repetido: true };
    return r.resposta;
}

/** Cliente cujo cadastro e editavel aqui (nasceu no painel ou tem contrato de POP nosso). */
function registroEditavel(cliente, contratos) {
    return cliente?.origem === 'nosso' || contratos.some((c) => c.autoridade_registro === 'nosso');
}

const registroDoSgp = () => new ErroCadastro(409, {
    erro: 'Este cadastro e de um POP que ainda trabalha no SGP: mude la; o painel atualiza pela copia.',
    codigo: 'registro_do_sgp',
});

const clienteRemovido = () => new ErroCadastro(409, { erro: 'Este cliente foi removido do cadastro.', codigo: 'cliente_removido' });

module.exports = { comChave, exigirChave, idOperacao, registroEditavel, registroDoSgp, clienteRemovido, CHAVE_OK };
