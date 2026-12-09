// services/oltHuawei/allowlist.js
// =====================================================
// Allowlist RIGIDA de comandos da OLT. So leitura: todo padrao comeca com
// "display ". A OLT atende 4 POPs; um comando de escrita errado derruba cliente
// de terceiro. Por isso a regra e "so passa o que esta aqui", nunca "bloqueia
// o que parece perigoso" (lista negra sempre esquece um comando).
//
// Cada padrao e ancorado (^...$) e usa classes de caracteres fechadas: nada de
// `.*`, entao nao ha como encaixar um segundo comando no mesmo texto.
// =====================================================
'use strict';

const N = '[0-9]{1,3}';               // frame, slot, pon, ont-id
const FSP = `${N}[ /]${N}[ /]${N}`;   // "0 1 0" ou "0/1/0"
const SERIAL = '[0-9A-Fa-f]{16}';

// Modo privilegiado (`MA5680T#`).
const COMANDOS_PERMITIDOS = Object.freeze([
    /^display version$/,
    /^display board [0-9]{1,2}$/,
    /^display ont autofind all$/,
    new RegExp(`^display ont info ${FSP} all$`),
    new RegExp(`^display ont info ${FSP} ${N}$`),
    new RegExp(`^display ont info by-sn ${SERIAL}$`),
    new RegExp(`^display ont version ${FSP} ${N}$`),
    /^display alarm active all$/,
    new RegExp(`^display alarm active alarmparameter ${FSP}$`),
]);

// Estes so existem DENTRO de `interface gpon F/S` (no modo privilegiado a OLT
// responde "Unknown command"). O operador entra e sai da interface sozinho; aqui
// o primeiro numero e a PON e o segundo e o ont-id (ou "all").
const COMANDOS_PERMITIDOS_NA_INTERFACE = Object.freeze([
    new RegExp(`^display ont optical-info ${N} all$`),
    new RegExp(`^display ont optical-info ${N} ${N}$`),
    new RegExp(`^display ont register-info ${N} ${N}$`),
]);

const MAX_TAMANHO = 120;

class ErroOlt extends Error {
    constructor(codigo, mensagem) {
        super(mensagem || codigo);
        this.name = 'ErroOlt';
        this.codigo = codigo;
    }
}

// Normaliza so espacos repetidos nas pontas/meio; qualquer outro caractere
// estranho (quebra de linha, ;, |, &, controle) fica e reprova no padrao.
function normalizar(cmd) {
    return String(cmd == null ? '' : cmd).trim().replace(/ {2,}/g, ' ');
}

function casa(lista, cmd) {
    const c = normalizar(cmd);
    if (!c || c.length > MAX_TAMANHO) return false;
    if (!c.startsWith('display ')) return false;
    return lista.some((re) => re.test(c));
}

const comandoPermitido = (cmd) => casa(COMANDOS_PERMITIDOS, cmd);
const comandoPermitidoNaInterface = (cmd) => casa(COMANDOS_PERMITIDOS_NA_INTERFACE, cmd);

function exigir(lista, cmd) {
    if (!casa(lista, cmd)) {
        throw new ErroOlt('comando_recusado', 'Comando fora da allowlist de leitura da OLT');
    }
    return normalizar(cmd);
}

// Lancam ErroOlt('comando_recusado') ou devolvem o comando normalizado.
const exigirPermitido = (cmd) => exigir(COMANDOS_PERMITIDOS, cmd);
const exigirPermitidoNaInterface = (cmd) => exigir(COMANDOS_PERMITIDOS_NA_INTERFACE, cmd);

module.exports = {
    COMANDOS_PERMITIDOS,
    COMANDOS_PERMITIDOS_NA_INTERFACE,
    comandoPermitido,
    comandoPermitidoNaInterface,
    exigirPermitido,
    exigirPermitidoNaInterface,
    normalizar,
    ErroOlt,
};
