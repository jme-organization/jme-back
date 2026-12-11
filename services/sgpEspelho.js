// services/sgpEspelho.js
// =====================================================
// Espelho diario do SGP — uma copia nossa, so de leitura.
//
// Uma rodada por dia le o SGP inteiro e guarda de dois jeitos:
//   1. BACKUP BRUTO em disco (`<dados>/sgp-espelho/AAAA-MM-DD.json.gz`, 30 dias).
//      Se o SGP sumir, os dados estao aqui.
//   2. FIRESTORE, so o que as telas vao ler e so o que MUDOU desde a rodada
//      anterior (hash do objeto saneado guardado no proprio documento).
//
// Regras que nao se negociam:
//   - So LEITURA no SGP. Nenhuma rota de escrita e chamada aqui.
//   - Segredo nao e copiado pra lugar nenhum (disco, Firestore, log): senha
//     PPPoE, senha de wifi, acesso a ONU, token. Ver `sanear`.
//   - O log do RADIUS fica fora: ele mostra senha PPPoE em texto aberto.
//   - Tudo passa pelo `sgpGate`, o mesmo portao da cobranca e da operacao de ONU.
//   - Nao muda a cobranca: `cobrado_pelo_painel` e so um rotulo no espelho.
//
// Plano: .specs/planos/espelho-sgp.md
// =====================================================
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const sgp = require('./sgpService');
const fttx = require('./fttxService');
const sgpGate = require('./sgpGate');
const { foraDoCiclo } = require('./statusService');

const gzip = promisify(zlib.gzip);

const RETENCAO_DIAS = 30;
const LOTE_ESCRITA = 400;      // teto do Firestore e 500; folga de proposito
const LOTE_LEITURA = 500;
const HORA_RODADA_BRT = { h: 3, m: 30 };
const TETO_PAGINAS = 60;

const COL_CONFIG = 'config';
const DOC_LIGADO = 'sgp_espelho';
const DOC_RESERVA = 'sgp_espelho_rodada';
const COL_RESUMO = 'sgp_espelho';

// ─────────────────────────────────────────────────────
// Segredos
// ─────────────────────────────────────────────────────

// `senha*`, `*password*`, `token*`, `secret`, chave pre-compartilhada e `pwd`.
// `login` NAO entra: e identificador (casa o cliente do painel com o SGP), nao
// segredo. `onu_login` entra por ordem do plano: e o acesso de gerencia da ONU.
const SEGREDO = /senha|passw|secret|token|psk|(^|_)pwd(_|$)/i;
const CHAVES_SEGREDO_EXATAS = new Set(['onu_login']);
// Segredo escondido em URL (`?token=...`) dentro de um valor de texto.
const SEGREDO_EM_URL = /([?&;](?:token|senha|password|passwd|secret|key)=)[^&\s"']*/gi;

function chaveEhSegredo(chave) {
    return CHAVES_SEGREDO_EXATAS.has(String(chave).toLowerCase()) || SEGREDO.test(chave);
}

/**
 * Copia profunda sem nenhuma chave de segredo. Tambem tira `undefined`
 * (o Firestore recusa) e chave vazia. Roda ANTES de qualquer gravacao.
 */
function sanear(valor) {
    if (valor === null || valor === undefined) return null;
    if (Array.isArray(valor)) return valor.map(sanear);
    if (typeof valor === 'string') return valor.replace(SEGREDO_EM_URL, '$1[removido]');
    if (typeof valor === 'number') return Number.isFinite(valor) ? valor : null;
    if (typeof valor !== 'object') return typeof valor === 'boolean' ? valor : null;

    const saida = {};
    for (const [k, v] of Object.entries(valor)) {
        if (!k || chaveEhSegredo(k)) continue;
        if (v === undefined || typeof v === 'function') continue;
        saida[k] = sanear(v);
    }
    return saida;
}

// ─────────────────────────────────────────────────────
// Hash estavel
// ─────────────────────────────────────────────────────

function serializarEstavel(valor) {
    if (valor === null || typeof valor !== 'object') return JSON.stringify(valor);
    if (Array.isArray(valor)) return `[${valor.map(serializarEstavel).join(',')}]`;
    const chaves = Object.keys(valor).sort();
    return `{${chaves.map(k => `${JSON.stringify(k)}:${serializarEstavel(valor[k])}`).join(',')}}`;
}

/** Hash que nao depende da ordem das chaves. */
function hashEstavel(valor) {
    return crypto.createHash('sha256').update(serializarEstavel(valor)).digest('hex');
}

// ─────────────────────────────────────────────────────
// Datas (BRT, sem DST)
// ─────────────────────────────────────────────────────

function diaBRT(agoraMs = Date.now()) {
    return new Date(agoraMs - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
}

/** Milissegundos ate a proxima 03:30 BRT. */
function msAteProximaRodada(agoraMs = Date.now()) {
    const agoraBR = new Date(agoraMs - 3 * 60 * 60 * 1000);
    const alvo = new Date(agoraBR);
    alvo.setUTCHours(HORA_RODADA_BRT.h, HORA_RODADA_BRT.m, 0, 0);
    if (alvo <= agoraBR) alvo.setUTCDate(alvo.getUTCDate() + 1);
    return alvo.getTime() - agoraBR.getTime();
}

// ─────────────────────────────────────────────────────
// Interruptor e reserva do dia
// ─────────────────────────────────────────────────────

/** Nasce LIGADO (so le). Erro de leitura NAO liga: na duvida, nao roda. */
async function espelhoLigado(db) {
    try {
        const doc = await db.collection(COL_CONFIG).doc(DOC_LIGADO).get();
        return doc.exists ? doc.data().valor !== false : true;
    } catch (_) {
        return false;
    }
}

async function definirLigado(db, ligado) {
    await db.collection(COL_CONFIG).doc(DOC_LIGADO).set({
        valor: Boolean(ligado),
        atualizado_em: new Date().toISOString(),
    }, { merge: true });
}

/**
 * Reserva a rodada do dia, de forma transacional. `true` so pra quem reservou.
 * Mesmo desenho do carne automatico: um deploy (ou dois timers) no mesmo dia
 * nao gera rodada extra, e falha ao reservar significa NAO rodar.
 */
async function reservarRodadaDoDia(db, agoraMs = Date.now()) {
    const hoje = diaBRT(agoraMs);
    const ref = db.collection(COL_CONFIG).doc(DOC_RESERVA);
    try {
        return await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            if (doc.exists && doc.data().dia === hoje) return false;
            t.set(ref, { dia: hoje, reservado_em: new Date(agoraMs).toISOString() }, { merge: true });
            return true;
        });
    } catch (e) {
        console.error('⚠️ espelho SGP: nao consegui reservar a rodada do dia —', e.message);
        return false;
    }
}

// ─────────────────────────────────────────────────────
// Coleta (so leitura)
// ─────────────────────────────────────────────────────

function idDe(obj, chaves = ['id']) {
    for (const k of chaves) {
        const v = obj?.[k];
        if (typeof v === 'string' || typeof v === 'number') {
            const s = String(v).trim();
            if (s) return s;
        }
    }
    return null;
}

/**
 * Tira a lista de dentro da resposta do SGP, que muda de forma por rota:
 * lista pura, `{ <chave>: [...] }`, ou `{ paginacao, <chave>: [...] }`.
 */
function extrairLista(dados, chaves = []) {
    if (Array.isArray(dados)) return dados;
    if (!dados || typeof dados !== 'object') return null;
    for (const k of chaves) if (Array.isArray(dados[k])) return dados[k];
    const unica = Object.values(dados).filter(Array.isArray);
    return unica.length === 1 ? unica[0] : null;
}

function validarResposta(dados, rotulo) {
    if (!dados) throw new Error(`${rotulo}: SGP nao respondeu`);
    if (dados._httpErro) throw new Error(`${rotulo}: HTTP ${dados._httpErro}`);
    if (dados._naoJson) throw new Error(`${rotulo}: resposta nao e JSON`);
    return dados;
}

/**
 * Pagina por `offset` (a rota de clientes devolve ZERO se mandar `limit`).
 * Erro no meio derruba a fonte inteira: copia parcial gravada como se fosse
 * completa e pior que nenhuma. Pagina repetida (rota que ignora offset) para.
 */
async function paginar(chamar, caminho, filtros, chaves, rotulo) {
    const todos = [];
    let offset = 0;
    let primeiraAnterior = null;
    for (let pagina = 0; pagina < TETO_PAGINAS; pagina++) {
        const dados = validarResposta(await chamar(caminho, { ...filtros, offset }), rotulo);
        const lote = extrairLista(dados, chaves);
        if (!lote) throw new Error(`${rotulo}: formato de resposta inesperado`);
        if (!lote.length) break;

        const primeira = serializarEstavel(lote[0]);
        if (primeira === primeiraAnterior) break;     // a rota ignorou o offset
        primeiraAnterior = primeira;

        todos.push(...lote);
        offset += lote.length;
        const total = dados?.paginacao?.total;
        if (typeof total === 'number' && offset >= total) break;
    }
    return todos;
}

// POST da URA, pelo portao. `chamar` do sgpService ja entra no portao.
const postSgp = (caminho, filtros) => sgp.chamar(caminho, filtros);
// GET com app+token no corpo (/api/fttx/* e /api/ura/consultaplano/): o `fetch`
// recusa GET com corpo, so o node:https faz (ver fttxService).
const getFttx = (caminho) => sgpGate.entrar(`espelho ${caminho}`, () => fttx.chamarFttx(caminho));

const COLETORES_PADRAO = {
    clientes: () => paginar(postSgp, '/api/ura/clientes/', {}, ['clientes'], 'clientes'),
    contratos: () => paginar(postSgp, '/api/ura/listacontrato/', {}, ['contratos'], 'contratos'),
    titulos: () => paginar(postSgp, '/api/ura/titulos/', { limit: 250 }, ['titulos'], 'titulos'),
    planos: async () => unica(await getFttx('/api/ura/consultaplano/'), ['planos'], 'planos'),
    pops: async () => unica(await postSgp('/api/ura/pops/', {}), ['pops'], 'pops'),
    nas: async () => unica(await postSgp('/api/ura/nas/list/', {}), ['nas', 'naslist'], 'nas'),
    olts: async () => unica(await getFttx('/api/fttx/olt/list/'), ['olts'], 'olts'),
    onus: async () => unica(await getFttx('/api/fttx/onu/list/'), ['onus'], 'onus'),
    sessoes: async () => unica(await postSgp('/ws/radius/radacct/list', {}), ['sessoes', 'radacct', 'results'], 'sessoes'),
};

function unica(dados, chaves, rotulo) {
    validarResposta(dados, rotulo);
    const lista = extrairLista(dados, chaves);
    if (!lista) throw new Error(`${rotulo}: formato de resposta inesperado`);
    return lista;
}

// ─────────────────────────────────────────────────────
// Cobrado pelo painel
// ─────────────────────────────────────────────────────

/**
 * Quais clientes e contratos do SGP a lista do painel cobra.
 *
 * Reusa o casamento da cobranca (`resolverIdentidade`: login PPPoE primeiro, CPF
 * so com o nome batendo) — NAO casa por CPF solto. Identidade duvidosa nao
 * marca ninguem. Cliente fora do ciclo (cancelado, bloqueado...) nao e cobrado.
 * A regra do dono e a LISTA do painel, nunca o POP.
 */
function calcularCobrados(clientesSgp, clientesPainel) {
    const indice = sgp.indexarBase(clientesSgp);
    const clientes = new Set();
    const contratos = new Set();

    for (const c of clientesPainel) {
        if (foraDoCiclo(c)) continue;
        const identidade = sgp.resolverIdentidade(c, indice);
        if (!identidade.confiavel || !identidade.cliente) continue;

        const idCliente = idDe(identidade.cliente);
        if (idCliente) clientes.add(idCliente);
        const idContrato = idDe(identidade.contrato);
        if (idContrato) contratos.add(idContrato);

        // `sgp_contrato` gravado na baixa: vale se for contrato DESTE cliente.
        if (c.sgp_contrato) {
            const doCliente = (identidade.cliente.contratos || []).map(k => idDe(k));
            if (doCliente.includes(String(c.sgp_contrato))) contratos.add(String(c.sgp_contrato));
        }
    }
    return { clientes, contratos };
}

// ─────────────────────────────────────────────────────
// O que vai pro Firestore, por fonte
// ─────────────────────────────────────────────────────

// Titulo carrega boleto, linha digitavel e PIX: texto grande que a tela nao le
// e que muda a cada emissao. Fica no backup, nao no Firestore.
const PESADO_DE_TITULO = /pix|digitavel|qr_?code|codigo_?barras|^link|link_?boleto/i;

function projetarTitulo(t) {
    const saida = {};
    for (const [k, v] of Object.entries(t)) if (!PESADO_DE_TITULO.test(k)) saida[k] = v;
    return saida;
}

/**
 * Login PPPoE em minusculo (`login_min`), para o cadastro proprio conferir login
 * unico sem diferenca de maiuscula com uma consulta `in` (revisao 2 do PR #76,
 * item 8). Deterministico: entra no hash, entao so regrava uma vez quando aparece.
 */
const comLoginMin = (campo) => (d) => {
    const v = d?.[campo];
    return { ...d, login_min: typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null };
};
const projetarContrato = comLoginMin('contratoCentralLogin');
const projetarOnu = comLoginMin('login');

const FONTES_FIRESTORE = [
    { fonte: 'clientes',  colecao: 'sgp_clientes',  ids: ['id'], cobrado: 'clientes' },
    { fonte: 'contratos', colecao: 'sgp_contratos', ids: ['id_contrato', 'id'], cobrado: 'contratos', projetar: projetarContrato },
    { fonte: 'titulos',   colecao: 'sgp_titulos',   ids: ['id'], projetar: projetarTitulo },
    { fonte: 'onus',      colecao: 'sgp_onus',      ids: ['id'], projetar: projetarOnu },
    { fonte: 'planos',    colecao: 'sgp_planos',    ids: ['id'] },
    { fonte: 'pops',      colecao: 'sgp_pops',      ids: ['id'] },
];

// ─────────────────────────────────────────────────────
// Escrita incremental
// ─────────────────────────────────────────────────────

/** Hashes ja gravados, em paginas por documentId (nunca scan sem limite). */
async function lerHashes(db, colecao) {
    const hashes = new Map();
    let cursor = null;
    for (let i = 0; i < 1000; i++) {
        let q = db.collection(colecao).orderBy('__name__').select('_hash').limit(LOTE_LEITURA);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        if (snap.empty) break;
        snap.docs.forEach(d => hashes.set(d.id, d.data()?._hash || null));
        if (snap.size < LOTE_LEITURA) break;
        cursor = snap.docs[snap.docs.length - 1].id;
    }
    return hashes;
}

/**
 * Grava so o que mudou. `itens` = [{ id, dados }] ja saneados.
 * Devolve { lidas, gravadas, inalteradas, semId }.
 */
async function gravarIncremental(db, colecao, itens, agoraISO) {
    const anteriores = await lerHashes(db, colecao);
    const mudados = [];
    let inalteradas = 0;

    for (const { id, dados } of itens) {
        const hash = hashEstavel(dados);
        if (anteriores.get(id) === hash) { inalteradas++; continue; }
        mudados.push({ id, doc: { ...dados, _hash: hash, _espelhado_em: agoraISO } });
    }

    for (let i = 0; i < mudados.length; i += LOTE_ESCRITA) {
        const batch = db.batch();
        for (const { id, doc } of mudados.slice(i, i + LOTE_ESCRITA)) {
            batch.set(db.collection(colecao).doc(id), doc);
        }
        await batch.commit();
    }
    return { lidas: itens.length, gravadas: mudados.length, inalteradas };
}

/** Monta os itens de uma fonte: id, saneamento, projecao e rotulo de cobranca. */
function prepararItens(def, lista, cobrados) {
    const vistos = new Map();
    let semId = 0;
    for (const bruto of lista) {
        const id = idDe(bruto, def.ids);
        if (!id) { semId++; continue; }
        // id vira nome de documento: nao pode ter barra.
        const idSeguro = id.replace(/\//g, '_');
        let dados = sanear(bruto);
        if (def.projetar) dados = def.projetar(dados);
        if (def.cobrado) dados.cobrado_pelo_painel = cobrados[def.cobrado].has(id);
        vistos.set(idSeguro, { id: idSeguro, dados });
    }
    return { itens: [...vistos.values()], semId };
}

// ─────────────────────────────────────────────────────
// Sessoes PPPoE: so o agregado
// ─────────────────────────────────────────────────────

function primeiroTexto(obj, chaves) {
    for (const k of chaves) {
        const v = obj?.[k];
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim();
    }
    return 'desconhecido';
}

function somar(mapa, chave) { mapa[chave] = (mapa[chave] || 0) + 1; }

/**
 * login PPPoE (minusculo) -> nome do POP.
 *
 * A sessao do RADIUS nao diz o POP. Ele vem do contrato dono do login:
 * `contrato.pop_id` (dentro de cada cliente, ou na lista de contratos pelo id)
 * e o nome em /api/ura/pops/ (`{ id, pop }`).
 */
function mapaLoginPop(clientes = [], contratos = [], pops = []) {
    const nomePop = new Map();
    for (const p of pops) {
        const id = idDe(p);
        const nome = p?.pop ?? p?.nome;
        if (id && nome) nomePop.set(id, String(nome));
    }
    const popDoContrato = new Map();
    for (const c of contratos) {
        const id = idDe(c, ['id_contrato', 'id']);
        const pop = idDe(c, ['pop_id']);
        if (id && pop) popDoContrato.set(id, pop);
    }
    const mapa = new Map();
    for (const cliente of clientes) {
        for (const k of cliente?.contratos || []) {
            const popId = idDe(k, ['pop_id']) || popDoContrato.get(idDe(k));
            const nome = popId && nomePop.get(popId);
            if (!nome) continue;
            const logins = [k.contratoCentralLogin, ...(k.servicos || []).map(s => s?.login)];
            for (const l of logins) {
                if (typeof l === 'string' && l.trim()) mapa.set(l.trim().toLowerCase(), nome);
            }
        }
    }
    return mapa;
}

/**
 * Conta sessoes ATIVAS por POP, NAS e plano. Nenhuma sessao individual sai daqui.
 * `loginPop` (de `mapaLoginPop`) resolve o POP; login sem contrato conhecido
 * conta em `nao_identificado` — nunca chuta.
 */
function resumirSessoes(sessoes, loginPop = new Map()) {
    const resumo = { total: 0, por_pop: {}, por_nas: {}, por_plano: {} };
    for (const s of sessoes) {
        const parou = s?.acctstoptime ?? s?.acct_stop_time ?? s?.stop ?? s?.data_fim;
        if (parou) continue;                                    // sessao encerrada
        resumo.total++;
        const login = typeof s?.username === 'string' ? s.username.trim().toLowerCase() : '';
        somar(resumo.por_pop, loginPop.get(login) || 'nao_identificado');
        somar(resumo.por_nas, primeiroTexto(s, ['nas', 'nas_nome', 'nasipaddress', 'nas_ip']));
        somar(resumo.por_plano, primeiroTexto(s, ['plano', 'plano_nome', 'planonome', 'plano_id']));
    }
    return resumo;
}

/**
 * Logins PPPoE (minusculos, sem repeticao, ordenados) das sessoes ATIVAS. So o
 * login, que e identificador e nao segredo: serve pra ficha do cliente saber se
 * ele esta conectado agora sem pedir o log inteiro do RADIUS ao SGP.
 */
function loginsAtivos(sessoes) {
    const logins = new Set();
    for (const s of sessoes || []) {
        const parou = s?.acctstoptime ?? s?.acct_stop_time ?? s?.stop ?? s?.data_fim;
        if (parou) continue;
        const login = typeof s?.username === 'string' ? s.username.trim().toLowerCase() : '';
        if (login) logins.add(login);
    }
    return [...logins].sort();
}

// ─────────────────────────────────────────────────────
// Backup em disco
// ─────────────────────────────────────────────────────

const ARQUIVO_BACKUP = /^(\d{4}-\d{2}-\d{2})\.json\.gz$/;

function pastaBackup(dataPath) {
    return path.join(dataPath || process.env.SGP_ESPELHO_DIR || '/data', 'sgp-espelho');
}

async function gravarBackup(dir, dia, conteudo) {
    await fs.promises.mkdir(dir, { recursive: true });
    const comprimido = await gzip(Buffer.from(JSON.stringify(conteudo)));
    const destino = path.join(dir, `${dia}.json.gz`);
    const temp = `${destino}.tmp`;
    await fs.promises.writeFile(temp, comprimido);
    await fs.promises.rename(temp, destino);          // atomico: nunca fica meio escrito
    return { arquivo: `${dia}.json.gz`, bytes_gz: comprimido.length };
}

/** Apaga backups com `RETENCAO_DIAS` dias ou mais. So toca nome AAAA-MM-DD.json.gz. */
async function aplicarRetencao(dir, dia) {
    let nomes = [];
    try { nomes = await fs.promises.readdir(dir); } catch (_) { return []; }
    const hoje = Date.parse(`${dia}T00:00:00Z`);
    const apagados = [];
    for (const nome of nomes) {
        const m = ARQUIVO_BACKUP.exec(nome);
        if (!m) continue;
        const idadeDias = Math.round((hoje - Date.parse(`${m[1]}T00:00:00Z`)) / 86400000);
        if (idadeDias >= RETENCAO_DIAS) {
            await fs.promises.unlink(path.join(dir, nome)).catch(() => {});
            apagados.push(nome);
        }
    }
    return apagados;
}

// ─────────────────────────────────────────────────────
// A rodada
// ─────────────────────────────────────────────────────

let rodando = false;
const estaRodando = () => rodando;

/**
 * Uma rodada completa. Nao reserva o dia (quem reserva e o timer) e nunca lanca:
 * o que falhar vai pro relatorio. `{ erro: 'ja_em_execucao' }` se ja ha uma.
 *
 * opcoes: dataPath, origem ('timer'|'manual'), agora (ms), coletores (testes),
 *         carregarPainel (testes).
 */
async function rodarEspelho(db, opcoes = {}) {
    if (rodando) return { erro: 'ja_em_execucao' };
    rodando = true;
    try {
        return await executar(db, opcoes);
    } finally {
        rodando = false;
    }
}

async function executar(db, { dataPath, origem = 'manual', agora = Date.now(), coletores = {}, carregarPainel } = {}) {
    const inicio = Date.now();
    const agoraISO = new Date(agora).toISOString();
    const dia = diaBRT(agora);
    const coletar = { ...COLETORES_PADRAO, ...coletores };
    const relatorio = {
        dia, origem, iniciada_em: agoraISO, concluida_em: null, duracao_ms: null,
        fontes: {}, backup: null, sessoes: null, erros: [],
    };
    const erro = (onde, e) => {
        const msg = `${onde}: ${String(e?.message || e).slice(0, 200)}`;
        relatorio.erros.push(msg);
        console.error(`⚠️ espelho SGP — ${msg}`);
    };

    // 1. Coleta. Cada fonte isolada: uma que falha nao derruba as outras.
    const brutos = {};
    for (const nome of Object.keys(COLETORES_PADRAO)) {
        try {
            brutos[nome] = await coletar[nome]();
            relatorio.fontes[nome] = { lidas: brutos[nome].length };
        } catch (e) {
            relatorio.fontes[nome] = { lidas: 0, erro: true };
            erro(`coleta ${nome}`, e);
        }
    }

    // 2. Backup bruto, saneado. O log do RADIUS nem e coletado.
    try {
        const saneado = {};
        for (const [nome, lista] of Object.entries(brutos)) saneado[nome] = sanear(lista);
        const dir = pastaBackup(dataPath);
        relatorio.backup = await gravarBackup(dir, dia, { dia, gerado_em: agoraISO, fontes: saneado });
        relatorio.backup.apagados = await aplicarRetencao(dir, dia);
    } catch (e) {
        erro('backup em disco', e);
    }

    // 3. Quem o painel cobra. Sem essa lista nao se escreve cliente/contrato:
    //    gravar `false` pra todos e `true` depois seria escrita a toa e dado errado.
    let cobrados = null;
    if (brutos.clientes) {
        try {
            const painel = carregarPainel ? await carregarPainel(db) : await require('./sgpSyncService').carregarClientes(db);
            cobrados = calcularCobrados(brutos.clientes, painel);
        } catch (e) {
            erro('lista do painel (clientes e contratos nao foram gravados)', e);
        }
    }

    // 4. Firestore, so o que mudou.
    for (const def of FONTES_FIRESTORE) {
        const lista = brutos[def.fonte];
        if (!lista) continue;
        if (def.cobrado && !cobrados) { relatorio.fontes[def.fonte].pulada = true; continue; }
        try {
            const { itens, semId } = prepararItens(def, lista, cobrados || {});
            const r = await gravarIncremental(db, def.colecao, itens, agoraISO);
            // POPs mudaram: a lista da porta de acesso (nome curto, issue #11) relê ja.
            if (def.colecao === 'sgp_pops') require('./popNome').limparCache(db);
            Object.assign(relatorio.fontes[def.fonte], r, semId ? { sem_id: semId } : {});
        } catch (e) {
            relatorio.fontes[def.fonte].erro = true;
            erro(`firestore ${def.colecao}`, e);
        }
    }

    // 5. Sessoes: um documento de resumo, nao uma por sessao.
    if (brutos.sessoes) {
        try {
            relatorio.sessoes = resumirSessoes(brutos.sessoes, mapaLoginPop(brutos.clientes, brutos.contratos, brutos.pops));
            await db.collection(COL_RESUMO).doc('sessoes').set({ ...relatorio.sessoes, atualizado_em: agoraISO });
            await db.collection(COL_RESUMO).doc('sessoes_ativas').set({ logins: loginsAtivos(brutos.sessoes), atualizado_em: agoraISO });
        } catch (e) {
            erro('resumo de sessoes', e);
        }
    }

    // 6. Relatorio.
    relatorio.concluida_em = new Date().toISOString();
    relatorio.duracao_ms = Date.now() - inicio;
    try {
        await db.collection(COL_RESUMO).doc('ultima_rodada').set(relatorio);
    } catch (e) {
        console.error('⚠️ espelho SGP: nao gravei o relatorio —', e.message);
    }
    const gravadas = Object.values(relatorio.fontes).reduce((n, f) => n + (f.gravadas || 0), 0);
    console.log(`🪞 Espelho SGP: ${gravadas} doc(s) gravados, ${relatorio.erros.length} erro(s), ${relatorio.duracao_ms}ms`);
    return relatorio;
}

/** O que o timer chama: respeita o interruptor, reserva o dia e roda. */
async function rodarDoTimer(db, opcoes = {}) {
    if (!sgp.sgpAtivo()) return { pulada: 'sgp_desligado' };
    if (!await espelhoLigado(db)) return { pulada: 'desligado' };
    if (!await reservarRodadaDoDia(db, opcoes.agora)) {
        console.log('⏭️ Espelho SGP: a rodada de hoje ja foi feita');
        return { pulada: 'ja_reservada' };
    }
    return rodarEspelho(db, { ...opcoes, origem: 'timer' });
}

async function lerUltimaRodada(db) {
    try {
        const doc = await db.collection(COL_RESUMO).doc('ultima_rodada').get();
        return doc.exists ? doc.data() : null;
    } catch (_) {
        return null;
    }
}

module.exports = {
    sanear,
    hashEstavel,
    diaBRT,
    msAteProximaRodada,
    espelhoLigado,
    definirLigado,
    reservarRodadaDoDia,
    calcularCobrados,
    resumirSessoes,
    loginsAtivos,
    mapaLoginPop,
    extrairLista,
    gravarIncremental,
    paginar,
    aplicarRetencao,
    gravarBackup,
    pastaBackup,
    rodarEspelho,
    rodarDoTimer,
    lerUltimaRodada,
    estaRodando,
    RETENCAO_DIAS,
    projetarContrato,
    projetarOnu,
    prepararItens,
    FONTES_FIRESTORE,
};
