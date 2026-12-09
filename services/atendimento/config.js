// services/atendimento/config.js
// =====================================================
// Cadastros do atendimento (plano .specs/planos/ocorrencias-e-os.md, §1 e §2):
// um documento por lista em `atd_config/<tipo>`. Doc que nao existe = a SEMENTE
// deste arquivo (nao precisa rodar seed para funcionar); o dono edita pela rota
// PUT /api/atendimento/config/:tipo e o que ele grava passa a valer.
//
// Regras:
//   - item tem `id`, `nome`, `ativo`; tirar = `ativo:false`, NUNCA sumir (o
//     historico continua lendo o nome). Gravar lista sem um id que existia = 409.
//   - `sla` e um objeto { critica, alta, normal, baixa } em HORAS. So prazo e
//     cor ("atrasada"); nenhuma acao automatica (decisao 7 do plano).
//   - Leitura com cache de 60 s: 1 leitura por tipo por minuto, nao por tela.
// =====================================================
'use strict';

const COLECAO = 'atd_config';
const CACHE_MS = 60 * 1000;

const PRIORIDADES = ['baixa', 'normal', 'alta', 'critica'];
const ID_ITEM = /^[a-z0-9_]{1,40}$/;

// Prazo por prioridade, em horas (item 1 da lista "Para o dono confirmar").
const SLA_PADRAO = { critica: 4, alta: 24, normal: 48, baixa: 120 };

const item = (id, nome, extra = {}) => ({ id, nome, ativo: true, ...extra });

const SEMENTE = {
    setores: [
        item('suporte', 'Suporte'), item('comercial', 'Comercial'),
        item('financeiro', 'Financeiro'), item('infra', 'Infra'),
    ],
    // Tipo de ocorrencia: setor e prioridade padrao (quem abre pode trocar).
    tipos: [
        item('sem_conexao', 'Sem conexão', { setor_padrao: 'suporte', prioridade_padrao: 'alta' }),
        item('lentidao', 'Lentidão/instável', { setor_padrao: 'suporte', prioridade_padrao: 'normal' }),
        item('equipamento_defeito', 'Equipamento com defeito', { setor_padrao: 'suporte', prioridade_padrao: 'alta' }),
        item('pedido_instalacao', 'Pedido de instalação', { setor_padrao: 'comercial', prioridade_padrao: 'normal' }),
        item('mudanca_endereco', 'Mudança de endereço', { setor_padrao: 'comercial', prioridade_padrao: 'normal' }),
        item('troca_plano', 'Troca de plano (só registro)', { setor_padrao: 'comercial', prioridade_padrao: 'baixa' }),
        item('cobranca', 'Cobrança', { setor_padrao: 'financeiro', prioridade_padrao: 'normal' }),
        item('cancelamento', 'Cancelamento', { setor_padrao: 'comercial', prioridade_padrao: 'normal' }),
        item('recolhimento', 'Recolhimento', { setor_padrao: 'infra', prioridade_padrao: 'normal' }),
        item('outro', 'Outro', { setor_padrao: 'suporte', prioridade_padrao: 'normal' }),
    ],
    // Tags ("por que ligam").
    classificacoes: [
        item('cob_promessa', 'COB - promessa de pagamento'), item('cob_promessa_quebrada', 'COB - promessa quebrada'),
        item('cob_sem_contato', 'COB - sem contato'), item('drop_rompido', 'Drop rompido'),
        item('conector_sujo', 'Conector sujo'), item('troca_ont', 'Troca de ONT'),
        item('troca_roteador', 'Troca de roteador'), item('falta_energia_cliente', 'Falta de energia do cliente'),
        item('queda_pon', 'Queda na PON'), item('cliente_ausente', 'Cliente ausente'),
        item('resolvido_telefone', 'Resolvido por telefone'),
    ],
    origens: [
        item('telefone', 'Telefone'), item('whatsapp', 'WhatsApp'), item('presencial', 'Presencial'),
        item('rede', 'Rede'), item('tecnico_campo', 'Técnico em campo'),
    ],
    sla: { ...SLA_PADRAO },
};

const TIPOS_LISTA = ['setores', 'tipos', 'classificacoes', 'origens'];
const TIPOS = [...TIPOS_LISTA, 'sla'];

class ErroConfig extends Error {
    constructor(status, corpo) {
        super(corpo?.erro || 'erro');
        this.status = status;
        this.corpo = { ok: false, ...corpo };
    }
}

const copia = (v) => JSON.parse(JSON.stringify(v));

let cache = new Map();   // tipo -> { valor, ate }

/** Lista (ou o sla) do tipo: o gravado, ou a semente. Cache de 60 s. */
async function ler(db, tipo, agora = Date.now()) {
    if (!TIPOS.includes(tipo)) throw new ErroConfig(404, { erro: 'Cadastro desconhecido', codigo: 'tipo_desconhecido' });
    const c = cache.get(tipo);
    if (c && c.ate > agora) return copia(c.valor);
    const d = await db.collection(COLECAO).doc(tipo).get();
    const dados = d.exists ? d.data() || {} : null;
    let valor;
    if (tipo === 'sla') valor = { ...SLA_PADRAO, ...(dados?.valores && typeof dados.valores === 'object' ? dados.valores : {}) };
    else valor = Array.isArray(dados?.itens) ? dados.itens : copia(SEMENTE[tipo]);
    cache.set(tipo, { valor, ate: agora + CACHE_MS, versao: Number(dados?.versao ?? 0) });
    return copia(valor);
}

/** Tudo de uma vez (a tela de configuracoes e o formulario de abrir). */
async function lerTudo(db, agora = Date.now()) {
    const saida = {};
    saida.versoes = {};
    for (const t of TIPOS) {
        saida[t] = await ler(db, t, agora);
        saida.versoes[t] = cache.get(t)?.versao ?? 0;   // 0 = semente; o PUT manda esta
    }
    saida.prioridades = [...PRIORIDADES];
    return saida;
}

function validarItens(tipo, itens) {
    if (!Array.isArray(itens) || !itens.length || itens.length > 100) {
        throw new ErroConfig(400, { erro: 'itens: lista de 1 a 100 itens', codigo: 'itens_invalidos' });
    }
    const vistos = new Set();
    return itens.map((x, i) => {
        if (!x || typeof x !== 'object') throw new ErroConfig(400, { erro: `item ${i}: objeto`, codigo: 'itens_invalidos' });
        const id = String(x.id ?? '').trim();
        const nome = typeof x.nome === 'string' ? x.nome.trim().slice(0, 80) : '';
        if (!ID_ITEM.test(id)) throw new ErroConfig(400, { erro: `item ${i}: id (a-z, 0-9, _) obrigatorio`, codigo: 'itens_invalidos' });
        if (!nome) throw new ErroConfig(400, { erro: `item ${id}: nome obrigatorio`, codigo: 'itens_invalidos' });
        if (vistos.has(id)) throw new ErroConfig(400, { erro: `item ${id} repetido`, codigo: 'itens_invalidos' });
        vistos.add(id);
        const saida = { id, nome, ativo: x.ativo !== false };
        if (tipo === 'tipos') {
            saida.setor_padrao = typeof x.setor_padrao === 'string' && x.setor_padrao ? x.setor_padrao : null;
            saida.prioridade_padrao = PRIORIDADES.includes(x.prioridade_padrao) ? x.prioridade_padrao : 'normal';
        }
        return saida;
    });
}

function validarSla(valores) {
    if (!valores || typeof valores !== 'object' || Array.isArray(valores)) throw new ErroConfig(400, { erro: 'valores: objeto { critica, alta, normal, baixa } em horas', codigo: 'sla_invalido' });
    const saida = {};
    for (const p of PRIORIDADES) {
        const h = valores[p];
        if (!(Number.isInteger(h) && h >= 1 && h <= 24 * 60)) throw new ErroConfig(400, { erro: `${p}: horas inteiras de 1 a 1440`, codigo: 'sla_invalido' });
        saida[p] = h;
    }
    return saida;
}

/**
 * Grava a lista do tipo (substitui), com `versao` (409 se alguem gravou antes).
 * Item que existia e nao veio = 409 `item_removido`: tirar e `ativo:false`.
 */
async function atualizar(db, tipo, corpo, ator, agoraISO = new Date().toISOString()) {
    if (!TIPOS.includes(tipo)) throw new ErroConfig(404, { erro: 'Cadastro desconhecido', codigo: 'tipo_desconhecido' });
    const versao = corpo?.versao;
    if (!(Number.isInteger(versao) && versao >= 0)) throw new ErroConfig(400, { erro: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
    const novo = tipo === 'sla' ? validarSla(corpo?.valores) : validarItens(tipo, corpo?.itens);
    const ref = db.collection(COLECAO).doc(tipo);
    const r = await db.runTransaction(async (tx) => {
        const d = await tx.get(ref);
        const atual = d.exists ? d.data() || {} : {};
        const versaoAtual = Number(atual.versao ?? 0);
        if (versao !== versaoAtual) throw new ErroConfig(409, { erro: 'Alguem mudou este cadastro agora. Recarregue e confira.', codigo: 'versao', atual: { versao: versaoAtual } });
        // Revisao do PR #85, item 6: setor_padrao de tipo ativo tem que ser setor
        // ativo, e setor usado como padrao de tipo ativo nao se desativa.
        if (tipo === 'tipos' || tipo === 'setores') {
            const outro = tipo === 'tipos' ? 'setores' : 'tipos';
            const o = await tx.get(db.collection(COLECAO).doc(outro));
            const lista = o.exists && Array.isArray(o.data()?.itens) ? o.data().itens : SEMENTE[outro];
            if (tipo === 'tipos') {
                const ativos = new Set(lista.filter((x) => x.ativo !== false).map((x) => x.id));
                const ruins = novo.filter((x) => x.ativo && x.setor_padrao !== null && !ativos.has(x.setor_padrao)).map((x) => x.id);
                if (ruins.length) throw new ErroConfig(400, { erro: 'setor_padrao tem que ser um setor ativo', codigo: 'setor_padrao_invalido', itens: ruins });
            } else {
                const inativos = new Set(novo.filter((x) => !x.ativo).map((x) => x.id));
                const emUso = lista.filter((x) => x.ativo !== false && inativos.has(x.setor_padrao)).map((x) => x.id);
                if (emUso.length) throw new ErroConfig(409, { erro: 'Setor e o padrao de tipos ativos: troque o setor desses tipos antes.', codigo: 'setor_em_uso', tipos: emUso });
            }
        }
        if (tipo !== 'sla') {
            const antes = Array.isArray(atual.itens) ? atual.itens : SEMENTE[tipo];
            const ids = new Set(novo.map((x) => x.id));
            const sumiu = antes.filter((x) => !ids.has(x.id)).map((x) => x.id);
            if (sumiu.length) throw new ErroConfig(409, { erro: 'Item nao se apaga (o historico le o nome): marque ativo:false.', codigo: 'item_removido', itens: sumiu });
        }
        const gravar = {
            ...(tipo === 'sla' ? { valores: novo } : { itens: novo }),
            versao: versaoAtual + 1, atualizado_em: agoraISO, atualizado_por: ator?.id ?? null,
        };
        tx.set(ref, gravar);
        return gravar;
    });
    cache.delete(tipo);
    return { ok: true, tipo, versao: r.versao, ...(tipo === 'sla' ? { valores: r.valores } : { itens: r.itens }) };
}

/** Corpo que vai para a auditoria (so o que e do cadastro). */
function corpoParaAuditoria(tipo, b = {}) {
    // Revisao do PR #85, item 7: so as 4 prioridades, e so numero.
    if (tipo === 'sla') {
        const v = b.valores && typeof b.valores === 'object' && !Array.isArray(b.valores) ? b.valores : {};
        const valores = {};
        for (const p of PRIORIDADES) valores[p] = typeof v[p] === 'number' && Number.isFinite(v[p]) ? v[p] : null;
        return { versao: Number.isInteger(b.versao) ? b.versao : null, valores };
    }
    const itens = Array.isArray(b.itens) ? b.itens.slice(0, 100).map((x) => ({
        id: typeof x?.id === 'string' ? x.id.slice(0, 40) : null,
        nome: typeof x?.nome === 'string' ? x.nome.slice(0, 80) : null,
        ativo: x?.ativo !== false,
    })) : null;
    return { versao: b.versao ?? null, itens };
}

const _limparCache = () => { cache = new Map(); };

module.exports = {
    COLECAO, PRIORIDADES, SLA_PADRAO, SEMENTE, TIPOS, TIPOS_LISTA, ErroConfig,
    ler, lerTudo, atualizar, corpoParaAuditoria, _limparCache,
};
