// services/cadastro/valores.js
// =====================================================
// Fatia A4 do plano .specs/planos/cliente-e-contrato.md: o DINHEIRO do contrato,
// em regra pura (sem I/O). Quem grava e o bloco de dinheiro da edicao
// (services/cadastro/edicao.js); quem le por competencia, no futuro, e o
// faturamento (fase L).
//
//   valor de tabela       `valor_centavos` (o preco do plano quando o contrato
//                         nasceu ou foi reajustado; preco novo de plano NAO muda
//                         contrato existente — decisao 4 do dono)
//   valor diferenciado    `valor_diferenciado_centavos` (preco negociado; null =
//                         vale o de tabela)
//   ajustes               [{ id, tipo: desconto|acrescimo, valor_centavos,
//                         inicio: AAAA-MM, fim: AAAA-MM|null, motivo }]
//                         sem fim = fixo; com fim = temporario
//   isencao               { percentual 1..100, motivo, inicio, fim } | null
//
// Valor efetivo da competencia = (diferenciado ?? tabela) + acrescimos -
// descontos vigentes (piso 0) - isencao vigente (percentual, arredondado).
// =====================================================
'use strict';

const { getCicloAtual } = require('../statusService');

const COMPETENCIA_OK = /^\d{4}-(0[1-9]|1[0-2])$/;
const TIPOS_AJUSTE = ['desconto', 'acrescimo'];
const VALOR_MAX = 10000000;          // R$ 100.000,00: teto de sanidade
const MAX_AJUSTES = 20;              // vigentes + futuros (os encerrados vao para ajustes_historico)
const MAX_HISTORICO = 60;            // ajustes/isencoes encerrados guardados no doc
const MAX_AJUSTES_POR_PEDIDO = 5;
const ISENCAO_MAX_COMPETENCIAS = 24; // "Para o dono confirmar", item 3
const HORIZONTE = 12;                // meses olhados para saber se o valor varia

const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** 'MM-AAAA' (docId do ciclo) ou 'MM/AAAA' -> 'AAAA-MM'. */
function competenciaDoCiclo(docId) {
    const m = String(docId ?? '').match(/^(\d{2})[-/](\d{4})$/);
    return m ? `${m[2]}-${m[1]}` : null;
}

/** Competencia atual do contrato: o ciclo de cobranca do dia de vencimento dele. */
function competenciaAtual(contrato, agoraMs = Date.now()) {
    const dia = parseInt(contrato?.vencimento_dia, 10) || 10;
    return competenciaDoCiclo(getCicloAtual(dia, new Date(agoraMs)).docId);
}

function somarCompetencia(comp, meses) {
    const [a, m] = comp.split('-').map(Number);
    const t = a * 12 + (m - 1) + meses;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

const vigente = (x, comp) => Boolean(x) && (!x.inicio || x.inicio <= comp) && (!x.fim || x.fim >= comp);

/** Valor de partida do contrato (diferenciado, senao tabela). null = sem valor. */
function valorBase(c) {
    if (Number.isInteger(c?.valor_diferenciado_centavos) && c.valor_diferenciado_centavos > 0) return c.valor_diferenciado_centavos;
    return Number.isInteger(c?.valor_centavos) && c.valor_centavos > 0 ? c.valor_centavos : null;
}

/**
 * Valor do contrato numa competencia (AAAA-MM). Devolve o detalhe para a tela e
 * para o item "Aplicar no SGP".
 */
const lista = (v) => (Array.isArray(v) ? v : []);
/** Todos os ajustes (vigentes, futuros e o historico dos encerrados). */
const todosAjustes = (c) => [...lista(c?.ajustes), ...lista(c?.ajustes_historico)];
/** Isencao vigente na competencia: a atual ou uma do historico (competencia passada). */
const isencaoEm = (c, comp) => [c?.isencao, ...lista(c?.isencoes_historico)].find((x) => ehObj(x) && vigente(x, comp)) || null;

function valorDoContrato(c, comp) {
    const base = valorBase(c);
    const ajustes = todosAjustes(c).filter((a) => vigente(a, comp));
    const isencao = isencaoEm(c, comp);
    const saida = {
        competencia: comp,
        tabela_centavos: Number.isInteger(c?.valor_centavos) ? c.valor_centavos : null,
        diferenciado_centavos: Number.isInteger(c?.valor_diferenciado_centavos) ? c.valor_diferenciado_centavos : null,
        base_centavos: base,
        ajustes: ajustes.map((a) => ({ id: a.id, tipo: a.tipo, valor_centavos: a.valor_centavos, fim: a.fim ?? null })),
        isencao_percentual: isencao ? isencao.percentual : 0,
        efetivo_centavos: null,
    };
    if (base === null) return saida;
    let v = base;
    for (const a of ajustes) v += a.tipo === 'acrescimo' ? a.valor_centavos : -a.valor_centavos;
    v = Math.max(v, 0);
    if (isencao) v -= Math.round((v * isencao.percentual) / 100);
    saida.efetivo_centavos = Math.max(v, 0);
    return saida;
}

/**
 * Proxima competencia (depois de `comp`) em que o valor pode mudar: inicio de
 * ajuste/isencao futuro, ou o mes seguinte ao fim de um vigente. null = nenhuma.
 * E o `valores_recalcular_em` do contrato (o timer diario reprojeta a lista).
 */
function proximaMudanca(c, comp) {
    const marcos = [];
    for (const x of [...lista(c?.ajustes), ...(ehObj(c?.isencao) ? [c.isencao] : [])]) {
        if (x.inicio && x.inicio > comp) marcos.push(x.inicio);
        if (x.fim && x.fim >= comp) marcos.push(somarCompetencia(x.fim, 1));
    }
    const depois = marcos.filter((m) => m > comp).sort();
    return depois[0] || null;
}

/** Competencias de uma isencao TOTAL (100%) de `desde` em diante (no maximo 24). */
function competenciasIsentas(isencao, desde) {
    if (!ehObj(isencao) || isencao.percentual !== 100 || !isencao.fim) return [];
    const saida = [];
    let k = isencao.inicio && isencao.inicio > desde ? isencao.inicio : desde;
    while (k <= isencao.fim && saida.length < ISENCAO_MAX_COMPETENCIAS) { saida.push(k); k = somarCompetencia(k, 1); }
    return saida;
}

/** Proximo marco (inicio ou fim+1) de uma isencao TOTAL depois de `comp`; null = nenhum. */
function proximoMarcoIsencao(isencao, comp) {
    if (!ehObj(isencao) || isencao.percentual !== 100) return null;
    const m = [isencao.inicio, isencao.fim ? somarCompetencia(isencao.fim, 1) : null].filter((x) => x && x > comp).sort();
    return m[0] || null;
}

/** Data de vencimento (AAAA-MM-DD) da competencia para o dia (ultimo dia do mes se nao existe). */
function vencimentoDaCompetencia(comp, dia) {
    const [a, m] = comp.split('-').map(Number);
    const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
    return `${comp}-${String(Math.min(parseInt(dia, 10) || 10, ultimo)).padStart(2, '0')}`;
}

/** 'AAAA-MM' -> 'MM-AAAA' (docId do historico_pagamentos). */
const docIdDaCompetencia = (comp) => `${comp.slice(5, 7)}-${comp.slice(0, 4)}`;

/** Efetivo dos proximos HORIZONTE meses a partir de `comp` (inclusive). */
function serie(c, comp, meses = HORIZONTE) {
    return Array.from({ length: meses }, (_, i) => {
        const k = somarCompetencia(comp, i);
        return { competencia: k, efetivo_centavos: valorDoContrato(c, k).efetivo_centavos };
    });
}

/** O valor e o mesmo em todo o horizonte? (carne Efi tem valor unico). */
function valorConstante(c, comp) {
    const s = serie(c, comp);
    return s.every((x) => x.efetivo_centavos === s[0].efetivo_centavos);
}

const reais = (centavos) => (Number.isInteger(centavos) ? `R$ ${(centavos / 100).toFixed(2).replace('.', ',')}` : '—');

/** Texto do detalhe para o item "Aplicar no SGP" e para a tela. */
function descreverValores(c, comp) {
    const v = valorDoContrato(c, comp);
    const partes = [`valor mensal ${reais(v.efetivo_centavos)} em ${comp}`];
    if (v.diferenciado_centavos) partes.push(`valor diferenciado ${reais(v.diferenciado_centavos)} (tabela ${reais(v.tabela_centavos)})`);
    for (const a of (Array.isArray(c?.ajustes) ? c.ajustes : []).filter((x) => !x.fim || x.fim >= comp)) {
        partes.push(`${a.tipo} ${reais(a.valor_centavos)} de ${a.inicio}${a.fim ? ` ate ${a.fim}` : ' (fixo)'}`);
    }
    if (ehObj(c?.isencao) && (!c.isencao.fim || c.isencao.fim >= comp)) partes.push(`isencao ${c.isencao.percentual}% de ${c.isencao.inicio} ate ${c.isencao.fim}`);
    return partes.join('; ');
}

// ── leitura do corpo (puros: a auditoria usa os mesmos) ──

function competenciaOpc(v, campo, erros, { obrigatoria = false } = {}) {
    if (v === undefined || v === null || v === '') {
        if (obrigatoria) erros.push({ campo, mensagem: `${campo} (AAAA-MM) obrigatorio` });
        return null;
    }
    if (typeof v !== 'string' || !COMPETENCIA_OK.test(v)) { erros.push({ campo, mensagem: `${campo}: AAAA-MM` }); return null; }
    return v;
}

function motivoOk(v, campo, erros) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (t.length < 3 || t.length > 200) { erros.push({ campo, mensagem: `${campo}: 3 a 200 caracteres` }); return null; }
    return t;
}

const valorOk = (v) => Number.isInteger(v) && v > 0 && v <= VALOR_MAX;

/** Ajustes novos do corpo. Devolve a lista normalizada (sem id; o id nasce na gravacao). */
function lerAjustes(v, erros) {
    if (!Array.isArray(v)) { erros.push({ campo: 'ajustes_adicionar', mensagem: 'lista de ajustes' }); return []; }
    if (!v.length || v.length > MAX_AJUSTES_POR_PEDIDO) erros.push({ campo: 'ajustes_adicionar', mensagem: `1 a ${MAX_AJUSTES_POR_PEDIDO} ajustes por vez` });
    return v.slice(0, MAX_AJUSTES_POR_PEDIDO).map((a, i) => {
        const p = `ajustes_adicionar.${i}`;
        if (!ehObj(a)) { erros.push({ campo: p, mensagem: 'ajuste deve ser um objeto' }); return null; }
        for (const k of Object.keys(a)) if (!['tipo', 'valor_centavos', 'inicio', 'fim', 'motivo'].includes(k)) erros.push({ campo: `${p}.${k}`, mensagem: 'campo desconhecido' });
        if (!TIPOS_AJUSTE.includes(a.tipo)) erros.push({ campo: `${p}.tipo`, mensagem: `tipo: ${TIPOS_AJUSTE.join('|')}` });
        if (!valorOk(a.valor_centavos)) erros.push({ campo: `${p}.valor_centavos`, mensagem: 'valor_centavos: inteiro > 0' });
        const inicio = competenciaOpc(a.inicio, `${p}.inicio`, erros);
        const fim = competenciaOpc(a.fim, `${p}.fim`, erros);
        if (inicio && fim && fim < inicio) erros.push({ campo: `${p}.fim`, mensagem: 'fim antes do inicio' });
        const motivo = motivoOk(a.motivo, `${p}.motivo`, erros);
        return { tipo: a.tipo, valor_centavos: a.valor_centavos, inicio, fim, motivo };
    }).filter(Boolean);
}

function lerIds(v, erros) {
    if (!Array.isArray(v) || !v.length || v.length > MAX_AJUSTES) { erros.push({ campo: 'ajustes_remover', mensagem: `lista de 1 a ${MAX_AJUSTES} ids` }); return []; }
    const ids = v.map((x) => (typeof x === 'string' ? x.trim() : ''));
    if (ids.some((x) => !/^[A-Za-z0-9_.-]{1,40}$/.test(x))) erros.push({ campo: 'ajustes_remover', mensagem: 'id de ajuste invalido' });
    return [...new Set(ids)];
}

function lerIsencao(v, erros) {
    if (v === null) return null;
    if (!ehObj(v)) { erros.push({ campo: 'isencao', mensagem: 'isencao: { percentual, motivo, inicio?, fim } ou null' }); return undefined; }
    for (const k of Object.keys(v)) if (!['percentual', 'motivo', 'inicio', 'fim'].includes(k)) erros.push({ campo: `isencao.${k}`, mensagem: 'campo desconhecido' });
    if (!Number.isInteger(v.percentual) || v.percentual < 1 || v.percentual > 100) erros.push({ campo: 'isencao.percentual', mensagem: 'percentual: inteiro de 1 a 100 (100 = isencao total)' });
    const inicio = competenciaOpc(v.inicio, 'isencao.inicio', erros);
    const fim = competenciaOpc(v.fim, 'isencao.fim', erros, { obrigatoria: true });
    if (inicio && fim && fim < inicio) erros.push({ campo: 'isencao.fim', mensagem: 'fim antes do inicio' });
    const motivo = motivoOk(v.motivo, 'isencao.motivo', erros);
    return { percentual: v.percentual, motivo, inicio, fim };
}

/**
 * Aplica no contrato atual os pedidos de ajuste/isencao, na competencia atual:
 * sem retroativo (inicio >= atual; vazio = atual); remover ENCERRA o que ja
 * valeu (fim = competencia anterior) e apaga so o que nunca valeu. O que
 * terminou vai para `ajustes_historico` / `isencoes_historico` (o calculo de
 * competencia passada continua certo) e nao conta no limite. Devolve
 * { ajustes, ajustes_historico, isencao, isencoes_historico, erros } —
 * undefined = nao mexe. `novoId(i)` da o id de cada ajuste novo.
 */
function aplicarPedidos(atual, pedido, comp, novoId, { compIsencao = comp, inicioIsencao = null } = {}) {
    const erros = [];
    const anterior = somarCompetencia(comp, -1);
    const saida = { erros };
    if (pedido.ajustes_remover || pedido.ajustes_adicionar) {
        let ajustes = lista(atual?.ajustes).map((a) => ({ ...a }));
        for (const id of pedido.ajustes_remover || []) {
            const i = ajustes.findIndex((a) => a.id === id);
            if (i < 0) {
                const noHist = lista(atual?.ajustes_historico).some((a) => a.id === id);
                erros.push(noHist
                    ? { campo: 'ajustes_remover', mensagem: `ajuste ${id} ja terminou`, codigo: 'ajuste_encerrado' }
                    : { campo: 'ajustes_remover', mensagem: `ajuste ${id} nao existe`, codigo: 'ajuste_inexistente' });
                continue;
            }
            const a = ajustes[i];
            if (a.fim && a.fim < comp) { erros.push({ campo: 'ajustes_remover', mensagem: `ajuste ${id} ja terminou em ${a.fim}`, codigo: 'ajuste_encerrado' }); continue; }
            if (!a.inicio || a.inicio < comp) ajustes[i] = { ...a, fim: anterior, encerrado: true };
            else ajustes.splice(i, 1);
        }
        (pedido.ajustes_adicionar || []).forEach((a, i) => {
            const inicio = a.inicio || comp;
            if (inicio < comp) { erros.push({ campo: `ajustes_adicionar.${i}.inicio`, mensagem: `sem retroativo: inicio a partir de ${comp}`, codigo: 'retroativo' }); return; }
            if (a.fim && a.fim < inicio) { erros.push({ campo: `ajustes_adicionar.${i}.fim`, mensagem: 'fim antes do inicio' }); return; }
            ajustes.push({ id: novoId(i), tipo: a.tipo, valor_centavos: a.valor_centavos, inicio, fim: a.fim || null, motivo: a.motivo });
        });
        // Revisao do PR #81, item 8: encerrado sai da lista ativa (nao conta no limite).
        const encerrados = ajustes.filter((a) => a.fim && a.fim < comp);
        if (encerrados.length) {
            ajustes = ajustes.filter((a) => !(a.fim && a.fim < comp));
            saida.ajustes_historico = [...lista(atual?.ajustes_historico), ...encerrados].slice(-MAX_HISTORICO);
        }
        if (ajustes.length > MAX_AJUSTES) erros.push({ campo: 'ajustes_adicionar', mensagem: `no maximo ${MAX_AJUSTES} ajustes vigentes ou futuros no contrato` });
        saida.ajustes = ajustes;
    }
    if (pedido.isencao !== undefined) {
        // Revisao 2 do PR #81, itens 2 e 6: a isencao anda pelo ciclo da LISTA de
        // cobranca (o que o bot usa): `compIsencao` = ciclo de status da lista e
        // `inicioIsencao` = o proximo mes em aberto (padrao do inicio).
        const ref = compIsencao;
        const antes = somarCompetencia(ref, -1);
        const at = ehObj(atual?.isencao) ? atual.isencao : null;
        // Revisao do PR #81, item 9: isencao que ja valeu vai para o historico.
        const arquivar = (x) => { saida.isencoes_historico = [...lista(atual?.isencoes_historico), x].slice(-MAX_HISTORICO); };
        const jaValeu = at && (!at.inicio || at.inicio < ref);
        const terminou = at && at.fim && at.fim < ref;
        if (pedido.isencao === null) {
            if (!at) erros.push({ campo: 'isencao', mensagem: 'o contrato nao tem isencao', codigo: 'isencao_inexistente' });
            else {
                if (terminou) arquivar(at);
                else if (jaValeu) arquivar({ ...at, fim: antes, encerrada: true });
                saida.isencao = null;
            }
        } else {
            const inicio = pedido.isencao.inicio || inicioIsencao || ref;
            if (inicio < ref) erros.push({ campo: 'isencao.inicio', mensagem: `sem retroativo: inicio a partir de ${ref}`, codigo: 'retroativo' });
            else if (pedido.isencao.fim < inicio) erros.push({ campo: 'isencao.fim', mensagem: 'fim antes do inicio' });
            else if (somarCompetencia(inicio, ISENCAO_MAX_COMPETENCIAS - 1) < pedido.isencao.fim) erros.push({ campo: 'isencao.fim', mensagem: `isencao de no maximo ${ISENCAO_MAX_COMPETENCIAS} competencias` });
            else {
                if (terminou) arquivar(at);
                else if (jaValeu) arquivar({ ...at, fim: antes, substituida: true });
                saida.isencao = { ...pedido.isencao, inicio };
            }
        }
    }
    return saida;
}

module.exports = {
    valorDoContrato, valorBase, valorConstante, serie, competenciaAtual, proximaMudanca, competenciasIsentas, docIdDaCompetencia, proximoMarcoIsencao, vencimentoDaCompetencia, competenciaDoCiclo, somarCompetencia,
    descreverValores, reais, lerAjustes, lerIds, lerIsencao, aplicarPedidos, motivoOk, valorOk,
    TIPOS_AJUSTE, MAX_AJUSTES, MAX_HISTORICO, MAX_AJUSTES_POR_PEDIDO, ISENCAO_MAX_COMPETENCIAS, VALOR_MAX, COMPETENCIA_OK,
};
