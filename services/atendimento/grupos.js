// services/atendimento/grupos.js
// =====================================================
// Fatia E5 (issue #39): ocorrencia de grupo a partir de uma queda aberta na
// Rede (POP ou PON), criacao de ocorrencias filhas em lote (sem duplicar quem
// ja tem ocorrencia aberta do mesmo motivo), encerramento em lote pela mae e
// controle de 410 nas rotas antigas (ATENDIMENTO_LEGADO_DESLIGADO).
//
// Orcamento do Firestore (plano Spark):
//   - teto de filhas por grupo (padrao 300; acima disso = 400 grupo_muito_grande);
//   - escrita em batch de ate 200 filhas (400 escritas: doc + evento <= 500);
//   - toda leitura usa getAll ou where + limit (nunca varre colecao inteira);
//   - contador de protocolos reservado numa unica transacao junto da mae.
// =====================================================
'use strict';

const CFG = require('./config');
const OC = require('./ocorrencias');
const popNome = require('../popNome');

const {
    COLECAO, CONTADORES, SUB_EVENTOS, TRAVAS_GRUPO, TRANSICOES, ID_SEGURO,
    erro, texto, hash, idDaChave, quem, exigirChave, exigirVersao,
    doCadastro, publico, protocoloDe, anoBrt, prazoDe,
} = OC;

const TETO_FILHAS_PADRAO = 300;
const LOTE_BATCH = 200;          // 200 filhas * 2 escritas (doc + evento) = 400 <= 500
const LOTE_TX_ENCERRAR = 20;     // concorrencia limitada nas transacoes de encerramento por filha
const LOTE_GETALL = 100;
const LOTE_IN = 30;
const LOTE_DEDUP = 150;
const LOTE_LEITURA_FILHAS = 300;
const MAX_PAGINAS_FILHAS = 10;
const POR_VALIDOS = ['pon', 'pop'];

// Flag da fatia E5: desligada por padrao. Ligada (true), escrita nas rotas antigas de
// instalacao e chamados responde 410 Gone (GET/HEAD/OPTIONS seguem 200).
const legadoDesligado = () => process.env.ATENDIMENTO_LEGADO_DESLIGADO === 'true';

const ROTA_INSTALACOES = /^\/api\/instalacoes(?:-agendadas)?(\/|$)/i;
const ROTA_CHAMADOS = /^\/api\/chamados(\/|$)/i;
const ROTA_CONVERSA_CHAMADO = /^\/api\/conversas\/[^/]+\/chamado\/?$/i;
const METODOS_LEITURA = ['GET', 'HEAD', 'OPTIONS'];

/**
 * Rota antiga que responde 410 quando ATENDIMENTO_LEGADO_DESLIGADO=true.
 * Leitura (GET/HEAD/OPTIONS) continua 200 para historico, igual aos chamados.
 * Devolve `{ erro, substituta }` ou null se a rota continua ativa.
 */
function rotaLegadoBloqueada(metodo, caminho) {
    const c = String(caminho || '');
    const m = String(metodo || '').toUpperCase();
    if (METODOS_LEITURA.includes(m)) return null;
    if (ROTA_INSTALACOES.test(c)) {
        return {
            erro: 'Escrita na rota antiga de instalacoes desativada. Use o cadastro (wizard) e OS de instalacao.',
            substituta: '/api/atendimento/contratos/:id/instalacao',
        };
    }
    if (ROTA_CHAMADOS.test(c) || ROTA_CONVERSA_CHAMADO.test(c)) {
        return {
            erro: 'Escrita em chamados antigos desativada. Use /api/atendimento/ocorrencias.',
            substituta: '/api/atendimento/ocorrencias',
        };
    }
    return null;
}

const idDaFilha = (maeId, indice) => `${maeId}-f${String(indice + 1).padStart(3, '0')}`;
const variantesId = (id) => (/^\d+$/.test(id) ? [id, Number(id)] : [id]);
const ehAlreadyExists = (e) => Boolean(e) && (
    e.code === 6
    || String(e.code || '').toUpperCase() === 'ALREADY_EXISTS'
    || String(e.code || '').toLowerCase() === 'already-exists'
    || /\bALREADY_EXISTS\b/i.test(String(e.message || ''))
);
const popDaOcorrencia = (dados) => {
    if (dados.pop_id !== null && dados.pop_id !== undefined) {
        return { id: String(dados.pop_id), docId: String(dados.pop_id), nome: dados.pop ?? null };
    }
    if (dados.pop) return { nome: dados.pop };
    return null;
};
const travaIdDe = (por, alvo, pop) => {
    const popChave = pop?.docId ? `id:${String(pop.docId)}` : popNome.semAcento(pop?.nome || '');
    const chave = por === 'pop'
        ? { por: 'pop', pop: popChave || popNome.semAcento(alvo || '') }
        : { por: 'pon', pon: popNome.semAcento(alvo || ''), pop: popChave };
    return `t_${hash(chave)}`;
};

/** Le varios documentos por id em lotes de 100 (getAll). Nunca chama getAll vazio. */
async function lerPorIds(db, colecao, ids) {
    const mapa = new Map();
    const unicos = [...new Set((ids || []).map((x) => String(x ?? '').trim()).filter((x) => ID_SEGURO.test(x)))];
    for (let i = 0; i < unicos.length; i += LOTE_GETALL) {
        const refs = unicos.slice(i, i + LOTE_GETALL).map((id) => db.collection(colecao).doc(id));
        const docs = await db.getAll(...refs);
        for (const d of docs) if (d.exists) mapa.set(d.id, d.data() || {});
    }
    return mapa;
}

/** Resumo enxuto de uma filha para a resposta da abertura em lote. */
function resumoFilha(id, d) {
    return {
        id,
        protocolo: d.protocolo ?? null,
        contrato_id: d.contrato_id ?? null,
        cliente_id: d.cliente_id ?? null,
        login: d.login ?? null,
        pop_id: d.pop_id ?? null,
        status: d.status ?? null,
    };
}

/** Consulta `cad_contratos` e `cad_servicos` em lote para enriquecer os eventos da queda. */
async function resolverCadastro(db, eventos) {
    const sgpIds = [...new Set(eventos.map((e) => (e.contrato_id === null || e.contrato_id === undefined ? '' : String(e.contrato_id).trim())).filter((id) => ID_SEGURO.test(id)))];
    const porDocId = await lerPorIds(db, 'cad_contratos', sgpIds);

    // Contratos cujo id do SGP esta no campo `sgp_contrato_id` (nascidos no wizard).
    const faltamSgp = sgpIds.filter((id) => !porDocId.has(id));
    const porSgpId = new Map();
    for (let i = 0; i < faltamSgp.length; i += 15) {
        const bloco = faltamSgp.slice(i, i + 15).flatMap(variantesId).slice(0, LOTE_IN);
        if (!bloco.length) continue;
        const snap = await db.collection('cad_contratos').where('sgp_contrato_id', 'in', bloco).limit(bloco.length * 2).get();
        for (const d of snap.docs) {
            const dados = d.data() || {};
            const k = dados.sgp_contrato_id === undefined || dados.sgp_contrato_id === null ? '' : String(dados.sgp_contrato_id);
            if (k && !porSgpId.has(k)) porSgpId.set(k, { id: d.id, dados });
        }
    }

    // Eventos ainda sem contrato resolvido: tentar casar pelo login em `cad_servicos`.
    const loginsFaltam = [...new Set(eventos
        .filter((e) => {
            const cid = e.contrato_id === null || e.contrato_id === undefined ? '' : String(e.contrato_id).trim();
            return (!cid || (!porDocId.has(cid) && !porSgpId.has(cid))) && typeof e.login === 'string' && e.login.trim();
        })
        .map((e) => e.login.trim().toLowerCase()))];

    const contratoPorLogin = new Map();
    const idsExtras = [];
    for (let i = 0; i < loginsFaltam.length; i += LOTE_IN) {
        const bloco = loginsFaltam.slice(i, i + LOTE_IN);
        const snap = await db.collection('cad_servicos').where('login_min', 'in', bloco).limit(bloco.length * 2).get();
        for (const d of snap.docs) {
            const s = d.data() || {};
            const l = typeof s.login_min === 'string' ? s.login_min : (typeof s.login === 'string' ? s.login.trim().toLowerCase() : '');
            const cid = s.contrato_id === undefined || s.contrato_id === null ? '' : String(s.contrato_id).trim();
            if (l && cid && !contratoPorLogin.has(l)) {
                contratoPorLogin.set(l, cid);
                if (!porDocId.has(cid)) idsExtras.push(cid);
            }
        }
    }
    const extras = await lerPorIds(db, 'cad_contratos', idsExtras);
    for (const [id, dados] of extras) porDocId.set(id, dados);

    return (evento) => {
        const sgpId = evento.contrato_id === null || evento.contrato_id === undefined ? '' : String(evento.contrato_id).trim();
        const login = typeof evento.login === 'string' && evento.login.trim() ? evento.login.trim().toLowerCase() : null;
        if (sgpId && porDocId.has(sgpId)) return { contratoId: sgpId, contrato: porDocId.get(sgpId), login };
        if (sgpId && porSgpId.has(sgpId)) {
            const r = porSgpId.get(sgpId);
            return { contratoId: r.id, contrato: r.dados, login };
        }
        if (login && contratoPorLogin.has(login)) {
            const cid = contratoPorLogin.get(login);
            if (porDocId.has(cid)) return { contratoId: cid, contrato: porDocId.get(cid), login };
        }
        return { contratoId: null, contrato: null, login };
    };
}

/** Pagina uma consulta com `limit` + `startAfter` ate esgotar os resultados. */
async function consultarPaginado(baseQuery, lote, aoLer) {
    let cursor = null;
    for (;;) {
        let q = baseQuery;
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(lote).get();
        for (const d of snap.docs) aoLer(d);
        if (snap.size < lote) break;
        cursor = snap.docs[snap.docs.length - 1];
    }
}

/**
 * Busca ocorrencias ABERTAS do mesmo `tipo` para os clientes afetados.
 * Cada consulta filtra `tipo`, usa `where` + `limit` paginado ate esgotar e tem
 * indice composto em firestore.indexes.json.
 */
async function jaTemAbertaMesmoMotivo(db, afetados, tipoId) {
    const contratosAbertos = new Set();
    const clientesSemContratoAbertos = new Set();
    const loginsAbertos = new Set();

    const contratoIds = [...new Set(afetados.map((a) => a.contrato_id).filter(Boolean))];
    for (let i = 0; i < contratoIds.length; i += LOTE_IN) {
        const bloco = contratoIds.slice(i, i + LOTE_IN);
        const base = db.collection(COLECAO)
            .where('contrato_id', 'in', bloco)
            .where('em_aberto', '==', true)
            .where('tipo', '==', tipoId);
        await consultarPaginado(base, LOTE_DEDUP, (d) => {
            const o = d.data() || {};
            if (o.tipo === tipoId && o.contrato_id) contratosAbertos.add(String(o.contrato_id));
        });
    }

    const clienteIds = [...new Set(afetados.filter((a) => a.cliente_id && (!a.contrato_id || !contratosAbertos.has(a.contrato_id))).map((a) => a.cliente_id))];
    for (let i = 0; i < clienteIds.length; i += LOTE_IN) {
        const bloco = clienteIds.slice(i, i + LOTE_IN);
        const base = db.collection(COLECAO)
            .where('cliente_id', 'in', bloco)
            .where('em_aberto', '==', true)
            .where('tipo', '==', tipoId);
        await consultarPaginado(base, LOTE_DEDUP, (d) => {
            const o = d.data() || {};
            // Ocorrencia aberta a nivel de cliente (sem contrato) cobre qualquer contrato dele.
            if (o.tipo === tipoId && o.cliente_id && !o.contrato_id) clientesSemContratoAbertos.add(String(o.cliente_id));
        });
    }

    const logins = [...new Set(afetados.filter((a) => !a.contrato_id && !a.cliente_id && a.login).map((a) => a.login))];
    for (let i = 0; i < logins.length; i += LOTE_IN) {
        const bloco = logins.slice(i, i + LOTE_IN);
        const base = db.collection(COLECAO)
            .where('login', 'in', bloco)
            .where('em_aberto', '==', true)
            .where('tipo', '==', tipoId);
        await consultarPaginado(base, LOTE_DEDUP, (d) => {
            const o = d.data() || {};
            if (o.tipo === tipoId && o.login) loginsAbertos.add(String(o.login).toLowerCase());
        });
    }

    return (a) => {
        if (a.contrato_id && contratosAbertos.has(a.contrato_id)) return true;
        if (a.cliente_id && clientesSemContratoAbertos.has(a.cliente_id)) return true;
        if (!a.contrato_id && !a.cliente_id && a.login && loginsAbertos.has(a.login)) return true;
        return false;
    };
}

/**
 * @param {object} deps
 *   db           Firestore
 *   sse          { notificar(recurso) } (opcional)
 *   agora        () => ms
 *   popPorId     (db, id) => { id, docId, nome } | null
 *   listarQuedas (db, opts) => resultado de services/gestao/rede.listarQuedas
 *   tetoFilhas   teto de filhas por grupo (padrao 300)
 */
function criarGrupos({ db, sse = null, agora = () => Date.now(), popPorId = null, listarQuedas, tetoFilhas = TETO_FILHAS_PADRAO } = {}) {
    const col = () => db.collection(COLECAO);
    const avisar = () => { try { sse?.notificar('ocorrencias'); } catch (_) { /* aviso nao derruba escrita */ } };
    const idValido = (id) => {
        if (!ID_SEGURO.test(String(id ?? ''))) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        return String(id);
    };

    const nomePopPorId = async (popId, listaPops) => {
        if (popId === null || popId === undefined) return null;
        const s = String(popId);
        const daLista = listaPops?.pops?.find((p) => String(p.docId) === s || String(p.id) === s);
        if (daLista) return daLista;
        if (popPorId) return popPorId(db, s);
        return { id: s, docId: s, nome: null };
    };

    /**
     * Grava com `create` (nunca `set`, para nao sobrescrever filha ja mexida) apenas
     * as filhas que ainda nao existem no banco, em batches de ate 200 filhas (400 escritas
     * <= 500), e marca a mae como `estado_grupo: 'completo'` somente apos o ultimo batch.
     * So atua se a mae estiver `em_aberto`.
     */
    async function gravarFilhasFaltantes(maeRef, maeDados, existentesMap = new Map()) {
        if (maeDados.em_aberto !== true) return new Map();
        const plano = Array.isArray(maeDados._filhas_plano) ? maeDados._filhas_plano : [];
        const faltam = plano.filter((item) => !existentesMap.has(item.id));
        const criada = maeDados.criada_em;
        const criadaMs = Date.parse(criada) || agora();
        const novas = new Map();

        const prepararFilha = (item) => {
            const fRef = col().doc(item.id);
            const fDados = {
                protocolo: item.protocolo,
                cliente_id: item.cliente_id ?? null,
                contrato_id: item.contrato_id ?? null,
                login: item.login ?? null,
                tipo: maeDados.tipo,
                setor: maeDados.setor,
                origem: maeDados.origem,
                prioridade: maeDados.prioridade,
                classificacoes: maeDados.classificacoes || [],
                descricao: maeDados.descricao,
                obs_interna: maeDados.obs_interna ?? null,
                contato: { nome: item.nome ?? item.login ?? null, telefone: null },
                conversa_numero: null,
                pop_id: item.pop_id ?? null,
                pop: item.pop ?? null,
                prazo_em: maeDados.prazo_em,
                status: 'aberta',
                em_aberto: true,
                responsavel_id: null,
                responsavel_nome: null,
                os_ids: [],
                eh_grupo: false,
                grupo_id: maeRef.id,
                solucao: null,
                motivo_cancelamento: null,
                criada_por: maeDados.criada_por,
                criada_em: criada,
                atualizada_em: criada,
                encerrada_em: null,
                legado: null,
                versao: 1,
            };
            const evRef = fRef.collection(SUB_EVENTOS).doc(`e${criadaMs}-aberta`);
            const evDados = {
                tipo: 'aberta', para: 'aberta', texto: null, grupo_id: maeRef.id, por: maeDados.criada_por, em: criada,
            };
            return { item, fRef, fDados, evRef, evDados };
        };

        for (let offset = 0; offset < faltam.length; offset += LOTE_BATCH) {
            const fatia = faltam.slice(offset, offset + LOTE_BATCH).map(prepararFilha);
            const batch = db.batch();
            for (const { fRef, fDados, evRef, evDados } of fatia) {
                batch.create(fRef, fDados);
                batch.create(evRef, evDados);
            }
            try {
                await batch.commit();
                for (const { item, fDados } of fatia) novas.set(item.id, fDados);
            } catch (e) {
                if (!ehAlreadyExists(e)) throw e;
                // Alguma filha da fatia ja existe no banco: cria uma a uma com `create`
                // (doc + evento atomicos) e ignora ALREADY_EXISTS sem sobrescrever.
                for (const { item, fRef, fDados, evRef, evDados } of fatia) {
                    const mini = db.batch();
                    mini.create(fRef, fDados);
                    mini.create(evRef, evDados);
                    try {
                        await mini.commit();
                        novas.set(item.id, fDados);
                    } catch (itemErr) {
                        if (!ehAlreadyExists(itemErr)) throw itemErr;
                    }
                }
            }
        }

        if (maeDados.estado_grupo !== 'completo') {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(maeRef);
                if (!snap.exists) return;
                const atual = snap.data() || {};
                if (atual.em_aberto !== true || atual.estado_grupo === 'completo') return;
                tx.update(maeRef, { estado_grupo: 'completo', _filhas_plano: null });
            });
        }
        return novas;
    }

    /**
     * Abre ocorrencia de grupo (mae) a partir de uma queda aberta na Rede (POP ou PON),
     * criando em lote as ocorrencias filhas dos clientes afetados (sem duplicar quem ja
     * tem ocorrencia aberta do mesmo motivo). Idempotente por `chave`.
     */
    async function abrirGrupo(corpo = {}, ator = null, { podePop = () => true, restrito = false } = {}) {
        exigirChave(corpo);
        const pon = texto(corpo.pon, 100) || null;
        const popInput = corpo.pop === undefined || corpo.pop === null || String(corpo.pop).trim() === ''
            ? null : String(corpo.pop).trim().slice(0, 100);
        const porBruto = corpo.por === undefined || corpo.por === null || corpo.por === ''
            ? (pon ? 'pon' : (popInput ? 'pop' : 'pon'))
            : String(corpo.por).trim().toLowerCase();
        if (!POR_VALIDOS.includes(porBruto)) throw erro(400, 'por_invalido', `por: ${POR_VALIDOS.join(' | ')}`);
        if (porBruto === 'pon' && !pon) throw erro(400, 'alvo_obrigatorio', 'Informe a PON da queda (pon)');
        if (porBruto === 'pop' && !popInput) throw erro(400, 'alvo_obrigatorio', 'Informe o POP da queda (pop)');

        const criarFilhas = corpo.criar_filhas === undefined ? true : corpo.criar_filhas;
        if (typeof criarFilhas !== 'boolean') throw erro(400, 'criar_filhas_invalido', 'criar_filhas deve ser true ou false');

        const agoraMs = agora();
        const cfg = await CFG.lerTudo(db, agoraMs);
        const tipo = doCadastro(cfg.tipos, String(corpo.tipo ?? 'sem_conexao'), 'tipo');
        const setor = doCadastro(cfg.setores, String(corpo.setor ?? tipo.setor_padrao ?? ''), 'setor').id;
        const origem = doCadastro(cfg.origens, String(corpo.origem ?? 'rede'), 'origem').id;
        const prioridade = corpo.prioridade === undefined ? (tipo.prioridade_padrao || 'alta') : corpo.prioridade;
        if (!CFG.PRIORIDADES.includes(prioridade)) throw erro(400, 'prioridade_invalida', `prioridade: ${CFG.PRIORIDADES.join(' | ')}`);

        let classificacoes;
        if (corpo.classificacoes === undefined) {
            classificacoes = porBruto === 'pon' && cfg.classificacoes.some((c) => c.id === 'queda_pon' && c.ativo !== false)
                ? ['queda_pon'] : [];
        } else {
            if (!Array.isArray(corpo.classificacoes) || corpo.classificacoes.length > 10) {
                throw erro(400, 'cadastro_invalido', 'classificacoes: lista de ate 10');
            }
            classificacoes = [...new Set(corpo.classificacoes.map((t) => doCadastro(cfg.classificacoes, String(t), 'classificacoes').id))];
        }
        const descricaoInformada = texto(corpo.descricao, 2000) || null;
        const obsInterna = texto(corpo.obs_interna, 2000) || null;

        const corpoHash = hash({
            por: porBruto,
            pon: pon ? popNome.semAcento(pon) : null,
            pop: popInput ? popNome.semAcento(popInput) : null,
            tipo: tipo.id, setor, origem, prioridade, classificacoes,
            descricao: descricaoInformada, obs_interna: obsInterna, criar_filhas: criarFilhas,
        });
        const maeId = idDaChave('g', ator, corpo.chave);
        const maeRef = col().doc(maeId);

        // Idempotencia rapida antes de ler a queda: repetir depois que a queda voltou
        // devolve o mesmo resultado; se a mae ficou em `montando`, completa as filhas faltantes.
        const montarRepetido = async (dados) => {
            if (restrito && !podePop(popDaOcorrencia(dados))) {
                throw erro(403, 'pop_negado', 'POP fora do seu acesso');
            }
            if (dados.corpo_hash !== corpoHash) {
                throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outros dados: gere uma chave nova.');
            }
            const filhasIdsSalvas = Array.isArray(dados.filhas_ids) ? dados.filhas_ids : [];
            const filhasMap = await lerPorIds(db, COLECAO, filhasIdsSalvas);
            let dadosFinais = dados;
            const precisaCompletar = dados.em_aberto === true && (
                dados.estado_grupo === 'montando'
                || (Array.isArray(dados._filhas_plano) && dados._filhas_plano.length > 0 && filhasMap.size < filhasIdsSalvas.length)
            );
            if (precisaCompletar) {
                const novas = await gravarFilhasFaltantes(maeRef, dados, filhasMap);
                for (const [fid, fd] of novas) filhasMap.set(fid, fd);
                const faltamLer = filhasIdsSalvas.filter((fid) => !filhasMap.has(fid));
                if (faltamLer.length) {
                    const existentesAgora = await lerPorIds(db, COLECAO, faltamLer);
                    for (const [fid, fd] of existentesAgora) filhasMap.set(fid, fd);
                }
                dadosFinais = { ...dados, estado_grupo: 'completo', _filhas_plano: null };
                avisar();
            }
            const filhas = filhasIdsSalvas.filter((fid) => filhasMap.has(fid)).map((fid) => resumoFilha(fid, filhasMap.get(fid)));
            const g = dadosFinais.grupo || {};
            return {
                ok: true,
                repetido: true,
                ocorrencia: publico(maeId, dadosFinais, agora()),
                resumo: {
                    total_afetados: g.total_afetados ?? 0,
                    filhas_criadas: g.filhas_criadas ?? filhas.length,
                    ignoradas_duplicadas: g.ignoradas_duplicadas ?? 0,
                    ignoradas: g.ignoradas ?? 0,
                },
                filhas,
            };
        };

        const jaExiste = await maeRef.get();
        if (jaExiste.exists) return montarRepetido(jaExiste.data() || {});

        // Lista conhecida de POPs pela regra unica (services/popNome.js).
        const listaPops = await popNome.carregarLista(db);
        const resolverPopTexto = (valor) => {
            if (!valor) return null;
            if (listaPops.pops.length) return popNome.resolverNaLista(valor, listaPops);
            return { id: null, docId: null, nome: String(valor) };
        };

        let popFiltro = null;
        if (popInput) {
            popFiltro = resolverPopTexto(popInput);
            if (!popFiltro) throw erro(400, 'pop_desconhecido', 'POP desconhecido');
            if (restrito && !podePop(popFiltro)) throw erro(403, 'pop_negado', 'POP fora do seu acesso');
        }

        if (typeof listarQuedas !== 'function') throw new Error('listarQuedas nao configurado');
        const popQuery = popFiltro?.docId ? popNome.marcarDocId(popFiltro.docId) : (popInput || undefined);
        const quedas = await listarQuedas(db, { abertas: true, por: porBruto, pop: popQuery, agora: agoraMs });
        if (quedas?.erro) throw erro(400, quedas.erro, 'Nao foi possivel ler as quedas abertas');

        const grupos = Array.isArray(quedas?.grupos) ? quedas.grupos : [];
        let grupo = null;
        if (porBruto === 'pon') {
            const alvoNorm = popNome.semAcento(pon);
            grupo = grupos.find((g) => popNome.semAcento(g.chave) === alvoNorm) || null;
            if (!grupo) {
                const sufixos = grupos.filter((g) => popNome.semAcento(g.chave).endsWith(`/${alvoNorm}`));
                if (sufixos.length === 1) grupo = sufixos[0];
                else if (sufixos.length > 1) {
                    throw erro(409, 'pon_ambigua', 'Mais de uma PON aberta casa com este codigo; informe a OLT/PON ou o POP', {
                        opcoes: sufixos.map((g) => g.chave),
                    });
                }
            }
        } else {
            const abertos = grupos.filter((g) => g.abertos > 0 && g.chave !== 'sem_dado');
            grupo = abertos.length === 1 ? abertos[0] : (abertos.find((g) => {
                const p = resolverPopTexto(g.chave);
                return p && popFiltro && String(p.docId ?? p.nome) === String(popFiltro.docId ?? popFiltro.nome);
            }) || null);
        }

        const eventosAbertos = (grupo?.eventos || []).filter((e) => !e.voltou_em);
        if (!grupo || !eventosAbertos.length) {
            throw erro(404, 'queda_nao_encontrada', 'Nenhuma queda aberta encontrada para esta PON/POP');
        }

        // Escopo de POP derivado dos eventos da queda (nunca confiado do corpo).
        const popsEventos = new Map();
        for (const e of eventosAbertos) {
            const p = resolverPopTexto(e.pop);
            if (restrito && (!p || !podePop(p))) {
                throw erro(403, 'pop_negado', 'Queda pertence a um POP fora do seu acesso');
            }
            if (p) popsEventos.set(String(p.docId ?? popNome.semAcento(p.nome)), p);
        }
        let maePop = popFiltro;
        if (!maePop && popsEventos.size === 1) maePop = [...popsEventos.values()][0];
        if (restrito && (!maePop || !podePop(maePop))) {
            throw erro(403, 'pop_negado', 'Queda fora do seu POP');
        }

        // Deduplicacao rapida da mae por alvo (POP/PON) antes de ler cadastro/dedup.
        const alvoCanonico = porBruto === 'pon' ? grupo.chave : (maePop?.nome || grupo.chave);
        const travaId = travaIdDe(porBruto, alvoCanonico, maePop);
        const travaRef = db.collection(TRAVAS_GRUPO).doc(travaId);
        const travaPrevia = await travaRef.get();
        if (travaPrevia.exists) {
            const abertaId = travaPrevia.data()?.ocorrencia_id || null;
            if (abertaId) {
                const maeAberta = await col().doc(abertaId).get();
                if (maeAberta.exists && maeAberta.data()?.eh_grupo === true && maeAberta.data()?.em_aberto === true) {
                    throw erro(409, 'grupo_ja_aberto', 'Ja existe uma ocorrencia de grupo aberta para esta queda', {
                        ocorrencia_id: abertaId,
                        protocolo: maeAberta.data()?.protocolo ?? null,
                    });
                }
            }
        }

        // Deduplica eventos do mesmo cliente/contrato dentro da propria queda.
        const unicosEvento = [];
        const vistosEvento = new Set();
        for (const e of eventosAbertos) {
            const cid = e.contrato_id === null || e.contrato_id === undefined ? '' : String(e.contrato_id).trim();
            const login = typeof e.login === 'string' && e.login.trim() ? e.login.trim().toLowerCase() : '';
            const k = cid ? `k:${cid}` : (login ? `l:${login}` : `e:${e.id}`);
            if (vistosEvento.has(k)) continue;
            vistosEvento.add(k);
            unicosEvento.push(e);
        }

        if (criarFilhas && unicosEvento.length > tetoFilhas) {
            throw erro(400, 'grupo_muito_grande',
                `Queda com ${unicosEvento.length} clientes afetados excede o teto de ${tetoFilhas} filhas por grupo. Use criar_filhas: false para abrir somente a ocorrencia mae.`,
                { total_afetados: unicosEvento.length, teto: tetoFilhas });
        }

        // Enriquece com `cad_contratos` / `cad_servicos` em lote e confere o POP de cada contrato.
        const casar = criarFilhas ? await resolverCadastro(db, unicosEvento) : null;
        const afetados = [];
        let ignoradas = 0;
        const vistosContrato = new Set();
        const vistosLoginSemContrato = new Set();
        for (const e of unicosEvento) {
            if (!criarFilhas) {
                afetados.push({
                    contrato_id: null,
                    cliente_id: null,
                    login: typeof e.login === 'string' && e.login.trim() ? e.login.trim().toLowerCase() : null,
                    pop_id: maePop?.docId ?? null,
                    pop: maePop?.nome ?? (e.pop || null),
                });
                continue;
            }
            const res = casar(e);
            const c = res.contrato;
            const contratoId = res.contratoId;
            const clienteId = c?.cliente_id !== undefined && c?.cliente_id !== null && String(c.cliente_id).trim() !== ''
                ? String(c.cliente_id).trim() : null;
            // Evento sem contrato, cliente nem login nao cria filha orfa; conta em `ignoradas`.
            if (!contratoId && !clienteId && !res.login) {
                ignoradas++;
                continue;
            }
            if (contratoId && vistosContrato.has(contratoId)) continue;
            if (contratoId) vistosContrato.add(contratoId);
            if (!contratoId && res.login) {
                if (vistosLoginSemContrato.has(res.login)) continue;
                vistosLoginSemContrato.add(res.login);
            }

            const popIdContrato = c?.pop_id !== undefined && c?.pop_id !== null ? String(c.pop_id) : null;
            const popContrato = popIdContrato ? await nomePopPorId(popIdContrato, listaPops) : null;
            const popFinal = popContrato || resolverPopTexto(e.pop) || maePop;
            if (restrito && (!popFinal || !podePop(popFinal))) {
                throw erro(403, 'pop_negado', 'Queda contem cliente de um POP fora do seu acesso');
            }
            afetados.push({
                contrato_id: contratoId,
                cliente_id: clienteId,
                login: res.login,
                pop_id: popIdContrato ?? popFinal?.docId ?? maePop?.docId ?? null,
                pop: popFinal?.nome ?? maePop?.nome ?? (e.pop || null),
            });
        }

        const totalAfetados = afetados.length + ignoradas;
        let aCriar = [];
        let ignoradasDuplicadas = 0;
        if (criarFilhas && afetados.length) {
            const duplicado = await jaTemAbertaMesmoMotivo(db, afetados, tipo.id);
            for (const a of afetados) {
                if (duplicado(a)) ignoradasDuplicadas++;
                else aCriar.push(a);
            }
        }

        // Nomes dos clientes so para quem vai realmente ganhar filha (em lotes de 100).
        const clientesMap = aCriar.length
            ? await lerPorIds(db, 'cad_clientes', aCriar.map((a) => a.cliente_id).filter(Boolean))
            : new Map();

        const criadaMs = agora();
        const criada = new Date(criadaMs).toISOString();
        const ano = anoBrt(criadaMs);
        const prazo = prazoDe(criada, prioridade, cfg.sla);
        const autor = quem(ator);
        const descricao = descricaoInformada || (porBruto === 'pon'
            ? `Queda em massa na PON ${grupo.chave} (${totalAfetados} clientes fora)`
            : `Queda em massa no POP ${maePop?.nome || grupo.chave} (${totalAfetados} clientes fora)`);
        const filhasIds = aCriar.map((_, i) => idDaFilha(maeId, i));
        const loginsAfetados = afetados.map((a) => a.login).filter(Boolean).slice(0, tetoFilhas);
        const contRef = db.collection(CONTADORES).doc(String(ano));

        const infoGrupo = {
            por: porBruto,
            alvo: alvoCanonico,
            pon: porBruto === 'pon' ? grupo.chave : null,
            pop: maePop?.nome ?? null,
            rua_provavel: grupo.rua_provavel ?? null,
            total_afetados: totalAfetados,
            filhas_criadas: aCriar.length,
            ignoradas_duplicadas: ignoradasDuplicadas,
            ignoradas,
            logins_afetados: loginsAfetados,
        };

        // Transacao unica: confere idempotencia e trava por alvo (duas pessoas ao mesmo tempo),
        // reserva a faixa contigua de protocolos e grava a mae em `montando` (quando ha filhas).
        const txRes = await db.runTransaction(async (tx) => {
            const ja = await tx.get(maeRef);
            if (ja.exists) return { repetido: true, dados: ja.data() || {} };

            const trava = await tx.get(travaRef);
            if (trava.exists) {
                const abertaId = trava.data()?.ocorrencia_id || null;
                if (abertaId) {
                    const maeAberta = await tx.get(col().doc(abertaId));
                    if (maeAberta.exists && maeAberta.data()?.eh_grupo === true && maeAberta.data()?.em_aberto === true) {
                        throw erro(409, 'grupo_ja_aberto', 'Ja existe uma ocorrencia de grupo aberta para esta queda', {
                            ocorrencia_id: abertaId,
                            protocolo: maeAberta.data()?.protocolo ?? null,
                        });
                    }
                }
            }

            const cont = await tx.get(contRef);
            const inicio = Number(cont.exists ? cont.data()?.ultimo ?? 0 : 0) + 1;
            const novoUltimo = inicio + aCriar.length; // 1 (mae) + aCriar.length (filhas) -> inicio + aCriar.length
            const planoFilhas = aCriar.map((item, idx) => ({
                id: filhasIds[idx],
                protocolo: protocoloDe(ano, inicio + 1 + idx),
                cliente_id: item.cliente_id,
                contrato_id: item.contrato_id,
                login: item.login,
                pop_id: item.pop_id,
                pop: item.pop,
                nome: (item.cliente_id ? (clientesMap.get(item.cliente_id)?.nome ?? null) : null) || item.login || null,
            }));
            const maeDados = {
                protocolo: protocoloDe(ano, inicio),
                cliente_id: null, contrato_id: null, login: null,
                tipo: tipo.id, setor, origem, prioridade, classificacoes, descricao,
                obs_interna: obsInterna,
                contato: { nome: null, telefone: null }, conversa_numero: null,
                pop_id: maePop?.docId ?? null, pop: maePop?.nome ?? null,
                prazo_em: prazo,
                status: 'aberta', em_aberto: true,
                responsavel_id: null, responsavel_nome: null,
                os_ids: [], eh_grupo: true, grupo_id: null,
                estado_grupo: planoFilhas.length ? 'montando' : 'completo',
                _filhas_plano: planoFilhas.length ? planoFilhas : null,
                trava_id: travaId,
                grupo: infoGrupo, filhas_ids: filhasIds,
                solucao: null, motivo_cancelamento: null,
                criada_por: autor, criada_em: criada, atualizada_em: criada, encerrada_em: null,
                legado: null, versao: 1, corpo_hash: corpoHash,
            };
            tx.set(contRef, { ultimo: novoUltimo, atualizado_em: criada });
            tx.set(maeRef, maeDados);
            tx.set(travaRef, {
                ocorrencia_id: maeId,
                por: porBruto,
                alvo: alvoCanonico,
                pop_id: maePop?.docId ?? null,
                criada_em: criada,
            });
            tx.set(maeRef.collection(SUB_EVENTOS).doc(`e${criadaMs}-aberta`), {
                tipo: 'aberta', para: 'aberta', texto: null,
                grupo: {
                    por: infoGrupo.por,
                    alvo: infoGrupo.alvo,
                    filhas_criadas: aCriar.length,
                    ignoradas_duplicadas: ignoradasDuplicadas,
                    ignoradas,
                },
                por: autor, em: criada,
            });
            return { repetido: false, dados: maeDados };
        });

        if (txRes.repetido) return montarRepetido(txRes.dados);

        // Grava as filhas em lotes de ate 200 (400 escritas <= 500) e so marca `completo` depois do ultimo batch.
        const novasMap = await gravarFilhasFaltantes(maeRef, txRes.dados);
        const faltamLer = filhasIds.filter((fid) => !novasMap.has(fid));
        if (faltamLer.length) {
            const existentes = await lerPorIds(db, COLECAO, faltamLer);
            for (const [fid, fd] of existentes) novasMap.set(fid, fd);
        }
        const maeFinal = { ...txRes.dados, estado_grupo: 'completo', _filhas_plano: null };
        const filhasCriadas = filhasIds.filter((fid) => novasMap.has(fid)).map((fid) => resumoFilha(fid, novasMap.get(fid)));

        avisar();
        return {
            ok: true,
            repetido: false,
            ocorrencia: publico(maeId, maeFinal, agora()),
            resumo: {
                total_afetados: totalAfetados,
                filhas_criadas: filhasCriadas.length,
                ignoradas_duplicadas: ignoradasDuplicadas,
                ignoradas,
            },
            filhas: filhasCriadas,
        };
    }

    /**
     * Encerra em lote as filhas ainda abertas (conferindo versao, em_aberto, TRANSICOES
     * e escopo de POP em transacao por filha) e fecha a mae por ultimo. Retry idempotente:
     * se a mae ja estiver encerrada com lote, pula a transacao dela e so varre as filhas
     * que ainda estiverem abertas.
     */
    async function encerrarEmLote(id, corpo = {}, ator = null, { podePop = () => true, restrito = false } = {}) {
        exigirVersao(corpo);
        const solucao = texto(corpo.solucao ?? corpo.motivo, 2000);
        if (solucao.length < 3) {
            throw erro(400, 'solucao_obrigatoria', 'Para encerrar em lote, escreva a solucao/motivo (minimo 3 caracteres)');
        }
        const maeRef = col().doc(idValido(id));
        const agoraMs = agora();
        const quando = new Date(agoraMs).toISOString();
        const autor = quem(ator);

        const maeSnap = await maeRef.get();
        if (!maeSnap.exists) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        const maeInicial = maeSnap.data() || {};
        if (restrito && !podePop(popDaOcorrencia(maeInicial))) {
            throw erro(403, 'pop_negado', 'POP fora do seu acesso');
        }
        if (!maeInicial.eh_grupo) {
            throw erro(409, 'nao_eh_grupo', 'Esta ocorrencia nao e uma ocorrencia de grupo');
        }
        if (maeInicial.estado_grupo === 'montando') {
            throw erro(409, 'grupo_montando', 'Ocorrencia de grupo ainda esta montando as filhas; repita a abertura para completar');
        }

        const maeJaEncerradaLote = maeInicial.status === 'encerrada' && maeInicial.encerrada_em_lote === true;
        if (!maeJaEncerradaLote) {
            if (corpo.versao !== Number(maeInicial.versao ?? 0)) {
                throw erro(409, 'versao', 'Alguem mudou esta ocorrencia agora. Recarregue e confira.', { atual: publico(maeRef.id, maeInicial, agora()) });
            }
            if (!(TRANSICOES[maeInicial.status] || []).includes('encerrada')) {
                throw erro(409, 'transicao_invalida', `De "${maeInicial.status}" nao vai para "encerrada"`, {
                    de: maeInicial.status, para: 'encerrada', permitidas: TRANSICOES[maeInicial.status] || [],
                });
            }
        }

        // Le as filhas paginando com `where` + `limit` (indice automatico em `grupo_id`).
        const filhasDocs = [];
        let cursor = null;
        for (let pag = 0; pag < MAX_PAGINAS_FILHAS; pag++) {
            let q = col().where('grupo_id', '==', maeRef.id);
            if (cursor) q = q.startAfter(cursor);
            const snap = await q.limit(LOTE_LEITURA_FILHAS).get();
            filhasDocs.push(...snap.docs);
            if (snap.size < LOTE_LEITURA_FILHAS) break;
            cursor = snap.docs[snap.docs.length - 1];
        }

        const abertas = [];
        let jaFechadas = 0;
        let foraDoEscopo = 0;
        for (const d of filhasDocs) {
            const dados = d.data() || {};
            if (restrito && !podePop(popDaOcorrencia(dados))) {
                foraDoEscopo++;
                continue;
            }
            if (dados.em_aberto === true) abertas.push({ id: d.id, ref: d.ref, dados });
            else jaFechadas++;
        }

        // Fecha as filhas PRIMEIRO: transacao por filha conferindo versao, em_aberto e TRANSICOES.
        let encerradas = 0;
        let puladas = 0;
        const puladasIds = [];
        const encerrarFilha = async (f) => {
            const versaoEsperada = Number(f.dados.versao ?? 0);
            const resultado = await db.runTransaction(async (tx) => {
                const snap = await tx.get(f.ref);
                if (!snap.exists) return 'pulada';
                const atual = snap.data() || {};
                if (restrito && !podePop(popDaOcorrencia(atual))) return 'fora_do_escopo';
                if (Number(atual.versao ?? 0) !== versaoEsperada) return 'pulada';
                if (atual.em_aberto !== true) return 'pulada';
                if (!(TRANSICOES[atual.status] || []).includes('encerrada')) return 'pulada';
                const novaVersao = versaoEsperada + 1;
                tx.update(f.ref, {
                    status: 'encerrada', em_aberto: false, solucao,
                    encerrada_em: quando, atualizada_em: quando,
                    versao: novaVersao, encerrada_em_lote: true,
                });
                tx.set(f.ref.collection(SUB_EVENTOS).doc(`e${agoraMs}-status-${novaVersao}`), {
                    tipo: 'status', de: atual.status, para: 'encerrada',
                    texto: solucao, grupo_id: maeRef.id, lote: true, por: autor, em: quando,
                });
                return 'encerrada';
            });
            if (resultado === 'encerrada') encerradas++;
            else if (resultado === 'fora_do_escopo') foraDoEscopo++;
            else {
                puladas++;
                puladasIds.push(f.id);
            }
        };

        for (let offset = 0; offset < abertas.length; offset += LOTE_TX_ENCERRAR) {
            const fatia = abertas.slice(offset, offset + LOTE_TX_ENCERRAR);
            const resultados = await Promise.allSettled(fatia.map(encerrarFilha));
            const erroFatia = resultados.find((r) => r.status === 'rejected');
            if (erroFatia) throw erroFatia.reason;
        }

        // Se alguma filha foi pulada (mudou no meio), NAO fecha a mae: devolve 409 retry_lote.
        if (puladas > 0) {
            if (encerradas > 0) avisar();
            throw erro(
                409,
                'retry_lote',
                `${puladas} ocorrencia(s) filha(s) mudaram durante o encerramento; recarregue e tente novamente`,
                {
                    encerradas,
                    ja_fechadas: jaFechadas,
                    puladas,
                    puladas_ids: puladasIds.sort(),
                    fora_do_escopo: foraDoEscopo,
                    total_filhas: encerradas + jaFechadas + puladas + foraDoEscopo,
                },
            );
        }

        // Fecha a mae POR ULTIMO; se ja estiver encerrada com lote, pula a transacao dela.
        let maeAtualizada = maeInicial;
        if (!maeJaEncerradaLote) {
            maeAtualizada = await db.runTransaction(async (tx) => {
                const d = await tx.get(maeRef);
                if (!d.exists) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
                const atual = d.data() || {};
                if (atual.status === 'encerrada' && atual.encerrada_em_lote === true) {
                    return atual;
                }
                if (corpo.versao !== Number(atual.versao ?? 0)) {
                    throw erro(409, 'versao', 'Alguem mudou esta ocorrencia agora. Recarregue e confira.', { atual: publico(d.id, atual, agora()) });
                }
                if (!atual.eh_grupo) {
                    throw erro(409, 'nao_eh_grupo', 'Esta ocorrencia nao e uma ocorrencia de grupo');
                }
                if (atual.estado_grupo === 'montando') {
                    throw erro(409, 'grupo_montando', 'Ocorrencia de grupo ainda esta montando as filhas; repita a abertura para completar');
                }
                if (!(TRANSICOES[atual.status] || []).includes('encerrada')) {
                    throw erro(409, 'transicao_invalida', `De "${atual.status}" nao vai para "encerrada"`, {
                        de: atual.status, para: 'encerrada', permitidas: TRANSICOES[atual.status] || [],
                    });
                }
                let travaRef = null;
                let travaSnap = null;
                if (atual.trava_id) {
                    travaRef = db.collection(TRAVAS_GRUPO).doc(String(atual.trava_id));
                    travaSnap = await tx.get(travaRef);
                }
                const mudar = {
                    status: 'encerrada', em_aberto: false, solucao,
                    encerrada_em: quando, atualizada_em: quando,
                    versao: Number(atual.versao ?? 0) + 1,
                    encerrada_em_lote: true,
                };
                tx.update(maeRef, mudar);
                if (travaRef && travaSnap?.exists && travaSnap.data()?.ocorrencia_id === maeRef.id) {
                    tx.delete(travaRef);
                }
                tx.set(maeRef.collection(SUB_EVENTOS).doc(`e${agoraMs}-status-${mudar.versao}`), {
                    tipo: 'status', de: atual.status, para: 'encerrada', texto: solucao, lote: true, por: autor, em: quando,
                });
                return { ...atual, ...mudar };
            });
        }

        avisar();
        return {
            ok: true,
            ocorrencia: publico(maeRef.id, maeAtualizada, agora()),
            encerradas,
            ja_fechadas: jaFechadas,
            puladas,
            fora_do_escopo: foraDoEscopo,
            total_filhas: encerradas + jaFechadas + puladas + foraDoEscopo,
        };
    }

    return { abrirGrupo, encerrarEmLote };
}

module.exports = {
    criarGrupos, legadoDesligado, rotaLegadoBloqueada,
    TETO_FILHAS_PADRAO, LOTE_BATCH, POR_VALIDOS, TRAVAS_GRUPO,
};
