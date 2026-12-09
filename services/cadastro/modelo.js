// services/cadastro/modelo.js
// =====================================================
// Cadastro proprio (fatia A1 do plano .specs/planos/cliente-e-contrato.md):
// colecoes, status do contrato e a maquina de estados, motivos, e as DUAS
// autoridades — que sao conceitos separados (decisao 1 do dono, 06/12/2026):
//
//   autoridade_registro (por contrato, pelo POP): quem manda no CADASTRO.
//     'nosso' = POP que ja trabalha so no nosso painel (POP JME). Mudanca feita
//               no SGP aparece como divergencia; nunca sobrescreve calada.
//     'sgp'   = POP de socio que segue no SGP. O nosso registro e atualizado
//               pela copia `sgp_*` (a importacao roda de novo).
//
//   autoridade_rede (por servico, pelo NAS): quem manda na CONEXAO.
//     'nosso' = NAS `estado_migracao:'nosso'`, ou `'espelho'` com servico que
//               nasceu no nosso painel. Senao 'sgp' (todos hoje). Sempre
//               CALCULADA no servidor, nunca vem do painel.
// =====================================================
'use strict';

const COLECOES = {
    clientes: 'cad_clientes',
    contratos: 'cad_contratos',
    servicos: 'cad_servicos',
    motivos: 'cad_motivos',
    nas: 'rede_nas',
    pendenciasSgp: 'pendencias_sgp',
    recolhimentos: 'cad_recolhimentos',
    // Fatia A2: reserva do login PPPoE nascido no painel (id = login). E o que
    // garante login unico entre dois cadastros simultaneos (transacao).
    logins: 'cad_logins',
    // Fatia A2: reserva do CPF/CNPJ do cliente nascido no painel (id = digitos).
    // Consulta nao trava "ausencia" na transacao; doc lido trava.
    documentos: 'cad_documentos',
    // Dias de vencimento oferecidos (doc por dia; vazio = VENCIMENTOS_PADRAO).
    vencimentos: 'cad_vencimentos',
    // Lista de cobranca (~70): continua igual. O contrato aponta para o doc dela.
    cobranca: 'clientes',
    // Fatia A3: uma edicao por bloco (chave de idempotencia + antes/depois campo a campo).
    edicoes: 'cad_edicoes',
    // Fatia A4: um reajuste em lote (chave de idempotencia + relatorio).
    reajustes: 'cad_reajustes',
    // Fatia A5: lista negra de cadastro (id = CPF/CNPJ normalizado), equipamento em
    // comodato por contrato e os modelos de fidelidade oferecidos no wizard.
    listaNegra: 'cad_lista_negra',
    comodato: 'cad_comodato',
    fidelidades: 'cad_fidelidades',
};

// Fatia A3: anotacoes (append-only) do cliente, subcolecao de cad_clientes/<id>.
const SUB_ANOTACOES = 'anotacoes';

// Fatia A3 (catalogo CLI-016): contato com tipo e os avisos que cada um recebe.
// Celular/WhatsApp viram `contatos.celulares`; os outros telefones, `contatos.telefones`.
const TIPOS_CONTATO = ['celular', 'whatsapp', 'fixo', 'comercial', 'recado', 'email', 'outro'];
const TIPOS_CELULAR = ['celular', 'whatsapp'];
const AVISOS_CONTATO = ['cobranca', 'os', 'pagamento', 'fidelidade'];

/**
 * Lista de contatos do cliente. Editada na A3 = `contatos_lista`. Antes disso a
 * lista e DERIVADA do que existe (`contatos` do painel + `contatos_sgp` da
 * importacao): celular recebe todos os avisos, fixo so OS, e-mail so pagamento.
 */
function contatosLista(cliente) {
    if (Array.isArray(cliente?.contatos_lista)) return { lista: cliente.contatos_lista, derivada: false };
    const a = cliente?.contatos || {};
    const b = cliente?.contatos_sgp || {};
    const lista = (v) => (Array.isArray(v) ? v : []);
    const junta = (k, f) => [...new Set([...lista(a[k]), ...lista(b[k])].map(f).filter(Boolean))];
    const dig = (t) => String(t ?? '').replace(/\D/g, '');
    const saida = [
        ...junta('celulares', dig).map((valor) => ({ tipo: 'celular', valor, nome: null, avisos: [...AVISOS_CONTATO] })),
        ...junta('telefones', dig).map((valor) => ({ tipo: 'fixo', valor, nome: null, avisos: ['os'] })),
        ...junta('emails', (e) => String(e ?? '').trim().toLowerCase()).map((valor) => ({ tipo: 'email', valor, nome: null, avisos: ['pagamento'] })),
    ];
    return { lista: saida, derivada: true };
}

// Sonda D0 (06/12): o SGP oferece 10, 20 e 30.
const VENCIMENTOS_PADRAO = [10, 20, 30];
const FORMAS_COBRANCA = ['boleto_pix', 'pix', 'boleto', 'dinheiro'];
const SUB_HISTORICO = 'status_hist';

// Os 7 status do SGP, com o codigo que a rota `ura/contrato/status/edit` usa.
const CODIGO_SGP = { ativo: 1, inativo: 2, cancelado: 3, suspenso: 4, inviavel: 5, novo: 6, reduzido: 7 };
const STATUS = Object.keys(CODIGO_SGP);
const DO_CODIGO = Object.fromEntries(Object.entries(CODIGO_SGP).map(([k, v]) => [String(v), k]));

// Maquina de estados (plano 2.1). Cancelado nao volta: reabrir e contrato novo.
const TRANSICOES = {
    novo: ['ativo', 'inviavel', 'inativo', 'cancelado'],
    ativo: ['reduzido', 'suspenso', 'inativo', 'cancelado'],
    reduzido: ['ativo', 'suspenso', 'inativo', 'cancelado'],
    suspenso: ['ativo', 'inativo', 'cancelado'],
    inativo: ['ativo', 'cancelado'],
    inviavel: ['inativo', 'cancelado'],
    cancelado: [],
};

// Efeito na lista de cobranca (plano 2.2). Os valores sao status que o
// `foraDoCiclo` ja conhece ('bloqueado'/'cancelado'); 'recalcular' = volta pelo
// ciclo (pago/pendente/promessa), nunca forcando 'pago'. null = nao muda.
const EFEITO_COBRANCA = {
    suspenso: 'bloqueado',
    inativo: 'cancelado',
    inviavel: 'cancelado',
    cancelado: 'cancelado',
    ativo: 'recalcular',
    reduzido: null,
    novo: null,
};

// Ponte minima com o SGP (plano 2.4): so o urgente.
const PONTE_STATUS = ['suspenso', 'ativo', 'cancelado'];

// A sonda D0 (06/12) mostrou que o SGP nao tem motivo cadastrado: a lista e nossa.
// `para`: status em que o motivo faz sentido (vazio = qualquer).
const MOTIVOS_PADRAO = [
    { id: 'inadimplencia', descricao: 'Inadimplência', para: ['suspenso', 'reduzido', 'inativo', 'cancelado'] },
    { id: 'pagamento_confirmado', descricao: 'Pagamento confirmado', para: ['ativo'] },
    { id: 'promessa_pagamento', descricao: 'Promessa de pagamento (liberação por confiança)', para: ['ativo'] },
    { id: 'instalacao_concluida', descricao: 'Instalação concluída', para: ['ativo'] },
    { id: 'pedido_cliente', descricao: 'Pedido do cliente', para: [] },
    { id: 'mudanca_endereco', descricao: 'Mudança de endereço sem viabilidade', para: ['inativo', 'cancelado'] },
    { id: 'troca_provedor', descricao: 'Trocou de provedor', para: ['cancelado', 'inativo'] },
    { id: 'insatisfacao', descricao: 'Insatisfação com o serviço', para: ['cancelado', 'inativo'] },
    { id: 'sem_viabilidade', descricao: 'Inviabilidade técnica', para: ['inviavel', 'cancelado'] },
    { id: 'obito', descricao: 'Óbito do titular', para: ['cancelado'] },
    { id: 'fraude', descricao: 'Fraude ou uso indevido', para: ['suspenso', 'cancelado'] },
    { id: 'erro_cadastro', descricao: 'Erro de cadastro', para: [] },
    { id: 'outro', descricao: 'Outro (descrever na observação)', para: [] },
];

const semAcento = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/** Status do SGP (texto "Ativo", "Suspenso"... ou codigo 1..7) -> nosso. Desconhecido = null. */
function statusDoSgp(valor) {
    if (valor === undefined || valor === null || valor === '') return null;
    const s = semAcento(valor);
    if (DO_CODIGO[s]) return DO_CODIGO[s];
    if (s.includes('reduz')) return 'reduzido';
    if (s.startsWith('ativ')) return 'ativo';
    if (s.startsWith('suspen')) return 'suspenso';
    if (s.startsWith('cancel')) return 'cancelado';
    if (s.startsWith('inativ')) return 'inativo';
    if (s.startsWith('inviab')) return 'inviavel';
    if (s.startsWith('novo')) return 'novo';
    return null;
}

function podeTransitar(de, para) {
    return Boolean(TRANSICOES[de]) && TRANSICOES[de].includes(para);
}

// ── flags ──
const cadastroLigado = () => process.env.CADASTRO_PROPRIO_ENABLED === 'true';
const ponteLigada = () => process.env.PONTE_SGP_STATUS === 'true';

// ── autoridades ──

/** POPs cujo cadastro e nosso. Padrao '1' = JME-PE na copia (sgp_pops/1). */
function popsRegistroNosso() {
    const bruto = process.env.CADASTRO_POPS_NOSSOS ?? '1';
    return new Set(String(bruto).split(',').map((s) => s.trim()).filter(Boolean));
}

function autoridadeRegistro(popId) {
    if (popId === undefined || popId === null || popId === '') return 'sgp';
    return popsRegistroNosso().has(String(popId)) ? 'nosso' : 'sgp';
}

/** Por servico. `nas` = doc de `rede_nas` (ou null: NAS desconhecido = SGP). */
function autoridadeRedeServico(servico, nas) {
    const estado = nas?.estado_migracao || 'sgp';
    if (estado === 'nosso') return 'nosso';
    if (estado === 'espelho' && servico?.origem === 'nosso') return 'nosso';
    return 'sgp';
}

/** Contrato: 'nosso' so com TODOS os servicos 'nosso'. Sem servico = 'sgp'. */
function autoridadeRedeContrato(autoridadesDosServicos = []) {
    if (!autoridadesDosServicos.length) return 'sgp';
    return autoridadesDosServicos.every((a) => a === 'nosso') ? 'nosso' : 'sgp';
}

/**
 * Momento em Brasilia, comparavel como texto: 'AAAA-MM-DD HH:MM:SS' ou so
 * 'AAAA-MM-DD'. Aceita ISO com fuso (Z/+hh:mm: convertido para BRT), o formato do
 * SGP sem fuso ('2026-12-06 14:32:00', ja e hora local), 'AAAA-MM-DD' e
 * 'DD/MM/AAAA[ HH:MM[:SS]]'. Ilegivel = null.
 */
function momentoBrt(v) {
    if (v === undefined || v === null || v === '') return null;
    const t = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}T.*(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(t)) {
        const ms = Date.parse(t);
        if (!Number.isFinite(ms)) return null;
        const b = new Date(ms - 3 * 3600000).toISOString();
        return `${b.slice(0, 10)} ${b.slice(11, 19)}`;
    }
    let m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) return m[4] ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}` : `${m[1]}-${m[2]}-${m[3]}`;
    m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
        const dia = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        return m[4] ? `${dia} ${m[4]}:${m[5]}:${m[6] || '00'}` : dia;
    }
    return null;
}

/**
 * A mudanca do painel e mais nova que a do SGP? Empate = SGP vence (false).
 * Se um dos dois so tem o dia, compara so o dia. Data do SGP ilegivel/ausente =
 * nao da para provar que o SGP e mais novo: o painel fica (true).
 */
function painelMaisNovo(desdePainel, desdeSgp) {
    const p = momentoBrt(desdePainel);
    if (!p) return false;
    const s = momentoBrt(desdeSgp);
    if (!s) return true;
    if (p.length === 10 || s.length === 10) return p.slice(0, 10) > s.slice(0, 10);
    return p > s;
}

const soDigitos = (v) => String(v ?? '').replace(/\D/g, '');
// CNPJ (numerico ou alfanumerico da Receita, valido desde 07/2026): 12 posicoes
// A-Z/0-9 + 2 digitos verificadores; valor de cada caractere = ASCII - 48, mesmos
// pesos do modulo 11 do CNPJ numerico.
function cnpjValido(cnpj) {
    const d = String(cnpj ?? '');
    if (!/^[0-9A-Z]{12}\d{2}$/.test(d) || /^(.)\1{13}$/.test(d)) return false;
    const dv = (n) => {
        const pesos = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
        let soma = 0;
        for (let i = 0; i < n; i++) soma += (d.charCodeAt(i) - 48) * pesos[i];
        const r = soma % 11;
        return r < 2 ? 0 : 11 - r;
    };
    return dv(12) === Number(d[12]) && dv(13) === Number(d[13]);
}

// CPF/CNPJ como chave. Revisao 2 do PR #79, item 3: so digitos com 11 ou 14 =
// os digitos (todo documento numerico de hoje fica com a MESMA chave, inclusive
// "CPF 529.982.247-25" e ':52998224725'); letra so fica se o resultado e um CNPJ
// alfanumerico com digito verificador certo; o resto, so digitos (como antes).
function normalizarDocumento(v) {
    const bruto = String(v ?? '');
    const digitos = bruto.replace(/\D/g, '');
    if (digitos.length === 11 || digitos.length === 14) return digitos;
    const alnum = bruto.toUpperCase().replace(/[^0-9A-Z]/g, '');
    return /[A-Z]/.test(alnum) && cnpjValido(alnum) ? alnum : digitos;
}
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,64}$/;

module.exports = {
    COLECOES, SUB_HISTORICO, SUB_ANOTACOES, TIPOS_CONTATO, TIPOS_CELULAR, AVISOS_CONTATO, contatosLista, VENCIMENTOS_PADRAO, FORMAS_COBRANCA, CODIGO_SGP, STATUS, TRANSICOES, EFEITO_COBRANCA, PONTE_STATUS, MOTIVOS_PADRAO,
    statusDoSgp, podeTransitar, cadastroLigado, ponteLigada,
    popsRegistroNosso, autoridadeRegistro, autoridadeRedeServico, autoridadeRedeContrato,
    semAcento, soDigitos, normalizarDocumento, cnpjValido, ID_SEGURO, momentoBrt, painelMaisNovo,
};
