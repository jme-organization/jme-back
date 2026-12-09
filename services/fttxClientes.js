// services/fttxClientes.js
// =====================================================
// Quem e o cliente por tras de cada ONU.
//
// A ONU traz `login` (o PPPoE) e o SGP indexa cliente por esse mesmo login —
// e a chave que o `sgpSyncService` ja usa porque casa 70 de 70, contra 64 pelo
// CPF. Aqui e a mesma ideia, do outro lado: da ONU pro cliente.
//
// O QUE NAO PODE ACONTECER: mostrar o nome errado. Medido em 07/09/2026:
//   - o SGP tem 5 logins repetidos em pessoas DIFERENTES (ex.: 'lucianaf'), e o
//     `indexarBase` ja marca esses como `{ ambiguo: true }`;
//   - e duas ONUs compartilham login com outra ONU ('josefadasilva', 'martins').
// Nos dois casos o painel diz "login ambiguo", nunca escolhe um nome. Um nome
// errado numa tela de onde se desautoriza cliente e pior que nome nenhum.
//
// Das 414 ONUs: 173 sao PPPoE com login (casam), 87 sao PPPoE sem login e 154
// sao Bridge (nunca tem login). As 241 sem login aparecem na tela do mesmo
// jeito, mostrando serial e PON.
// =====================================================
'use strict';

const sgp = require('./sgpService');

// A base do SGP inteira custa ~9 requisicoes. Dez minutos de validade: nome de
// cliente nao muda de minuto em minuto, e a tela de ONU nao e cadastro.
const CACHE_MS = 10 * 60 * 1000;

let cache = { em: 0, indice: null };

// Montar o indice custa CARO: 24 segundos medidos em producao (9 requisicoes
// paginadas pra trazer os 835 clientes). Ninguem pode esperar isso olhando uma
// tela — e a lista de ONU em si leva 2 segundos. Entao a montagem acontece em
// background, e quem chega antes dela terminar recebe as ONUs sem nome, com o
// estado 'carregando'. O nome aparece no proximo refresh.
let montando = null;

function normalizarLogin(valor) {
    return String(valor || '').toLowerCase().replace(/\s+/g, '');
}

function valido() {
    return Boolean(cache.indice && Date.now() - cache.em < CACHE_MS);
}

// Dispara a montagem se ninguem estiver montando. Nao espera.
function aquecer() {
    if (montando || valido() || !sgp.sgpAtivo()) return montando;

    // Duas armadilhas neste bloco, as duas fatais e as duas silenciosas:
    //
    // 1. Sem `finally`, uma excecao deixaria `montando` apontando pra promessa
    //    morta pra sempre — e o indice nunca mais seria montado, sem erro nenhum
    //    na tela.
    // 2. Quem chama `aquecer()` sem esperar (o caso normal) nao poe `.catch` na
    //    promessa. Uma rejeicao sem tratamento ENCERRA o processo no Node 22.
    //    Ou seja: um erro montando o indice de nomes derrubaria o bot inteiro.
    //
    // Por isso o erro morre aqui, virando log e indice velho.
    montando = (async () => {
        const comecou = Date.now();
        try {
            const base = await sgp.baixarBaseClientes();
            if (base) {
                cache = { em: Date.now(), indice: sgp.indexarBase(base) };
                console.log(`👥 FTTX: indice de clientes montado em ${((Date.now() - comecou) / 1000).toFixed(1)}s`);
            }
            // SGP fora do ar: fica com o indice velho, que e melhor que nenhum.
        } catch (e) {
            console.error('⚠️ FTTX: falhou ao montar o indice de clientes:', e?.message || e);
        } finally {
            montando = null;
        }
        return cache.indice;
    })();

    return montando;
}

/**
 * O indice. Por padrao NAO espera a montagem — devolve o que tiver (`null` na
 * primeira vez) e deixa o aquecimento rolando. `esperar: true` bloqueia ate
 * ficar pronto, e so serve pra script e teste.
 */
async function indice({ esperar = false, fresco = false } = {}) {
    if (fresco) cache = { em: 0, indice: null };
    if (valido()) return cache.indice;

    const promessa = aquecer();
    if (esperar && promessa) return promessa;
    return cache.indice;      // pode ser null: quem chama trata como 'carregando'
}

/**
 * Acrescenta `_cliente` a cada ONU da lista. Nao altera nenhum campo do SGP.
 *
 * `_cliente` e sempre um objeto, nunca `null`, pra tela nao ter que testar:
 *   { estado: 'casado',   nome, contratoId, cpf }
 *   { estado: 'ambiguo',  nomes: [...] }        <- dois clientes com esse login
 *   { estado: 'duplicado' }                     <- o login esta em outra ONU tambem
 *   { estado: 'sem_login' }                     <- Bridge, ou PPPoE sem login
 *   { estado: 'desconhecido' }                  <- tem login, ninguem no SGP tem
 *   { estado: 'carregando' }                    <- o indice ainda esta sendo montado
 */
async function anexarClientes(onus, { esperar = false } = {}) {
    const idx = await indice({ esperar });
    const lista = Array.isArray(onus) ? onus : [];

    // Login que aparece em mais de uma ONU nao identifica ONU nenhuma.
    const vezes = new Map();
    for (const o of lista) {
        const chave = normalizarLogin(o.login);
        if (chave) vezes.set(chave, (vezes.get(chave) || 0) + 1);
    }

    return lista.map(onu => {
        const chave = normalizarLogin(onu.login);
        if (!chave) return { ...onu, _cliente: { estado: 'sem_login' } };
        if (vezes.get(chave) > 1) return { ...onu, _cliente: { estado: 'duplicado' } };
        // Sem indice, 'carregando' e a verdade — 'desconhecido' diria que o SGP
        // nao conhece esse login, o que ainda nao se sabe.
        if (!idx) return { ...onu, _cliente: { estado: 'carregando' } };

        const achado = idx.porLogin.get(chave);
        if (!achado) return { ...onu, _cliente: { estado: 'desconhecido' } };
        if (achado.ambiguo) {
            return { ...onu, _cliente: { estado: 'ambiguo', nomes: achado.nomes || [] } };
        }
        return {
            ...onu,
            _cliente: {
                estado: 'casado',
                nome: achado.cliente?.nome || null,
                contratoId: achado.contrato?.id ?? null,
                cpf: achado.cliente?.cpfcnpj || null,
            },
        };
    });
}

/**
 * Busca por login PPPoE ou por nome, pra autorizar ONU.
 *
 * Faz o que a caixa do SGP faz quando o dono digita o PPPoE e o cliente certo
 * aparece — mas local. A rota do SGP que serviria pra isso
 * (`/api/fttx/service/list/`) responde 200 com lista VAZIA em qualquer filtro,
 * testado em 07/09/2026; o indice que ja montamos resolve e ainda e instantaneo.
 *
 * Login ambiguo (mesmo login em clientes diferentes) NAO entra no resultado: na
 * hora de subir uma ONU, escolher o contrato errado amarra o servico na pessoa
 * errada.
 */
async function buscarServico(termo, { limite = 10 } = {}) {
    const idx = await indice();
    if (!idx) return { pronto: false, itens: [] };

    const alvo = String(termo || '').toLowerCase().trim();
    if (alvo.length < 2) return { pronto: true, itens: [] };

    const itens = [];
    for (const [login, achado] of idx.porLogin) {
        if (achado.ambiguo) continue;
        const nome = String(achado.cliente?.nome || '');
        if (!login.includes(alvo) && !nome.toLowerCase().includes(alvo)) continue;

        itens.push({
            login,
            nome,
            contratoId: achado.contrato?.id ?? null,
            cpf: achado.cliente?.cpfcnpj || null,
        });
        if (itens.length >= limite) break;
    }
    return { pronto: true, itens };
}

module.exports = { anexarClientes, indice, aquecer, normalizarLogin, buscarServico };
