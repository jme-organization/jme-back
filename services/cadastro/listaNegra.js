// services/cadastro/listaNegra.js
// =====================================================
// Fatia A5 (plano cliente-e-contrato, funcao 8 / catalogo CLI-023): lista negra
// de cadastro — CPF/CNPJ que nao pode ganhar cadastro nem contrato novo.
//
//   - Fonte: `cad_lista_negra/<documento normalizado>` { ativo, motivo, historico }.
//     Bloqueia documento que nem esta no nosso cadastro (mau pagador conhecido do
//     SGP ou de outro POP).
//   - O `bloqueado_cadastro` de `cad_clientes` (o que a ficha e o wizard da A2
//     ja leem) vira ESPELHO: adicionar/retirar acerta os cadastros com aquele
//     documento na mesma transacao.
//   - Retirar nao apaga: o doc fica `ativo:false` com o historico.
//   - Quem cadastra so sabe "bloqueado"; o motivo e da lista (so acesso total).
// =====================================================
'use strict';

const M = require('./modelo');
const NC = require('./novoCliente');
const { ErroCadastro } = require('./contratos');
const { comChave } = require('./operacao');

const COLECAO = M.COLECOES.listaNegra;
const MAX_HISTORICO = 50;
const MAX_ESPELHO = 10;

const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function normalizar(b = {}, { comDocumento = true } = {}) {
    const erros = [];
    const corpo = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
    const permitidos = comDocumento ? ['chave', 'cpfcnpj', 'motivo'] : ['chave', 'motivo'];
    for (const k of Object.keys(corpo)) if (!permitidos.includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    let doc = null;
    if (comDocumento) {
        doc = NC.lerDocumento(corpo.cpfcnpj);
        if (!doc) erros.push({ campo: 'cpfcnpj', mensagem: 'CPF/CNPJ invalido (digito verificador)' });
    }
    const motivo = texto(corpo.motivo, 300);
    if (!motivo || motivo.length < 3) erros.push({ campo: 'motivo', mensagem: 'motivo (3 a 300) obrigatorio' });
    return { erros, cpfcnpj: doc?.digitos ?? null, motivo };
}

function corpoParaAuditoria(corpo = {}) {
    const b = corpo && typeof corpo === 'object' ? corpo : {};
    const doc = NC.lerDocumento(b.cpfcnpj);
    return { chave: typeof b.chave === 'string' ? b.chave.slice(0, 100) : null, cpfcnpj: doc?.digitos ?? null, motivo: texto(b.motivo, 300) };
}

/** deps: { db, agora? }. */
function criarListaNegra({ db, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';

    /** Documento bloqueado? `ler` = tx.get dentro de transacao. Documento invalido = false. */
    async function bloqueado(documento, ler = (x) => x.get()) {
        const d = M.normalizarDocumento(documento);
        if (!d || !M.ID_SEGURO.test(d)) return false;
        const s = await ler(col(COLECAO).doc(d));
        return s.exists && s.data()?.ativo === true;
    }

    async function listar({ ativos = true, limite = 100 } = {}) {
        const lim = Math.min(Math.max(parseInt(limite, 10) || 100, 1), 200);
        const snap = await col(COLECAO).where('ativo', '==', Boolean(ativos)).limit(lim).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.atualizado_em || '').localeCompare(String(a.atualizado_em || '')));
    }

    /** Liga/desliga o espelho `bloqueado_cadastro` nos cadastros com o documento. */
    async function espelho(ler, cpfcnpj) {
        const snap = await ler(col(M.COLECOES.clientes).where('cpfcnpj', '==', cpfcnpj).limit(MAX_ESPELHO));
        return snap.docs.map((d) => ({ ref: d.ref || col(M.COLECOES.clientes).doc(d.id), id: d.id, versao: d.data()?.versao }));
    }

    async function mudar(cpfcnpj, n, corpo, ator, ativo) {
        return comChave(db, {
            tipo: ativo ? 'lista_negra_adicionar' : 'lista_negra_retirar', alvo: cpfcnpj, corpo, ator, agoraISO,
            normal: { cpfcnpj, motivo: n.motivo, ativo },
            executar: async ({ ler, quando }) => {
                const ref = col(COLECAO).doc(cpfcnpj);
                const atual = await ler(ref);
                const dados = atual.exists ? atual.data() || {} : null;
                if (ativo && dados?.ativo === true) throw new ErroCadastro(409, { erro: 'Este CPF/CNPJ ja esta na lista negra.', codigo: 'ja_na_lista' });
                if (!ativo && dados?.ativo !== true) throw new ErroCadastro(404, { erro: 'Este CPF/CNPJ nao esta na lista negra.', codigo: 'fora_da_lista' });
                const cadastros = await espelho(ler, cpfcnpj);
                const evento = { acao: ativo ? 'adicionado' : 'retirado', motivo: n.motivo, em: quando, por: quem(ator), usuario_id: ator?.id ?? null };
                const historico = [...(Array.isArray(dados?.historico) ? dados.historico : []), evento].slice(-MAX_HISTORICO);
                const novo = {
                    cpfcnpj, ativo, motivo: ativo ? n.motivo : (dados?.motivo ?? null), historico,
                    ...(ativo ? { desde: quando, por: quem(ator) } : { retirado_em: quando, retirado_por: quem(ator), motivo_retirada: n.motivo }),
                    atualizado_em: quando,
                };
                return {
                    campos: [{ campo: 'lista_negra', antes: dados?.ativo === true, depois: ativo }],
                    gravar: (tx) => {
                        tx.set(ref, novo, { merge: true });
                        for (const c of cadastros) {
                            tx.update(c.ref, { bloqueado_cadastro: ativo, versao: (Number(c.versao) || 0) + 1, atualizado_em: quando, atualizado_por: quem(ator) });
                        }
                    },
                    resposta: { cpfcnpj, ativo, cadastros_marcados: cadastros.map((c) => c.id) },
                };
            },
        });
    }

    async function adicionar(corpo = {}, ator = null) {
        const n = normalizar(corpo);
        if (n.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: 'dados_invalidos', erros: n.erros });
        return mudar(n.cpfcnpj, n, corpo, ator, true);
    }

    async function retirar(documento, corpo = {}, ator = null) {
        const doc = NC.lerDocumento(documento);
        if (!doc) throw new ErroCadastro(404, { erro: 'Este CPF/CNPJ nao esta na lista negra.', codigo: 'fora_da_lista' });
        const n = normalizar(corpo, { comDocumento: false });
        if (n.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: 'dados_invalidos', erros: n.erros });
        return mudar(doc.digitos, n, corpo, ator, false);
    }

    return { bloqueado, listar, adicionar, retirar };
}

module.exports = { criarListaNegra, corpoParaAuditoria, normalizar, COLECAO };
