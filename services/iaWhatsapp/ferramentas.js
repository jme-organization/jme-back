// services/iaWhatsapp/ferramentas.js
// =====================================================
// Ferramentas da IA — SOMENTE LEITURA (dia 1).
//
// Regra do plano: nenhuma funcao daqui escreve em lugar nenhum (nem SGP, nem
// OLT, nem Firestore). Existe um teste que falha se aparecer ferramenta com
// nome de escrita. Escrita entra depois, com confirmacao e plano proprio.
//
// Fontes:
//   - o que o painel mostra (ONUs esperando, quedas, listas, promessas,
//     ocorrencias/OS, numeros): ferramentasPainel.js, com o escopo de POP de quem
//     pergunta (`contexto.acesso`)
//   - cadastro/contrato/plano: copia do SGP no Firestore (sgp_clientes)
//   - pagamento/boleto: SGP AO VIVO (a copia e de ontem; "ele pagou?" e do minuto)
//   - conexao: RADIUS pelo SGP (so campos seguros: o log cru traz senha PPPoE)
//   - ONU: OLT (so `display`) pelo modulo oltHuawei; sem OLT, cai na copia
// =====================================================
'use strict';

const { criarFerramentasPainel, DEFINICOES_PAINEL } = require('./ferramentasPainel');

const CACHE_INDICE_MS = 10 * 60 * 1000;
const LOTE_LEITURA = 500;
const MAX_CANDIDATOS = 8;
const MAX_RESULTADO_CHARS = 6000;

const FERRAMENTAS_CLIENTE = [
    {
        name: 'consultarCliente',
        description: 'Busca cliente por nome, CPF/CNPJ, login PPPoE ou id do SGP. Devolve cadastro, contratos, plano e '
            + 'situacao de pagamento/boleto (do SGP ao vivo). Se mais de um cliente bater, devolve a lista de candidatos '
            + '(ambiguo) e voce deve perguntar qual e, sem escolher.',
        input_schema: {
            type: 'object',
            properties: { busca: { type: 'string', description: 'nome, CPF/CNPJ, login ou id do cliente' } },
            required: ['busca'],
            additionalProperties: false,
        },
    },
    {
        name: 'statusConexao',
        description: 'Estado da conexao PPPoE no RADIUS: tem sessao ativa agora, ha quanto tempo, e se esta reconectando '
            + '(varias sessoes recentes = caindo).',
        input_schema: {
            type: 'object',
            properties: { cliente: { type: 'string', description: 'nome, CPF, login ou id do cliente' } },
            required: ['cliente'],
            additionalProperties: false,
        },
    },
    {
        name: 'statusOnu',
        description: 'Estado e sinal da ONU do cliente na OLT (so fibra). Se o cliente nao tem ONU no SGP, e cabo: '
            + 'a resposta avisa para olhar o RADIUS.',
        input_schema: {
            type: 'object',
            properties: { cliente: { type: 'string', description: 'nome, CPF, login ou id do cliente' } },
            required: ['cliente'],
            additionalProperties: false,
        },
    },
    {
        name: 'diagnosticoQueda',
        description: 'Diagnostico de uma ONU pela OLT: energia, fibra do tronco, drop da casa ou sinal fraco. '
            + 'Aceita o serial da ONU (16 caracteres hexadecimais) ou F-S-P-ID (ex.: 0-7-0-3).',
        input_schema: {
            type: 'object',
            properties: { onu: { type: 'string', description: 'serial de 16 hex ou F-S-P-ID' } },
            required: ['onu'],
            additionalProperties: false,
        },
    },
    {
        name: 'resumoCliente',
        description: 'Verificacao completa de um cliente: cadastro, pagamento, conexao e ONU, de uma vez. '
            + 'Use para "da uma verificada no fulano".',
        input_schema: {
            type: 'object',
            properties: { cliente: { type: 'string', description: 'nome, CPF, login ou id do cliente' } },
            required: ['cliente'],
            additionalProperties: false,
        },
    },
];

const FERRAMENTAS = Object.freeze([...FERRAMENTAS_CLIENTE, ...DEFINICOES_PAINEL]);

// ─────────────────────────────────────────────────────
// utilidades
// ─────────────────────────────────────────────────────

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const soDigitos = (s) => String(s || '').replace(/\D/g, '');
const loginNorm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');

function escolher(obj, chaves) {
    for (const k of chaves) {
        const v = obj?.[k];
        if (v !== undefined && v !== null && v !== '') return v;
    }
    return null;
}

function loginsDe(cliente) {
    const logins = new Set();
    const add = (l) => { if (typeof l === 'string' && l.trim()) logins.add(loginNorm(l)); };
    add(cliente?.login);
    for (const k of cliente?.contratos || []) {
        add(k?.contratoCentralLogin);
        for (const s of k?.servicos || []) add(s?.login);
    }
    return [...logins];
}

function resumirContrato(c) {
    const servico = (c?.servicos || [])[0] || {};
    const plano = escolher(c, ['plano', 'planoNome', 'plano_nome']) ?? escolher(servico, ['plano', 'planoNome', 'plano_nome']);
    return {
        id: escolher(c, ['id', 'id_contrato', 'contrato']),
        status: escolher(c, ['status', 'statusDisplay', 'contratoStatusDisplay', 'contratoStatus']),
        plano: plano && typeof plano === 'object' ? escolher(plano, ['nome', 'descricao', 'plano']) : plano,
        pop: escolher(c, ['pop', 'popNome', 'pop_nome', 'pop_id']),
        login: escolher(c, ['contratoCentralLogin']) ?? escolher(servico, ['login']),
        vencimento_dia: escolher(c, ['vencimento', 'dia_vencimento', 'diaVencimento']),
    };
}

function limitar(valor) {
    let txt = JSON.stringify(valor);
    if (txt.length > MAX_RESULTADO_CHARS) {
        txt = JSON.stringify({ truncado: true, parcial: txt.slice(0, MAX_RESULTADO_CHARS) });
    }
    return txt;
}

// ─────────────────────────────────────────────────────
// fabrica
// ─────────────────────────────────────────────────────

/**
 * @param {object} deps
 * @param {object} [deps.painel]  dependencias injetaveis das ferramentas do painel (testes)
 */
function criarFerramentas({ db, sgp, olt, agora = () => Date.now(), painel = {} }) {
    let indice = { em: 0, itens: null };
    let montando = null;

    // Copia do SGP inteira (~835 docs), lida em paginas com limite e guardada 10
    // min na memoria. Busca por nome no meio do texto nao existe no Firestore,
    // e isto custa uma leitura por cliente por janela — so enquanto a IA e usada.
    async function carregarIndice() {
        if (indice.itens && agora() - indice.em < CACHE_INDICE_MS) return indice.itens;
        if (montando) return montando;
        montando = (async () => {
            try {
                const itens = [];
                let cursor = null;
                for (let i = 0; i < 100; i++) {
                    let q = db.collection('sgp_clientes').orderBy('__name__').limit(LOTE_LEITURA);
                    if (cursor) q = q.startAfter(cursor);
                    const snap = await q.get();
                    if (snap.empty) break;
                    for (const d of snap.docs) {
                        const c = d.data() || {};
                        itens.push({
                            id: String(c.id ?? d.id),
                            nome: c.nome || '',
                            nomeNorm: norm(c.nome),
                            cpf: soDigitos(c.cpfcnpj || c.cpf),
                            logins: loginsDe(c),
                            dados: c,
                        });
                    }
                    if (snap.size < LOTE_LEITURA) break;
                    cursor = snap.docs[snap.docs.length - 1].id;
                }
                indice = { em: agora(), itens };
                return itens;
            } finally {
                montando = null;
            }
        })();
        return montando;
    }

    async function buscar(termo) {
        const t = String(termo || '').trim();
        if (!t) return [];
        const itens = await carregarIndice();
        const dig = soDigitos(t);
        const exatos = itens.filter((c) =>
            (dig.length >= 11 && c.cpf === dig)
            || (/^\d+$/.test(t) && t.length < 11 && c.id === t)
            || c.logins.includes(loginNorm(t)));
        if (exatos.length) return exatos;
        const tokens = norm(t).split(/\s+/).filter(Boolean);
        if (!tokens.length) return [];
        return itens.filter((c) => tokens.every((tk) => c.nomeNorm.includes(tk)));
    }

    const candidato = (c) => ({
        id: c.id, nome: c.nome, logins: c.logins.slice(0, 3), cpf_final: c.cpf ? c.cpf.slice(-4) : null,
    });

    async function resolver(termo) {
        const achados = await buscar(termo);
        if (!achados.length) return { nao_encontrado: true, busca: termo };
        if (achados.length > 1) {
            return {
                ambiguo: true,
                total: achados.length,
                candidatos: achados.slice(0, MAX_CANDIDATOS).map(candidato),
                aviso: 'Mais de um cliente. Liste e pergunte qual e. Nao escolha.',
            };
        }
        return { cliente: achados[0] };
    }

    // ── pagamento (SGP ao vivo) ──
    async function pagamentoAoVivo(cpf) {
        if (!cpf) return { indisponivel: 'cliente sem CPF no cadastro' };
        if (!sgp.sgpAtivo()) return { indisponivel: 'SGP nao configurado' };
        const titulos = await sgp.listarTitulos(cpf);
        if (!titulos) return { indisponivel: 'SGP nao respondeu' };
        const aberto = sgp.resumoAbertos(titulos);
        const pagos = titulos
            .filter((t) => t.status === sgp.TITULO_PAGO)
            .sort((a, b) => String(b.dataPagamento || b.dataVencimento).localeCompare(String(a.dataPagamento || a.dataVencimento)));
        const ult = pagos[0];
        return {
            fonte: 'SGP ao vivo',
            em_aberto: aberto ? {
                quantidade: aberto.quantidade,
                vencidos: aberto.vencidos,
                total: aberto.total,
                mais_antigo: { vencimento: aberto.maisAntigo.vencimento, valor: aberto.maisAntigo.valor, link: aberto.maisAntigo.link },
            } : null,
            ultimo_pago: ult ? {
                vencimento: ult.dataVencimento || null,
                pagamento: ult.dataPagamento || null,
                valor: Number(ult.valorPago || ult.valor) || null,
            } : null,
        };
    }

    // ── RADIUS ──
    async function conexaoRadius(logins) {
        if (!logins.length) return { indisponivel: 'cliente sem login PPPoE no cadastro' };
        if (!sgp.sgpAtivo()) return { indisponivel: 'SGP nao configurado' };
        const porLogin = [];
        for (const login of logins.slice(0, 3)) {
            const dados = await sgp.chamar('/ws/radius/radacct/list', { username: login });
            if (!dados || dados._httpErro) { porLogin.push({ login, indisponivel: 'RADIUS nao respondeu' }); continue; }
            const lista = Array.isArray(dados) ? dados : (dados.sessoes || dados.radacct || dados.results || []);
            // O log cru traz senha PPPoE: so saem campos escolhidos a dedo, e so do login pedido.
            const minhas = lista
                .filter((s) => loginNorm(s?.username) === login)
                .map((s) => ({
                    inicio: escolher(s, ['acctstarttime', 'acct_start_time', 'start', 'data_inicio']),
                    fim: escolher(s, ['acctstoptime', 'acct_stop_time', 'stop', 'data_fim']),
                    ip: escolher(s, ['framedipaddress', 'ip']),
                    nas: escolher(s, ['nas', 'nas_nome', 'nasipaddress', 'nas_ip']),
                    motivo_fim: escolher(s, ['acctterminatecause', 'terminate_cause']),
                }))
                .sort((a, b) => String(b.inicio).localeCompare(String(a.inicio)));
            const ativa = minhas.find((s) => !s.fim) || null;
            const limite = new Date(agora() - 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
            const ult24 = minhas.filter((s) => String(s.inicio) >= limite).length;
            porLogin.push({
                login,
                sessao_ativa: Boolean(ativa),
                ativa_desde: ativa?.inicio || null,
                ip: ativa?.ip || null,
                sessoes_ultimas_24h: ult24,
                reconectando: ult24 >= 4,
                ultimas: minhas.slice(0, 3),
            });
        }
        return { fonte: 'RADIUS (SGP ao vivo)', logins: porLogin };
    }

    // ── OLT / ONU ──
    const oltDisponivel = () => Boolean(olt && olt.habilitada() && olt.configCompleta());

    function lerIdentOnu(ident) {
        const s = String(ident || '').trim();
        const m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{1,2})-(\d{1,3})$/);
        if (m) return { frame: +m[1], slot: +m[2], pon: +m[3], id: +m[4] };
        if (/^[0-9A-Fa-f]{16}$/.test(s)) return { serial: s.toUpperCase() };
        return null;
    }

    async function lerNaOlt(alvo) {
        const chave = `sinal:${alvo.serial || `${alvo.frame}-${alvo.slot}-${alvo.pon}-${alvo.id}`}`;
        return olt.lembrar(chave, olt.TTL.sinal, () => {
            const l = olt.obterLeituras();
            return alvo.serial ? l.sinalDaOnuPorSerial(alvo.serial) : l.sinalDaOnu(alvo.frame, alvo.slot, alvo.pon, alvo.id);
        });
    }

    async function onusDoLogin(logins) {
        const achadas = new Map();
        for (const login of logins.slice(0, 3)) {
            const snap = await db.collection('sgp_onus').where('login', '==', login).limit(5).get();
            snap.docs.forEach((d) => achadas.set(d.id, d.data() || {}));
        }
        return [...achadas.values()].slice(0, 3);
    }

    async function onuDoCliente(logins) {
        if (!logins.length) return { indisponivel: 'cliente sem login PPPoE no cadastro' };
        const onus = await onusDoLogin(logins);
        if (!onus.length) {
            return { tipo: 'sem_onu', mensagem: 'Nenhuma ONU no SGP para este login: provavelmente e cabo. Veja o RADIUS (statusConexao).' };
        }
        const saida = [];
        for (const o of onus) {
            const serial = String(o.phy_addr || '').toUpperCase();
            const base = { serial: serial || null, slot: o.slot ?? null, pon: o.pon ?? null, modo: o.mode ?? null };
            if (/^[0-9A-F]{16}$/.test(serial) && oltDisponivel()) {
                try {
                    const r = await lerNaOlt({ serial });
                    saida.push({ ...base, fonte: 'OLT ao vivo', onu: r.onu, sinal: r.sinal, diagnostico: r.diagnostico });
                    continue;
                } catch (e) {
                    saida.push({ ...base, fonte: 'copia SGP', erro_olt: e?.codigo || e?.message || 'falha na OLT', rx_copia: o.info_rx ?? null });
                    continue;
                }
            }
            saida.push({ ...base, fonte: 'copia SGP (OLT desligada ou serial invalido)', rx_copia: o.info_rx ?? null });
        }
        return { tipo: 'fibra', onus: saida };
    }

    // ── ferramentas ──
    async function consultarCliente({ busca }) {
        const r = await resolver(busca);
        if (!r.cliente) return r;
        const c = r.cliente;
        return {
            id: c.id,
            nome: c.nome,
            cpf: c.cpf || null,
            logins: c.logins,
            contratos: (c.dados.contratos || []).slice(0, 5).map(resumirContrato),
            pagamento: await pagamentoAoVivo(c.cpf).catch(() => ({ indisponivel: 'erro ao consultar o SGP' })),
            fonte_cadastro: 'copia do SGP (diaria)',
        };
    }

    async function statusConexao({ cliente }) {
        const r = await resolver(cliente);
        if (!r.cliente) return r;
        return { cliente: r.cliente.nome, ...(await conexaoRadius(r.cliente.logins)) };
    }

    async function statusOnu({ cliente }) {
        const r = await resolver(cliente);
        if (!r.cliente) return r;
        return { cliente: r.cliente.nome, ...(await onuDoCliente(r.cliente.logins)) };
    }

    async function diagnosticoQueda({ onu }) {
        const alvo = lerIdentOnu(onu);
        if (!alvo) return { erro: 'identificador invalido: use o serial de 16 caracteres ou F-S-P-ID (ex.: 0-7-0-3)' };
        if (!oltDisponivel()) return { erro: 'leitura da OLT desligada (OLT_ENABLED)' };
        const r = await lerNaOlt(alvo);
        return { fonte: 'OLT ao vivo', onu: r.onu, sinal: r.sinal, diagnostico: r.diagnostico };
    }

    async function resumoCliente({ cliente }) {
        const r = await resolver(cliente);
        if (!r.cliente) return r;
        const c = r.cliente;
        const falha = (e) => ({ indisponivel: e?.message || 'erro' });
        const [pagamento, conexao, onu] = await Promise.all([
            pagamentoAoVivo(c.cpf).catch(falha),
            conexaoRadius(c.logins).catch(falha),
            onuDoCliente(c.logins).catch(falha),
        ]);
        return {
            id: c.id, nome: c.nome, logins: c.logins,
            contratos: (c.dados.contratos || []).slice(0, 5).map(resumirContrato),
            pagamento, conexao, onu,
        };
    }

    const doPainel = criarFerramentasPainel({ db, agora, deps: painel });
    const implementacoes = { consultarCliente, statusConexao, statusOnu, diagnosticoQueda, resumoCliente, ...doPainel.implementacoes };

    /**
     * Executa uma ferramenta pelo nome; devolve string JSON limitada.
     * `contexto.acesso`: o acesso de quem pergunta (escopo de POP e dinheiro).
     * As ferramentas do painel sem ele nao enxergam nada.
     */
    async function executar(nome, entrada, contexto = {}) {
        if (!Object.prototype.hasOwnProperty.call(implementacoes, nome)) throw new Error(`ferramenta desconhecida: ${nome}`);
        return limitar(await implementacoes[nome](entrada && typeof entrada === 'object' ? entrada : {}, contexto || {}));
    }

    // `resolverCliente` nao e ferramenta do modelo: as acoes da IA (acoes.js) acham o
    // cliente da copia do SGP pelo mesmo indice (abrir ocorrencia).
    return { definicoes: FERRAMENTAS, executar, resolverCliente: resolver };
}

module.exports = { criarFerramentas, FERRAMENTAS };
