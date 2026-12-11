// services/dataPromessa.js
// Leitura de `data_promessa` — modulo PURO (sem Firebase nem banco). Era parte
// do promessaService.js, que segue reexportando estas funcoes; saiu daqui para
// quem so le a data (ferramentas da IA) nao puxar database/funcoes-firebase.
// A explicacao dos tres formatos do campo esta no topo do promessaService.js.
'use strict';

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

module.exports = { normalizarDataPromessa, hojeBRT, estaVencida };
