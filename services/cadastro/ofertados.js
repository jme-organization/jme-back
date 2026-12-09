// services/cadastro/ofertados.js
// =====================================================
// Fatia A5 (item 43 do plano cliente-e-contrato, vindo da A4 / catalogo CFG-002):
// os cadastros de apoio que o wizard da A2 usa.
//
//   - Vencimentos oferecidos: doc por dia em `cad_vencimentos` ({ dia, ativo }).
//     O PUT manda o conjunto inteiro; o dia que sai fica `ativo:false` (contrato
//     que ja vence nele nao muda). Dia so entre os que a cobranca ja opera (10, 20,
//     30 e os dias das bases da lista): o bot so sabe cobrar esses.
//   - Modelos de fidelidade: `cad_fidelidades` ({ nome, meses, multa_centavos,
//     ativo, versao }). Com algum ativo, o wizard so aceita os meses ofertados.
//
// Escrita = `plano.editar` (so dono/administrador), auditada como dinheiro na porta.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const { ErroCadastro } = require('./contratos');
const { comChave } = require('./operacao');

const DIAS_DO_BOT = [10, 20, 30];
const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const tem = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const invalido = (erros) => { if (erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros }); };

function normalizarVencimentos(b) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], dias: [] };
    for (const k of Object.keys(b)) if (!['chave', 'dias'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    const dias = Array.isArray(b.dias) ? b.dias : null;
    if (!dias || !dias.length || dias.length > 10) erros.push({ campo: 'dias', mensagem: 'dias: lista de 1 a 10 dias' });
    else if (dias.some((d) => !Number.isInteger(d) || d < 1 || d > 31)) erros.push({ campo: 'dias', mensagem: 'cada dia entre 1 e 31' });
    return { erros, dias: dias && !erros.length ? [...new Set(dias)].sort((a, c) => a - c) : [] };
}

function normalizarFidelidade(b, { criar = false } = {}) {
    const erros = [];
    const mudanca = {};
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], mudanca };
    for (const k of Object.keys(b)) if (!['chave', 'versao', 'nome', 'meses', 'multa_centavos', 'ativo'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    if (criar || tem(b, 'nome')) {
        const nome = typeof b.nome === 'string' ? b.nome.trim().slice(0, 60) : '';
        if (nome.length < 3) erros.push({ campo: 'nome', mensagem: 'nome (3 a 60) obrigatorio' });
        else mudanca.nome = nome;
    }
    if (criar || tem(b, 'meses')) {
        if (!Number.isInteger(b.meses) || b.meses < 1 || b.meses > 36) erros.push({ campo: 'meses', mensagem: 'meses de 1 a 36' });
        else mudanca.meses = b.meses;
    }
    if (tem(b, 'multa_centavos')) {
        if (b.multa_centavos !== null && (!Number.isInteger(b.multa_centavos) || b.multa_centavos < 0 || b.multa_centavos > 1000000)) erros.push({ campo: 'multa_centavos', mensagem: 'multa em centavos (0 a 1.000.000) ou null' });
        else mudanca.multa_centavos = b.multa_centavos;
    } else if (criar) mudanca.multa_centavos = null;
    if (tem(b, 'ativo')) {
        if (typeof b.ativo !== 'boolean') erros.push({ campo: 'ativo', mensagem: 'true/false' });
        else mudanca.ativo = b.ativo;
    } else if (criar) mudanca.ativo = true;
    if (!criar && !Object.keys(mudanca).length && !erros.length) erros.push({ campo: 'corpo', mensagem: 'nada para mudar (nome, meses, multa_centavos, ativo)' });
    if (!criar && !(Number.isInteger(b.versao) && b.versao >= 0)) erros.push({ campo: 'versao', mensagem: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
    return { erros, mudanca };
}

function corpoParaAuditoria(tipo, corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    const chave = typeof b.chave === 'string' ? b.chave.slice(0, 100) : null;
    if (tipo === 'vencimentos') return { chave, dias: normalizarVencimentos(b).dias };
    const n = normalizarFidelidade(b, { criar: tipo === 'fidelidade_criar' });
    return { chave, versao: Number.isInteger(b.versao) ? b.versao : null, campos: n.mudanca, erros: n.erros.map((e) => e.campo) };
}

/** deps: { db, agora? }. */
function criarOfertados({ db, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';

    async function vencimentos() {
        const snap = await col(M.COLECOES.vencimentos).limit(31).get();
        const todos = snap.docs.map((d) => ({ id: d.id, dia: Number(d.data()?.dia ?? d.id), ativo: d.data()?.ativo !== false }))
            .filter((x) => Number.isInteger(x.dia)).sort((a, b) => a.dia - b.dia);
        const ativos = [...new Set(todos.filter((x) => x.ativo).map((x) => x.dia))];
        return { dias: ativos.length ? ativos : [...M.VENCIMENTOS_PADRAO], padrao: !ativos.length, cadastrados: todos };
    }

    /** Dias que a cobranca ja opera: 10/20/30 e os dias das bases da lista (limit). */
    async function diasDaCobranca(ler) {
        const dias = new Set(DIAS_DO_BOT);
        const bases = await ler(col('bases').limit(20));
        for (const b of bases.docs) {
            const datas = await ler(col('bases').doc(b.id).collection('datas_base').limit(31));
            for (const d of datas.docs) if (Number.isInteger(Number(d.data()?.dia))) dias.add(Number(d.data().dia));
        }
        return dias;
    }

    async function definirVencimentos(corpo = {}, ator = null) {
        const n = normalizarVencimentos(corpo);
        invalido(n.erros);
        return comChave(db, {
            tipo: 'vencimentos', alvo: 'ofertados', corpo, ator, agoraISO, normal: { dias: n.dias },
            executar: async ({ ler, quando }) => {
                const operados = await diasDaCobranca(ler);
                const fora = n.dias.filter((d) => !operados.has(d));
                if (fora.length) {
                    throw new ErroCadastro(400, {
                        erro: `A cobranca (bot) ainda nao opera o(s) dia(s) ${fora.join(', ')}: so ${[...operados].sort((a, b) => a - b).join(', ')}.`,
                        codigo: 'dia_nao_suportado_pela_cobranca', dias: fora,
                    });
                }
                const snap = await ler(col(M.COLECOES.vencimentos).limit(31));
                const antes = snap.docs.filter((d) => d.data()?.ativo !== false).map((d) => Number(d.data()?.dia ?? d.id)).sort((a, b) => a - b);
                const sair = snap.docs.filter((d) => !n.dias.includes(Number(d.data()?.dia ?? d.id)) && d.data()?.ativo !== false);
                return {
                    campos: [{ campo: 'vencimentos', antes, depois: n.dias }],
                    gravar: (tx) => {
                        for (const dia of n.dias) tx.set(col(M.COLECOES.vencimentos).doc(String(dia)), { dia, ativo: true, atualizado_em: quando, atualizado_por: quem(ator) }, { merge: true });
                        for (const d of sair) tx.set(d.ref || col(M.COLECOES.vencimentos).doc(d.id), { ativo: false, atualizado_em: quando, atualizado_por: quem(ator) }, { merge: true });
                    },
                    resposta: { dias: n.dias, antes, aviso: 'Contrato que ja vence num dia retirado continua igual; so o cadastro novo deixa de oferecer o dia.' },
                };
            },
        });
    }

    async function fidelidades({ todas = false } = {}) {
        const snap = await col(M.COLECOES.fidelidades).limit(50).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
            .filter((f) => todas || f.ativo !== false)
            .sort((a, b) => (a.meses ?? 0) - (b.meses ?? 0) || String(a.nome).localeCompare(String(b.nome)));
    }

    async function criarFidelidade(corpo = {}, ator = null) {
        const n = normalizarFidelidade(corpo, { criar: true });
        invalido(n.erros);
        const id = `f${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${String(corpo.chave ?? '')}`).digest('hex').slice(0, 16)}`;
        return comChave(db, {
            tipo: 'fidelidade_criar', alvo: id, corpo, ator, agoraISO, normal: n.mudanca,
            executar: async ({ ler, quando }) => {
                const ref = col(M.COLECOES.fidelidades).doc(id);
                if ((await ler(ref)).exists) throw new ErroCadastro(409, { erro: 'Ja existe um modelo com este id', codigo: 'conflito' });
                const dados = { ...n.mudanca, versao: 1, criado_em: quando, criado_por: quem(ator), atualizado_em: quando };
                return {
                    campos: Object.keys(n.mudanca).map((k) => ({ campo: k, antes: null, depois: n.mudanca[k] })),
                    gravar: (tx) => tx.set(ref, dados),
                    resposta: { fidelidade: { id, ...dados } },
                };
            },
        });
    }

    async function editarFidelidade(id, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Modelo de fidelidade nao encontrado' });
        const n = normalizarFidelidade(corpo);
        invalido(n.erros);
        return comChave(db, {
            tipo: 'fidelidade_editar', alvo: id, corpo, ator, agoraISO, normal: { ...n.mudanca, versao: corpo.versao },
            executar: async ({ ler, quando }) => {
                const ref = col(M.COLECOES.fidelidades).doc(String(id));
                const d = await ler(ref);
                if (!d.exists) throw new ErroCadastro(404, { erro: 'Modelo de fidelidade nao encontrado' });
                const atual = d.data() || {};
                if (Number(corpo.versao) !== Number(atual.versao ?? 0)) throw new ErroCadastro(409, { erro: 'Alguem mudou este modelo agora. Confira e salve de novo.', codigo: 'versao', atual: { id: String(id), ...atual } });
                const campos = Object.keys(n.mudanca).filter((k) => atual[k] !== n.mudanca[k]).map((k) => ({ campo: k, antes: atual[k] ?? null, depois: n.mudanca[k] }));
                if (!campos.length) throw new ErroCadastro(409, { erro: 'Nada mudou: os valores ja sao estes.', codigo: 'sem_mudanca' });
                const versao = (Number(atual.versao) || 0) + 1;
                const novo = { ...atual, ...n.mudanca, versao, atualizado_em: quando, atualizado_por: quem(ator) };
                return {
                    campos,
                    gravar: (tx) => tx.update(ref, { ...n.mudanca, versao, atualizado_em: quando, atualizado_por: quem(ator) }),
                    resposta: { fidelidade: { id: String(id), ...novo }, aviso: 'Contrato que ja tem fidelidade nao muda: o modelo vale para cadastro novo.' },
                };
            },
        });
    }

    return { vencimentos, definirVencimentos, fidelidades, criarFidelidade, editarFidelidade };
}

module.exports = { criarOfertados, corpoParaAuditoria, normalizarVencimentos, normalizarFidelidade, DIAS_DO_BOT };
