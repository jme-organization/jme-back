// services/iaWhatsapp/ferramentasPainel.js
// =====================================================
// Ferramentas da IA que leem o que o PAINEL mostra (issue #13, fatia 0) —
// SOMENTE LEITURA.
//
// Regra: cada ferramenta chama o MESMO servico da rota do painel (nada de
// consulta nova) e aplica o MESMO escopo de POP da rota, a partir do `acesso`
// de quem pergunta (`contexto.acesso`, o `req.acesso` da porta de permissao):
//   - lista por POP (gestao/rede): `escopo.popParaLista` (POP fora = negado; um
//     POP so = usa ele; varios = pede o POP);
//   - lista ao vivo (ONUs esperando): `escopo.filtrarPorPop`;
//   - lista do painel (clientes/promessas): POP da lista do painel (JME);
//   - numeros do painel: o mesmo recorte de `/api/gestao/metricas`.
// Sem `contexto.acesso` = acesso NENHUM (nunca vira dono por omissao).
//
// Resultado sempre compacto: total + primeira pagina com poucos campos. Nunca
// CPF, senha nem telefone (as ferramentas antigas tambem nao mostram telefone).
//
// Cota do Firestore (plano Spark): as leituras sao as das rotas (todas com
// limit) e cada resultado fica alguns minutos em memoria por (ferramenta,
// escopo, filtro), para a IA perguntar de novo sem reler.
// =====================================================
'use strict';

const PAGINA = 20;
const MAX_GRUPOS = 10;
const MAX_POR_GRUPO = 5;
const MAX_ONUS = 40;
const LIMITE_LISTA_PAINEL = 500;
const LIMITE_PROMESSAS = 200;
const MAX_MEMO = 60;
const TTL_FALHA = 30_000;
const TTL = Object.freeze({ onus: 60_000, rede: 60_000, lista: 120_000, sgp: 300_000, atendimento: 60_000 });

const SITUACOES = ['vencidos', 'inadimplentes', 'bloqueados', 'promessa', 'suspensos'];
const STATUS_DA_SITUACAO = { vencidos: 'pendente', inadimplentes: 'pendente', bloqueados: 'bloqueado', promessa: 'promessa' };

const DEFINICOES = Object.freeze([
    {
        name: 'onusSemAutorizacao',
        description: 'ONUs plugadas na OLT esperando autorizacao (ONU nova, sem autorizacao, "piscando", "pra subir", '
            + 'nao provisionada). Devolve serial, porta (F/S/P), slot, PON e POP de cada uma. Pergunta a OLT na hora '
            + '(demora ~15 s): use so quando pedirem ONU sem autorizacao/nova. Nao autoriza nada.',
        input_schema: {
            type: 'object',
            properties: { pop: { type: 'string', description: 'opcional: nome do POP para filtrar' } },
            additionalProperties: false,
        },
    },
    {
        name: 'foraAgora',
        description: 'Quem esta FORA/caido AGORA (queda aberta na coleta de rede), agrupado por PON (ou rua/POP), com a '
            + 'rua provavel de cada PON e os primeiros logins. Use para "quem ta fora", "caiu alguma PON", "tem queda agora".',
        input_schema: {
            type: 'object',
            properties: {
                pop: { type: 'string', description: 'opcional: nome do POP' },
                por: { type: 'string', enum: ['pon', 'rua', 'pop'], description: 'agrupamento (padrao pon)' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'quedasDoDia',
        description: 'Quedas de conexao de um dia (padrao hoje), ja voltadas ou nao, agrupadas por PON (ou rua/POP), com '
            + 'rua provavel, duracao e quantas foram em massa. Use para "quantas quedas hoje", "caiu muito ontem?".',
        input_schema: {
            type: 'object',
            properties: {
                dia: { type: 'string', description: 'opcional: AAAA-MM-DD (padrao hoje, horario de Brasilia)' },
                pop: { type: 'string', description: 'opcional: nome do POP' },
                por: { type: 'string', enum: ['pon', 'rua', 'pop'], description: 'agrupamento (padrao pon)' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'clientesPorSituacao',
        description: 'Lista paginada de clientes por situacao: "vencidos" (lista de cobranca do painel, pendente e o dia '
            + 'de HOJE DO MES ATUAL ja passou do dia de vencimento), "inadimplentes" (pendente e o dia de hoje do mes atual '
            + 'passou MAIS DE 3 DIAS do dia de vencimento: a mesma regua do alerta de inadimplentes do painel, que compara '
            + 'so o dia do mes corrente), "bloqueados" (bloqueados no painel), '
            + '"promessa" (em promessa de pagamento) ou "suspensos" (contratos suspensos no SGP, todos os POPs). Devolve '
            + 'o TOTAL e so a primeira pagina; para a proxima, passe o `cursor` devolvido.',
        input_schema: {
            type: 'object',
            properties: {
                situacao: { type: 'string', enum: SITUACOES },
                pop: { type: 'string', description: 'opcional, so para "suspensos": nome do POP' },
                cursor: { type: 'string', description: 'opcional: o `proximo_cursor` da pagina anterior' },
            },
            required: ['situacao'],
            additionalProperties: false,
        },
    },
    {
        name: 'promessasPagamento',
        description: 'Promessas de pagamento pendentes: quantas estao vencidas (o dia prometido ja passou), quantas vencem '
            + 'hoje e as proximas, com nome e data prometida. Use para "quem prometeu pagar", "promessa vencida".',
        input_schema: {
            type: 'object',
            properties: {
                quais: { type: 'string', enum: ['todas', 'vencidas', 'hoje', 'proximas'], description: 'padrao todas' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'ocorrenciasAbertas',
        description: 'Ocorrencias de atendimento em aberto (protocolo, cliente, setor, prioridade, prazo, se esta atrasada). '
            + 'Use para "chamados abertos", "ocorrencias atrasadas". Se o atendimento novo estiver desligado, avisa.',
        input_schema: {
            type: 'object',
            properties: {
                atrasadas: { type: 'boolean', description: 'so as que passaram do prazo' },
                pop: { type: 'string', description: 'opcional: nome do POP' },
                cursor: { type: 'string', description: 'opcional: o `proximo_cursor` da pagina anterior' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'ordensServicoAbertas',
        description: 'Ordens de servico (OS) em aberto: numero, cliente, motivo, tecnico, data agendada, se esta atrasada. '
            + 'Use para "OS abertas", "o que o tecnico tem pra fazer". Se as OS estiverem desligadas, avisa.',
        input_schema: {
            type: 'object',
            properties: {
                pop: { type: 'string', description: 'opcional: nome do POP' },
                cursor: { type: 'string', description: 'opcional: o `proximo_cursor` da pagina anterior' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'numerosDoPainel',
        description: 'Numeros do painel por POP e no total: online, ativos, suspensos, inadimplentes (vencido ha mais de '
            + '5 dias no SGP), valor vencido e recebido no mes. Use para "como ta a base", "quantos online", "quanto '
            + 'entrou no mes". Quedas: use quedasDoDia.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
    },
]);

// ─────────────────────────────────────────────────────
// utilidades
// ─────────────────────────────────────────────────────

const ACESSO_NENHUM = Object.freeze({ acessoTotal: false, ehDono: false, papeis: [], permissoes: new Set(), limites: {}, pops: [] });
const texto = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const corta = (v, n = 120) => (typeof v === 'string' ? v.slice(0, n) : v ?? null);
// Texto livre (descricao) pode trazer CPF/telefone: sequencia de 8+ digitos (com
// ponto, traco, barra ou espaco entre eles) vira [numero].
const semNumeroLongo = (v) => (typeof v === 'string' ? v.replace(/\d(?:[\s./-]?\d){7,}/g, '[numero]') : v);
const diaBrt = (ms) => new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

function lerCursor(c) {
    const n = Number(c);
    return Number.isInteger(n) && n > 0 ? n : 0;
}

function pagina(itens, cursor) {
    const ini = lerCursor(cursor);
    const fim = ini + PAGINA;
    return { itens: itens.slice(ini, fim), proximo_cursor: fim < itens.length ? String(fim) : null };
}

/** Escopo negado/pedido pela regra da rota -> resposta que a IA entende. */
function respostaDoEscopo(r) {
    if (r.status === 400) return { precisa_escolher_pop: true, pops: r.corpo?.pops || [], aviso: 'Pergunte de qual POP.' };
    return { fora_do_acesso: true, aviso: 'Esse POP nao esta no acesso de quem perguntou.' };
}

function criarFerramentasPainel({ db, agora = () => Date.now(), deps = {} }) {
    // Dependencias carregadas so no uso (algumas puxam o Firebase real ao carregar).
    const CAMINHOS = {
        escopo: '../../middleware/permissao',
        fttx: '../fttxService',
        popRede: '../popRede',
        gestaoRede: '../gestao/rede',
        gestaoClientes: '../gestao/clientes',
        metricas: '../gestao/metricas',
        ocorrencias: '../atendimento/ocorrencias',
        os: '../atendimento/os',
        promessa: '../promessaService',
        status: '../statusService',
        popNome: '../popNome',
        fttxLista: '../fttxLista',
    };
    const d = {};
    for (const [nome, caminho] of Object.entries(CAMINHOS)) {
        Object.defineProperty(d, nome, { get: () => deps[nome] || require(caminho) });
    }
    Object.defineProperty(d, 'recortarMetricas', { get: () => deps.recortarMetricas || require('../../routes/gestao').recortarMetricas });
    const escopo = deps.escopo || require('../../middleware/permissao');

    // Memoria curta por (ferramenta, escopo, filtro): a IA repete pergunta.
    const memo = new Map();
    async function lembrar(chave, ttl, fn) {
        const m = memo.get(chave);
        if (m && m.ate > agora()) return m.valor;
        const valor = await fn();
        // Falha (null) e erro ficam so TTL_FALHA: a IA nao martela o SGP/OLT fora do ar.
        const falhou = valor === null || valor === undefined || Boolean(valor.erro);
        if (memo.has(chave)) memo.delete(chave);
        else if (memo.size >= MAX_MEMO) memo.delete(memo.keys().next().value);   // sai so a mais antiga
        memo.set(chave, { ate: agora() + (falhou ? TTL_FALHA : ttl), valor });
        return valor;
    }

    // "req" das funcoes de escopo da porta. A lista de POPs conhecidos (regra unica
    // de nome de POP, services/popNome.js) entra como na porta: carregada para quem
    // tem POP restrito, e tambem quando a pergunta filtra um POP pelo nome.
    async function reqDe(contexto, { pop } = {}) {
        const req = { acesso: contexto?.acesso || ACESSO_NENHUM };
        if (escopo.filtroDePop(req) !== null || texto(pop)) await escopo.carregarPopsConhecidos(db, req);
        return req;
    }
    const chaveEscopo = (req) => {
        const f = escopo.filtroDePop(req);
        return f === null ? '*' : f.map(String).sort().join(',');
    };

    // Lista do painel (clientes de cobranca, promessas) e do POP JME: a mesma
    // regra da porta (`daListaPainel` em middleware/permissao.js).
    async function listaDoPainelLiberada(req) {
        if (escopo.filtroDePop(req) === null) return true;
        return escopo.popPermitido(req, await escopo.popDaListaPainel(db));
    }

    // ── ONUs esperando autorizacao (POST /api/fttx/nao-autorizadas) ──
    async function onusSemAutorizacao({ pop } = {}, contexto) {
        const req = await reqDe(contexto, { pop });
        if (!d.fttx.fttxAtivo()) return { indisponivel: 'Integracao FTTH desligada (SGP_APP/SGP_TOKEN ausentes)' };
        // Uma ida a OLT por minuto no maximo, para todos (custa ~13 s la).
        const todas = await lembrar('onus:lista', TTL.onus, () => d.fttx.listarNaoAutorizadas());
        if (!todas) return { indisponivel: 'SGP nao respondeu' };
        const resolver = await d.popRede.resolvedorCompartilhado(db);
        const popDe = (o) => resolver.pon(o.slot, o.pon, null);
        // Mesmo filtro da rota: ONU esperando nao tem cliente, o POP e o da PON.
        const filtro = texto(pop);
        // POP pedido que a regra unica nao resolve = erro, nunca "total 0".
        if (filtro) {
            const alvo = d.popNome.resolverPop(filtro, req.popsConhecidos);
            if (!alvo) return { erro: 'POP desconhecido' };
            if (!escopo.popPermitido(req, alvo, req.popsConhecidos)) return respostaDoEscopo({ status: 403 });
        }
        const doEscopo = await escopo.filtrarPorPop(req, todas, popDe);
        const lista = [];
        for (const o of doEscopo) {
            const p = await popDe(o).catch(() => null);
            // `pop` pedido: a mesma regra do `?pop=` de /api/fttx/onus (nome, id ou curto unico).
            if (filtro && !d.fttxLista.casaPop(p, filtro, req.popsConhecidos)) continue;
            lista.push({
                // O painel (NaoAutorizadas.jsx) le `phy_addr`: ele primeiro.
                serial: String(o.phy_addr ?? o.phyAddr ?? o.serial ?? o.sn ?? '') || null,
                porta: `0/${o.slot ?? '?'}/${o.pon ?? '?'}`,
                slot: o.slot ?? null,
                pon: o.pon ?? null,
                pop: p?.nome ?? null,
                ...(o.equipamento || o.modelo || o.type ? { modelo: corta(String(o.equipamento || o.modelo || o.type), 40) } : {}),
            });
        }
        return {
            fonte: 'OLT ao vivo (via SGP)',
            total: lista.length,
            onus: lista.slice(0, MAX_ONUS),
            ...(lista.length > MAX_ONUS ? { omitidas: lista.length - MAX_ONUS } : {}),
        };
    }

    // ── quedas (GET /api/gestao/rede/quedas) ──
    function resumirQuedas(r, abertas) {
        const grupos = (r.grupos || []).slice(0, MAX_GRUPOS).map((g) => ({
            grupo: g.chave,
            total: g.total,
            abertos: g.abertos,
            em_massa: g.em_massa,
            ...(g.rua_provavel ? { rua_provavel: g.rua_provavel } : {}),
            clientes: (g.eventos || []).slice(0, MAX_POR_GRUPO).map((e) => ({
                login: e.login,
                pop: e.pop,
                caiu_em: e.caiu_em,
                ...(abertas ? {} : { voltou_em: e.voltou_em, duracao_min: e.duracao_min }),
                ...(e.em_massa ? { em_massa: true } : {}),
            })),
            ...((g.eventos || []).length > MAX_POR_GRUPO ? { mais: g.eventos.length - MAX_POR_GRUPO } : {}),
        }));
        return {
            ...(abertas ? { origem: r.origem, obsoleto: r.obsoleto, lido_em: r.lido_em } : { dia: r.dia }),
            por: r.por,
            total: r.total,
            abertos: r.abertos,
            em_massa: r.em_massa,
            grupos,
            ...((r.grupos || []).length > MAX_GRUPOS ? { grupos_omitidos: r.grupos.length - MAX_GRUPOS } : {}),
            ...(r.truncado ? { truncado: true } : {}),
        };
    }

    async function quedas({ pop, por, dia } = {}, contexto, abertas) {
        const req = await reqDe(contexto);
        const esc = escopo.popParaLista(req, texto(pop));
        if (esc.status) return respostaDoEscopo(esc);
        const filtros = { pop: esc.pop, por: texto(por), ...(abertas ? { abertas: true } : { dia: texto(dia) }) };
        const chave = `rede:${abertas ? 'agora' : 'dia'}:${JSON.stringify(filtros)}`;
        const r = await lembrar(chave, TTL.rede, () => d.gestaoRede.listarQuedas(db, { ...filtros, agora: agora() }));
        if (r?.erro) return { erro: r.erro };
        const saida = resumirQuedas(r, abertas);
        if (abertas && r.origem === 'sem_coleta') saida.aviso = 'A coleta de rede nao tem foto (REDE_ONLINE_ENABLED desligada ou sem dado).';
        else if (abertas && r.obsoleto) saida.aviso = 'Foto da coleta com mais de 15 min: pode estar desatualizada.';
        return saida;
    }

    // ── clientes por situacao ──
    // Lista do painel (colecao `clientes`, ~70 docs): o campo `status` direto, como
    // o dashboard (regra 5: listagem nao le historico). Uma consulta com limit.
    async function listaDoPainel(situacao) {
        const status = STATUS_DA_SITUACAO[situacao];
        return lembrar(`lista:${status}`, TTL.lista, async () => {
            const snap = await db.collection('clientes').where('status', '==', status)
                .select('nome', 'dia_vencimento', 'base_id', 'plano')
                .limit(LIMITE_LISTA_PAINEL).get();
            return { docs: snap.docs.map((x) => ({ id: x.id, ...(x.data() || {}) })), truncado: snap.size >= LIMITE_LISTA_PAINEL };
        });
    }

    async function clientesPorSituacao({ situacao, pop, cursor } = {}, contexto) {
        const req = await reqDe(contexto);
        if (!SITUACOES.includes(situacao)) return { erro: `situacao: ${SITUACOES.join(' | ')}` };

        if (situacao === 'suspensos') {
            const esc = escopo.popParaLista(req, texto(pop));
            if (esc.status) return respostaDoEscopo(esc);
            const cur = texto(cursor);
            const [cont, lista] = await Promise.all([
                lembrar(`sgp:cont:${esc.pop ?? '*'}`, TTL.sgp, () => d.gestaoClientes.contagemClientes(db, { pop: esc.pop })),
                lembrar(`sgp:susp:${esc.pop ?? '*'}:${cur ?? ''}`, TTL.sgp,
                    () => d.gestaoClientes.listarClientes(db, { pop: esc.pop, status: 'suspenso', limite: String(PAGINA), cursor: cur })),
            ]);
            if (lista?.erro) return { erro: lista.erro };
            return {
                fonte: 'copia diaria do SGP',
                situacao,
                total: cont?.por_status?.suspenso ?? null,
                clientes: (lista.clientes || []).map((c) => ({
                    contrato: c.id, nome: c.nome, pop: c.pop, plano: c.plano, login: c.login,
                    bairro: c.endereco?.bairro ?? null,
                })),
                proximo_cursor: lista.proximoCursor || null,
            };
        }

        if (!(await listaDoPainelLiberada(req))) return { fora_do_acesso: true, aviso: 'A lista de cobranca do painel nao esta no acesso de quem perguntou.' };
        const { docs, truncado } = await listaDoPainel(situacao);
        // Regua do alerta do painel (/api/dashboard/alertas), a mesma funcao: dia de
        // hoje (BRT) contra o dia de vencimento. Vencido = passou do dia; inadimplente
        // = mais de 3 dias depois (statusService.inadimplentePeloDashboard).
        const diaHoje = new Date(agora() - 3 * 60 * 60 * 1000).getUTCDate();
        let linhas = docs.map((c) => ({
            id: c.id, nome: c.nome || null, dia_vencimento: c.dia_vencimento ?? null,
            dias_apos_vencimento: d.status.diasAposVencimento(c, diaHoje),
            _inadimplente: d.status.inadimplentePeloDashboard(c, diaHoje),
        }));
        if (situacao === 'vencidos') linhas = linhas.filter((l) => l.dias_apos_vencimento > 0);
        if (situacao === 'inadimplentes') linhas = linhas.filter((l) => l._inadimplente);
        linhas.sort((a, b) => b.dias_apos_vencimento - a.dias_apos_vencimento || String(a.nome).localeCompare(String(b.nome)));
        linhas = linhas.map(({ _inadimplente: _i, ...resto }) => resto);
        if (situacao === 'bloqueados' || situacao === 'promessa') {
            linhas = linhas.map(({ dias_apos_vencimento: _d, ...resto }) => resto);
        }
        const p = pagina(linhas, cursor);
        return {
            fonte: 'lista de cobranca do painel (status do cliente)',
            situacao,
            ...(situacao === 'vencidos' || situacao === 'inadimplentes'
                ? { regua: `mesma do alerta do painel: pendente e hoje passou do dia de vencimento${situacao === 'inadimplentes' ? ` + ${d.status.TOLERANCIA_INADIMPLENTE_DIAS} dias` : ''}` }
                : {}),
            total: linhas.length,
            clientes: p.itens,
            proximo_cursor: p.proximo_cursor,
            ...(truncado ? { truncado: true } : {}),
        };
    }

    // ── promessas (GET /api/promessas?status=pendente) ──
    async function promessasPagamento({ quais = 'todas' } = {}, contexto) {
        const req = await reqDe(contexto);
        if (!(await listaDoPainelLiberada(req))) return { fora_do_acesso: true, aviso: 'As promessas sao da lista do painel, fora do acesso de quem perguntou.' };
        const docs = await lembrar('promessas:pendente', TTL.lista, async () => {
            const snap = await db.collection('promessas').where('status', '==', 'pendente')
                .orderBy('criado_em', 'desc').limit(LIMITE_PROMESSAS).get();
            return snap.docs.map((x) => ({ id: x.id, ...(x.data() || {}) }));
        });
        const hoje = diaBrt(agora());
        const linhas = docs.map((p) => ({ id: p.id, nome: p.nome || null, data_promessa: d.promessa.normalizarDataPromessa(p.data_promessa) }))
            .sort((a, b) => String(a.data_promessa || '9999').localeCompare(String(b.data_promessa || '9999')));
        const vencidas = linhas.filter((l) => l.data_promessa && l.data_promessa < hoje);
        const deHoje = linhas.filter((l) => l.data_promessa === hoje);
        const proximas = linhas.filter((l) => !l.data_promessa || l.data_promessa > hoje);
        const escolha = { vencidas, hoje: deHoje, proximas }[quais] || linhas;
        return {
            hoje,
            total_pendentes: linhas.length,
            vencidas: vencidas.length,
            vencem_hoje: deHoje.length,
            proximas: proximas.length,
            mostrando: quais in { vencidas: 1, hoje: 1, proximas: 1 } ? quais : 'todas',
            promessas: escolha.slice(0, PAGINA),
            ...(escolha.length > PAGINA ? { omitidas: escolha.length - PAGINA } : {}),
            ...(docs.length >= LIMITE_PROMESSAS ? { truncado: true } : {}),
        };
    }

    // ── atendimento (GET /api/atendimento/ocorrencias e /os) ──
    // Igual a routes/atendimento.js: lista de POPs conhecidos da porta, `pop`
    // resolvido pela regra unica (popNome.resolverPop) e pop_id = docId.
    async function popsDoAtendimento(req, pop) {
        const restrito = escopo.filtroDePop(req) !== null;
        const filtroPop = texto(pop);
        if (!restrito && !filtroPop) return { popIds: null };
        const pops = (await escopo.carregarPopsConhecidos(db, req)) || [];
        const saida = { popIds: restrito ? pops.filter((p) => escopo.popPermitido(req, p, pops)).map((p) => p.docId) : null };
        if (filtroPop) {
            const achado = d.popNome.resolverPop(filtroPop, pops);
            if (!achado) return { erro: 'POP desconhecido' };
            if (!escopo.popPermitido(req, achado, pops)) return { negado: true };
            saida.pop_id = achado.docId;
        }
        return saida;
    }

    const erroDoAtendimento = (e) => {
        if (e && e.corpo) return { erro: e.corpo.erro || e.message };
        throw e;
    };

    async function ocorrenciasAbertas({ atrasadas = false, pop, cursor } = {}, contexto) {
        if (!d.ocorrencias.ligado()) return { desligado: true, aviso: 'O atendimento novo (ocorrencias) esta desligado no servidor (ATENDIMENTO_V2_ENABLED).' };
        const req = await reqDe(contexto);
        const pp = await popsDoAtendimento(req, pop);
        if (pp.erro) return { erro: pp.erro };
        if (pp.negado) return respostaDoEscopo({ status: 403 });
        const filtros = {
            status: 'em_aberto', limite: PAGINA, ...(atrasadas ? { atrasadas: true } : {}),
            ...(pp.pop_id ? { pop_id: pp.pop_id } : {}), ...(texto(cursor) ? { cursor: texto(cursor) } : {}),
        };
        const r = await lembrar(`oc:${chaveEscopo(req)}:${JSON.stringify(filtros)}`, TTL.atendimento, () =>
            d.ocorrencias.criarOcorrencias({ db, agora, popPorId: d.popRede.popPorId }).listar(filtros, { popIds: pp.popIds }))
            .catch(erroDoAtendimento);
        if (r.erro) return r;
        return {
            mostrando: r.itens.length,
            proximo_cursor: r.proximo || null,
            ocorrencias: r.itens.map((o) => ({
                protocolo: o.protocolo ?? null,
                status: o.status,
                prioridade: o.prioridade ?? null,
                setor: o.setor ?? null,
                tipo: o.tipo ?? null,
                cliente: o.cliente_nome ?? o.contato?.nome ?? null,
                pop: o.pop ?? null,
                responsavel: o.responsavel_nome ?? null,
                criada_em: o.criada_em ?? null,
                prazo_em: o.prazo_em ?? null,
                atrasada: Boolean(o.atrasada),
                descricao: semNumeroLongo(corta(o.descricao)),
            })),
        };
    }

    async function ordensServicoAbertas({ pop, cursor } = {}, contexto) {
        if (!d.os.ligado()) return { desligado: true, aviso: 'As ordens de servico estao desligadas no servidor (OS_ENABLED).' };
        const req = await reqDe(contexto);
        const pp = await popsDoAtendimento(req, pop);
        if (pp.erro) return { erro: pp.erro };
        if (pp.negado) return respostaDoEscopo({ status: 403 });
        const filtros = { status: 'em_aberto', limite: PAGINA, ...(pp.pop_id ? { pop_id: pp.pop_id } : {}), ...(texto(cursor) ? { cursor: texto(cursor) } : {}) };
        const r = await lembrar(`os:${chaveEscopo(req)}:${JSON.stringify(filtros)}`, TTL.atendimento, () =>
            d.os.criarOs({ db, agora, popPorId: d.popRede.popPorId }).listar(filtros, { popIds: pp.popIds }))
            .catch(erroDoAtendimento);
        if (r.erro) return r;
        return {
            mostrando: r.itens.length,
            proximo_cursor: r.proximo || null,
            ordens: r.itens.map((o) => ({
                numero: o.numero ?? null,
                status: o.status,
                motivo: o.motivo ?? null,
                prioridade: o.prioridade ?? null,
                cliente: o.cliente_nome ?? o.contato?.nome ?? null,
                pop: o.pop ?? null,
                tecnico: o.tecnico_nome ?? null,
                agenda_data: o.agenda_data ?? null,
                atrasada: Boolean(o.atrasada),
                descricao: semNumeroLongo(corta(o.descricao)),
            })),
        };
    }

    // ── numeros do painel (GET /api/gestao/metricas) ──
    async function numerosDoPainel(_entrada, contexto) {
        const req = await reqDe(contexto);
        // metricasPainel ja tem cache pela rodada da copia + dia (1 leitura quando nada mudou).
        const m = d.recortarMetricas(req, await d.metricas.metricasPainel(db, { agora: agora() }));
        const linha = (p) => {
            const o = {};
            for (const k of ['nome', 'online', 'ativos', 'suspensos', 'contratos', 'inadimplentes', 'valor_vencido', 'recebido_mes', 'pagamentos_mes']) {
                if (p && p[k] !== undefined) o[k] = p[k];
            }
            return o;
        };
        return {
            pops: (m.pops || []).map(linha),
            totais: linha(m.totais),
            // Quedas/sinal nao saem daqui (dependem da coleta de rede): o modelo usa quedasDoDia.
            sem_dado: m.sem_dado || [],
            aviso: 'Quedas e ONUs com sinal critico nao estao disponiveis nesta ferramenta: para quedas use quedasDoDia.',
            online_origem: m.online_origem ?? 'copia',
            online_em: m.online_em ?? m.sessoes_em ?? null,
            copia_em: m.copia_em ?? null,
            mes: m.mes ?? null,
            regua_inadimplente_dias: m.tolerancia_dias ?? null,
            ...(escopo.podeVerDinheiro(req) ? {} : { valores_ocultos: true }),
            ...(m.truncado ? { truncado: true } : {}),
        };
    }

    const implementacoes = {
        onusSemAutorizacao,
        foraAgora: (e, c) => quedas(e, c, true),
        quedasDoDia: (e, c) => quedas(e, c, false),
        clientesPorSituacao,
        promessasPagamento,
        ocorrenciasAbertas,
        ordensServicoAbertas,
        numerosDoPainel,
    };

    return { definicoes: DEFINICOES, implementacoes };
}

module.exports = { criarFerramentasPainel, DEFINICOES_PAINEL: DEFINICOES, SITUACOES, PAGINA, ACESSO_NENHUM };
