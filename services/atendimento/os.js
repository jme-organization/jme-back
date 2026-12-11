// services/atendimento/os.js
// =====================================================
// Fatia E2 do plano ocorrencias-e-os: ORDEM DE SERVICO basica.
// A OS e o "quem e quando" de uma visita: nasce SEMPRE de uma ocorrencia (com
// contrato), tem motivo, tecnico + auxiliares, agenda (dia + janela) e uma
// linha do tempo so-acrescenta (`atd_os/<id>/eventos`).
//
// Desligada por padrao: `OS_ENABLED` diferente de 'true' = 404 em toda rota de
// OS, ANTES da porta de permissao e da auditoria (config/httpApp.js): nada le
// usuario, nada grava. Ligada, ela ainda depende do `ATENDIMENTO_V2_ENABLED`
// (sem ocorrencia nao existe OS: 503 como o resto do /api/atendimento).
//
// Maquina de estados (secao 1 do plano):
//   aberta -> agendada -> a_caminho -> em_execucao (check-in) -> concluida
//                                   \-> pendente -> agendada (de novo)
//   qualquer uma nao final -> cancelada. concluida e cancelada sao finais.
//
// Regras que nao mudam:
//   - NADA aqui fala com a rede, o SGP ou o WhatsApp. Mudar status, concluir ou
//     cancelar NUNCA dispara job (um teste confere os imports). O aviso ao
//     cliente e um clique de pessoa: este modulo so monta o texto e grava o
//     evento; quem entrega e a funcao `entregar` que a rota injeta
//     (routes/atendimentoAviso.js, a UNICA rota da fase E que fala com o WhatsApp).
//   - `pop_id` sai do CONTRATO da ocorrencia, lido no servidor; nunca do corpo.
//   - Agenda sem limite de vagas: sobreposicao e AVISO na resposta, nao bloqueio.
//   - GPS so no check-in e no check-out (pendente saindo da execucao), opcional:
//     sem localizacao segue com `sem_gps:true`. Nunca rastreio continuo.
//   - Gerar, comentar e avisar exigem `chave` (clique duplo nao duplica); o
//     resto exige `versao` (velha = 409).
//   - Fatia E3: checklist por motivo (cadastro `checklists` em atd_config) com
//     item obrigatorio travando o concluir (409 checklist_incompleto, com a
//     lista); fotos pelo MESMO armazenamento dos documentos da A5
//     (services/armazenamento.js + lerArquivoBase64: JPG/PNG pelos bytes, 5 MB,
//     objeto privado, URL assinada de 5 min), metadado em `atd_os/<id>/anexos`,
//     no maximo 10 por OS; `servico_prestado` e `recebido_por` no concluir.
//   - Recolhimento e ligacoes com comodato/wizard ficam para a E4.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const CFG = require('./config');
const OC = require('./ocorrencias');
const armazenamentoPadrao = require('../armazenamento');

const COLECAO = 'atd_os';
const SUB_EVENTOS = 'eventos';
const SUB_ANEXOS = 'anexos';
// Fotos (fatia E3): teto por OS (orcamento do Spark, secao 10) e so imagem.
const MAX_FOTOS = 10;
const FOTO_URL_SEGUNDOS = 300;
const FORMATOS_FOTO = ['jpg', 'png'];
// Fotos ja gravadas (ativas + removidas) por OS: teto do que a lista le (Spark).
const MAX_FOTOS_ENVIADAS = MAX_FOTOS * 3;
// Falha real do armazenamento (bucket existe, mas caiu) vale como "fora do ar"
// para o concluir por este tempo (revisao do PR da E3, item 1).
const FALHA_ARMAZENAMENTO_MS = 10 * 60 * 1000;
let ultimaFalhaArmazenamento = 0;   // ms; memoria do processo
// Checklist e fotos so com a OS em execucao (depois do check-in).
const EM_EXECUCAO = 'em_execucao';
const MAX_RESPOSTAS = 50;
const CONTADOR_PREFIXO = 'os-';   // atd_contadores/os-<ano>, separado do protocolo

const MOTIVOS = ['instalacao', 'reparo', 'troca_equipamento', 'mudanca_endereco', 'recolhimento', 'preventiva', 'outro'];
const STATUS = ['aberta', 'agendada', 'a_caminho', 'em_execucao', 'pendente', 'concluida', 'cancelada'];
const FINAIS = ['concluida', 'cancelada'];
// agendada -> agendada = reagendar (outro dia/janela).
const TRANSICOES = {
    aberta: ['agendada', 'cancelada'],
    agendada: ['agendada', 'a_caminho', 'em_execucao', 'cancelada'],
    a_caminho: ['agendada', 'em_execucao', 'pendente', 'cancelada'],
    em_execucao: ['concluida', 'pendente', 'cancelada'],
    pendente: ['agendada', 'cancelada'],
    concluida: [],
    cancelada: [],
};
// Atribuir (trocar tecnico/auxiliares) so antes de sair para o campo.
const ATRIBUIVEL = ['aberta', 'agendada', 'pendente'];
const JANELAS = ['manha', 'tarde', 'horario'];
const MOTIVOS_PENDENCIA = ['cliente_ausente', 'falta_material', 'outra_visita', 'outro'];
// O que aparece na "Minhas OS do dia" (aberta = sem agenda; pendente = espera despacho).
const NO_CAMPO = ['agendada', 'a_caminho', 'em_execucao'];

const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;
const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;
const DATA_OK = /^\d{4}-\d{2}-\d{2}$/;
const HORA_OK = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_AUXILIARES = 3;
const DIAS_AGENDA_MAX = 180;
const DIAS_FAIXA_MAX = 31;
const LIMITE_PADRAO = 50;
const LIMITE_MAX = 200;
const MAX_EVENTOS = 200;
const MAX_MINHAS = 100;
const MAX_TEXTO_AVISO = 1000;
// Teto de avisos por OS (envio pelo numero da empresa): 5 por hora, senao 429.
const AVISOS_POR_HORA = 5;
// Aviso preso em 'enviando' (processo caiu no meio): depois disto vale como
// 'falhou' e a MESMA chave pode tentar de novo.
const ENVIANDO_MAX_MS = 2 * 60 * 1000;
// Modelo pronto so no status a que ele se refere. 'livre' (texto da pessoa, sem
// modelo) so para quem despacha, em qualquer status: e o caminho para avisar
// que a visita foi cancelada.
const MODELO_DO_STATUS = { agendada: 'agendada', a_caminho: 'a_caminho', concluida: 'concluida' };
// Ordem de preferencia do UNICO filtro de igualdade que vai para a consulta da
// lista (o mais seletivo primeiro). Cada um tem indice (campo, criada_em desc) e
// (campo, pop_id, criada_em desc) em firestore.indexes.json; o resto e em memoria.
const FILTRO_DE_CONSULTA = ['ocorrencia_id', 'contrato_id', 'tecnico_id', 'agenda_data', 'status', 'em_aberto', 'motivo'];

// Textos prontos do aviso ao cliente (secao 6 do plano). A pessoa edita antes de
// mandar; o que sai e o texto FINAL que ela confirmou. Variaveis: {nome},
// {numero}, {protocolo}, {data}, {janela}, {tecnico}.
const MODELOS_AVISO = {
    agendada: 'Olá, {nome}! Sua visita técnica está agendada para {data}, {janela}. Protocolo {protocolo}.',
    a_caminho: 'Olá, {nome}! O técnico {tecnico} está a caminho do seu endereço. Protocolo {protocolo}.',
    concluida: 'Olá, {nome}! A ordem de serviço {numero} foi concluída. Protocolo {protocolo}. Qualquer problema, é só responder esta mensagem.',
    livre: 'Olá, {nome}! ',
};
const NOME_JANELA = { manha: 'no período da manhã', tarde: 'no período da tarde' };

/** Flag da fatia: so 'true' liga. */
const ligado = () => process.env.OS_ENABLED === 'true';
// Toda rota da OS: /api/atendimento/os[/...] e /api/atendimento/ocorrencias/:id/os.
// Mesmo casamento do Express (maiuscula indiferente, barra final opcional).
const ROTA_OS = /^\/api\/atendimento\/(os(\/.*)?|ocorrencias\/[^/]+\/os\/?)$/i;
const ehRotaDeOs = (caminho) => ROTA_OS.test(String(caminho || ''));

class ErroOs extends OC.ErroAtendimento {}
const erro = (status, codigo, msg, extra = {}) => new ErroOs(status, { erro: msg, codigo, ...extra });
const naoEncontrada = () => erro(404, 'nao_encontrado', 'OS nao encontrada');

const texto = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const hash = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const idDaChave = (prefixo, ator, chave) => `${prefixo}${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${chave}`).digest('hex').slice(0, 24)}`;
const quem = (ator) => ({ id: ator?.id ?? null, nome: ator?.nome || ator?.id || 'painel' });
/** Dia de hoje em BRT (UTC-3), AAAA-MM-DD. */
const hojeBrt = (ms) => new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
const numeroDe = (ano, n) => `OS-${ano}-${String(n).padStart(6, '0')}`;
const round5 = (x) => Math.round(x * 1e5) / 1e5;
const diasEntre = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const digitos = (v) => String(v ?? '').replace(/\D/g, '');
// Id do evento ordenavel: a linha do tempo le por `em`, e no empate (mesmo
// milissegundo, ex.: "criada" e "agendada" ao gerar) o Firestore desempata pelo
// id. Versao com zeros a esquerda mantem a ordem em que as mudancas aconteceram.
const idEvento = (ms, versao, sufixo) => `e${ms}-${String(versao).padStart(6, '0')}-${sufixo}`;

function exigirChave(corpo) {
    if (typeof corpo?.chave !== 'string' || !CHAVE_OK.test(corpo.chave)) {
        throw erro(400, 'chave_obrigatoria', 'chave (8 a 100: letras, numeros, _.:-) obrigatoria: clique duplo nao duplica');
    }
}
function exigirVersao(corpo) {
    if (!(Number.isInteger(corpo?.versao) && corpo.versao >= 0)) throw erro(400, 'versao_obrigatoria', 'versao (inteiro) obrigatoria');
}
function exigirTransicao(de, para) {
    if (!(TRANSICOES[de] || []).includes(para)) {
        throw erro(409, 'transicao_invalida', `De "${de}" nao vai para "${para}"`, { de, para, permitidas: TRANSICOES[de] || [] });
    }
}

const dataValida = (s) => DATA_OK.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** Agenda do corpo: { data, janela, hora }. Dia passado (em BRT) ou longe demais = 400. */
function validarAgenda(corpo, agoraMs) {
    const data = String(corpo?.data ?? '');
    if (!dataValida(data)) throw erro(400, 'data_invalida', 'data: AAAA-MM-DD');
    const hoje = hojeBrt(agoraMs);
    if (data < hoje) throw erro(400, 'data_passada', 'Nao se agenda para um dia que ja passou');
    if (diasEntre(hoje, data) > DIAS_AGENDA_MAX) throw erro(400, 'data_longe', `Agenda ate ${DIAS_AGENDA_MAX} dias para frente`);
    const janela = String(corpo?.janela ?? '');
    if (!JANELAS.includes(janela)) throw erro(400, 'janela_invalida', `janela: ${JANELAS.join(' | ')}`);
    let hora = null;
    if (janela === 'horario') {
        hora = String(corpo?.hora ?? '');
        if (!HORA_OK.test(hora)) throw erro(400, 'hora_invalida', 'hora: HH:MM (obrigatoria na janela "horario")');
    }
    return { data, janela, hora };
}

/** Manha ou tarde de uma agenda (horario antes do meio-dia conta como manha). */
const faixaDe = (ag) => (!ag ? null : ag.janela === 'horario' ? (String(ag.hora) < '12:00' ? 'manha' : 'tarde') : ag.janela);
/** Chave de ordem dentro do dia: manha 08:00, tarde 13:00, horario a hora. */
const ordemNoDia = (ag) => `${ag?.data ?? '9999-99-99'} ${ag?.janela === 'horario' ? ag.hora : ag?.janela === 'tarde' ? '13:00' : '08:00'}`;

/** Localizacao de um toque (check-in/check-out). Sem `geo` = sem_gps com motivo curto. */
function localizacao(corpo) {
    const g = corpo?.geo;
    if (g !== undefined && g !== null) {
        if (typeof g !== 'object' || Array.isArray(g)) throw erro(400, 'geo_invalida', 'geo: { lat, lng, precisao_m? } ou nada');
        const lat = Number(g.lat);
        const lng = Number(g.lng);
        const temPrecisao = g.precisao_m !== undefined && g.precisao_m !== null;
        const prec = temPrecisao ? Number(g.precisao_m) : null;
        if (typeof g.lat !== 'number' || typeof g.lng !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
            throw erro(400, 'geo_invalida', 'geo.lat (-90..90) e geo.lng (-180..180) numericos');
        }
        if (temPrecisao && !(typeof g.precisao_m === 'number' && Number.isFinite(prec) && prec >= 0 && prec <= 100000)) {
            throw erro(400, 'geo_invalida', 'geo.precisao_m: metros (0 a 100000)');
        }
        return { lat: round5(lat), lng: round5(lng), precisao_m: temPrecisao ? Math.round(prec) : null, sem_gps: false, motivo_sem_gps: null };
    }
    return { lat: null, lng: null, precisao_m: null, sem_gps: true, motivo_sem_gps: texto(corpo?.motivo_sem_gps, 120) || 'sem localizacao' };
}

/** Membro da OS: o tecnico ou um auxiliar. */
const ehMembro = (os, ator) => Boolean(ator?.id) && Array.isArray(os?.equipe) && os.equipe.includes(String(ator.id));

/** O que sai para o painel (sem os campos internos). */
function publico(id, d, agoraMs) {
    if (!d) return null;
    const { corpo_hash: _h, ...resto } = d;
    const hoje = hojeBrt(agoraMs);
    return { id, ...resto, atrasada: Boolean(d.em_aberto && d.agenda_data && d.agenda_data < hoje && NO_CAMPO.includes(d.status)) };
}

/** "07/12/2026" a partir de "2026-12-07". */
const dataBr = (s) => (DATA_OK.test(String(s || '')) ? String(s).split('-').reverse().join('/') : '');

/** Texto pronto de um modelo de aviso, com as variaveis da OS trocadas. */
function textoDoModelo(modelo, os) {
    const ag = os?.agenda || null;
    const janela = !ag ? '' : ag.janela === 'horario' ? `às ${ag.hora}` : (NOME_JANELA[ag.janela] || '');
    const valores = {
        nome: String(os?.cliente_nome || os?.contato?.nome || 'cliente').split(/\s+/)[0],
        numero: os?.numero || '',
        protocolo: os?.protocolo || os?.numero || '',
        data: dataBr(ag?.data),
        janela,
        tecnico: os?.tecnico_nome || 'da equipe',
    };
    return MODELOS_AVISO[modelo].replace(/\{(\w+)\}/g, (_, k) => (k in valores ? valores[k] : ''));
}

/** Itens ATIVOS do checklist de um motivo (da lista `checklists` ja lida). */
const itensDoMotivo = (checklists, motivo) => (Array.isArray(checklists?.[motivo]) ? checklists[motivo] : []).filter((x) => x && x.ativo !== false);

/** Resposta de um item ja e "preenchida"? (marcar = true; foto = tem foto ligada). */
function preenchido(item, resposta, fotosPorItem) {
    if (item.tipo === 'foto') return Number(fotosPorItem?.[item.id] ?? 0) > 0;
    if (item.tipo === 'marcar') return resposta === true;
    if (item.tipo === 'numero') return typeof resposta === 'number' && Number.isFinite(resposta);
    if (item.tipo === 'opcao') return typeof resposta === 'string' && (item.opcoes || []).some((o) => o.id === resposta);
    return typeof resposta === 'string' && resposta.trim().length > 0;
}

/** Obrigatorios que faltam: [{ id, nome, tipo }]. `semFoto` = fotos dispensadas (armazenamento fora). */
function faltandoNoChecklist(itens, respostas, fotosPorItem, { semFoto = false } = {}) {
    return itens
        .filter((x) => x.obrigatorio && !(semFoto && x.tipo === 'foto') && !preenchido(x, respostas?.[x.id], fotosPorItem))
        .map((x) => ({ id: x.id, nome: x.nome, tipo: x.tipo }));
}

/**
 * Respostas do corpo ({ item_id: valor }) contra os itens do motivo. `null` tira
 * a resposta. Item de foto NAO se responde aqui (a foto vai em /fotos).
 * Devolve o objeto normalizado (valor ou null).
 */
function validarRespostas(itens, respostas, { estrito = true, ignorados = null } = {}) {
    if (!respostas || typeof respostas !== 'object' || Array.isArray(respostas)) throw erro(400, 'checklist_invalido', 'checklist: objeto { item_id: valor }');
    const chaves = Object.keys(respostas);
    if (chaves.length > MAX_RESPOSTAS) throw erro(400, 'checklist_invalido', `checklist: ate ${MAX_RESPOSTAS} itens`);
    const porId = new Map(itens.map((x) => [x.id, x]));
    const saida = {};
    for (const id of chaves) {
        const it = porId.get(id);
        // Fora do /checklist (concluir com o rascunho do aparelho): item que nao
        // existe mais, desativado ou de foto e IGNORADO e devolvido em `ignorados`.
        if (!estrito && (!it || it.tipo === 'foto')) { ignorados?.push(String(id).slice(0, 40)); continue; }
        if (!it) throw erro(400, 'checklist_invalido', `Item "${String(id).slice(0, 40)}" nao e do checklist desta OS`, { item: String(id).slice(0, 40) });
        if (it.tipo === 'foto') throw erro(400, 'checklist_invalido', `"${it.nome}" e foto: envie pela rota de fotos`, { item: id });
        const v = respostas[id];
        if (v === null) { saida[id] = null; continue; }
        const ruim = () => erro(400, 'checklist_invalido', `"${it.nome}": valor invalido para ${it.tipo}`, { item: id });
        if (it.tipo === 'marcar') { if (typeof v !== 'boolean') throw ruim(); saida[id] = v; }
        else if (it.tipo === 'numero') { if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e6) throw ruim(); saida[id] = v; }
        else if (it.tipo === 'opcao') { if (typeof v !== 'string' || !(it.opcoes || []).some((o) => o.id === v)) throw ruim(); saida[id] = v; }
        else { const t = texto(v, 500); if (typeof v !== 'string' || !t) throw ruim(); saida[id] = t; }
    }
    return saida;
}

/** Junta respostas novas nas gravadas (null tira). */
function juntarRespostas(atual, novas) {
    const saida = { ...(atual && typeof atual === 'object' ? atual : {}) };
    for (const [k, v] of Object.entries(novas)) { if (v === null) delete saida[k]; else saida[k] = v; }
    return saida;
}

/** "Recebido por": texto ou { nome, parentesco? }. Nada = null. */
function recebidoPor(v) {
    if (v === undefined || v === null || v === '') return null;
    const obj = typeof v === 'string' ? { nome: v } : v;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw erro(400, 'recebido_por_invalido', 'recebido_por: nome (texto) ou { nome, parentesco? }');
    const nome = texto(obj.nome, 120);
    if (typeof obj.nome !== 'string' || nome.length < 2) throw erro(400, 'recebido_por_invalido', 'recebido_por.nome: 2 a 120 caracteres');
    if (obj.parentesco !== undefined && obj.parentesco !== null && typeof obj.parentesco !== 'string') throw erro(400, 'recebido_por_invalido', 'recebido_por.parentesco: texto');
    return { nome, parentesco: texto(obj.parentesco, 40) || null };
}

/**
 * Corpo NORMALIZADO para a auditoria (nunca o req.body cru). Coordenada de GPS
 * NAO vai para a auditoria (fica so na OS): so se o toque teve localizacao.
 */
function corpoParaAuditoria(acao, b = {}) {
    const s = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : (v === null || typeof v === 'number' || typeof v === 'boolean' ? v : undefined));
    const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, MAX_AUXILIARES + 1).map((x) => x.slice(0, 100)) : undefined);
    const geo = () => (b.geo !== undefined && b.geo !== null ? { com_gps: true } : { com_gps: false, motivo_sem_gps: s(b.motivo_sem_gps, 120) });
    const base = { chave: s(b.chave, 100), versao: Number.isInteger(b.versao) ? b.versao : undefined };
    let campos = {};
    if (acao === 'gerar') {
        campos = {
            motivo: s(b.motivo, 30), prioridade: s(b.prioridade, 20), externa: typeof b.externa === 'boolean' ? b.externa : undefined,
            descricao: s(b.descricao, 500), servico_id: s(b.servico_id, 100),
            tecnico_id: s(b.tecnico_id, 100), auxiliares: ids(b.auxiliares),
            data: s(b.data, 10), janela: s(b.janela, 10), hora: s(b.hora, 5),
        };
    } else if (acao === 'atribuir') {
        campos = { tecnico_id: s(b.tecnico_id, 100), auxiliares: ids(b.auxiliares) };
    } else if (acao === 'agendar') {
        campos = { data: s(b.data, 10), janela: s(b.janela, 10), hora: s(b.hora, 5), tecnico_id: s(b.tecnico_id, 100), auxiliares: ids(b.auxiliares) };
    } else if (acao === 'checkin') {
        campos = geo();
    } else if (acao === 'concluir') {
        const rp = b.recebido_por;
        const nomeRp = typeof rp === 'string' ? rp : (rp && typeof rp === 'object' ? rp.nome : undefined);
        campos = {
            servico_prestado: s(b.servico_prestado, 500), ...geo(),
            recebido_por: typeof nomeRp === 'string' ? nomeRp.slice(0, 120) : undefined,
            checklist: b.checklist && typeof b.checklist === 'object' && !Array.isArray(b.checklist) ? Object.keys(b.checklist).slice(0, MAX_RESPOSTAS).map((k) => k.slice(0, 40)) : undefined,
            justificativa_sem_foto: s(b.justificativa_sem_foto, 200),
        };
    } else if (acao === 'foto_remover') {
        campos = { motivo: s(b.motivo, 200) };
    } else if (acao === 'checklist') {
        const r = b.respostas;
        campos = { itens: r && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r).slice(0, MAX_RESPOSTAS).map((k) => k.slice(0, 40)) : undefined };
    } else if (acao === 'foto') {
        // NUNCA o base64: so o metadado e o tamanho (conta do base64, sem decodificar).
        const bruto = typeof b.conteudo_base64 === 'string' ? b.conteudo_base64.replace(/^data:[^;,]{0,100};base64,/, '').replace(/\s+/g, '') : '';
        const tam = bruto ? Math.max(0, Math.floor((bruto.length * 3) / 4) - (bruto.endsWith('==') ? 2 : bruto.endsWith('=') ? 1 : 0)) : null;
        campos = { item_id: s(b.item_id, 40), legenda: s(b.legenda, 200), nome_arquivo: s(b.nome_arquivo, 120), tamanho_bytes: tam };
    } else if (acao === 'pendente') {
        campos = { motivo: s(b.motivo, 30), texto: s(b.texto, 500), ...geo() };
    } else if (acao === 'cancelar') {
        campos = { motivo: s(b.motivo, 300) };
    } else if (acao === 'comentario') {
        campos = { texto: s(b.texto, 500) };
    } else if (acao === 'aviso') {
        // O texto que vai ao cliente fica inteiro no evento da OS; aqui so o comeco.
        campos = { modelo: s(b.modelo, 20), texto: s(b.texto, 200) };
    }
    const saida = {};
    for (const [k, v] of Object.entries({ ...base, ...campos })) if (v !== undefined) saida[k] = v;
    return saida;
}

/**
 * @param {object} deps
 *   db       Firestore
 *   sse      { notificar(recurso) } (opcional) — avisa 'os' (e 'ocorrencias' quando a ocorrencia muda)
 *   agora    () => ms
 *   popPorId (db, id) => { id, nome } | null — services/popRede
 */
function criarOs({ db, sse = null, agora = () => Date.now(), popPorId = null, armazenamento = null } = {}) {
    const col = () => db.collection(COLECAO);
    const arm = () => armazenamento || armazenamentoPadrao.obter();
    const lerChecklists = () => CFG.ler(db, 'checklists', agora());
    const avisar = (...recursos) => {
        for (const r of recursos) { try { sse?.notificar(r); } catch (_) { /* aviso nao derruba a escrita */ } }
    };
    const popDe = async (popId) => {
        if (popId === null || popId === undefined) return null;
        const p = popPorId ? await popPorId(db, String(popId)) : null;
        return { id: String(popId), nome: p?.nome ?? null };
    };
    const popGravado = (os) => (os.pop_id === null || os.pop_id === undefined ? null : { id: String(os.pop_id), nome: os.pop ?? null });

    function idValido(id) {
        if (!ID_SEGURO.test(String(id ?? ''))) throw naoEncontrada();
        return String(id);
    }

    /**
     * Tecnico e auxiliares: usuarios ATIVOS, sem repetir, ate 3 auxiliares.
     * `tecnicoId` null = sem tecnico (e sem auxiliares).
     */
    async function lerEquipe(tecnicoId, auxiliares) {
        if (tecnicoId === null || tecnicoId === undefined || tecnicoId === '') {
            if (Array.isArray(auxiliares) && auxiliares.length) throw erro(400, 'equipe_invalida', 'Auxiliar sem tecnico: escolha o tecnico primeiro');
            return [];
        }
        const aux = auxiliares === undefined || auxiliares === null ? [] : auxiliares;
        if (!Array.isArray(aux) || aux.length > MAX_AUXILIARES) throw erro(400, 'equipe_invalida', `auxiliares: lista de ate ${MAX_AUXILIARES}`);
        if (typeof tecnicoId !== 'string' || aux.some((x) => typeof x !== 'string')) throw erro(400, 'equipe_invalida', 'tecnico_id/auxiliares: ids de usuario (texto)');
        const ids = [tecnicoId, ...aux];
        if (ids.some((x) => !ID_SEGURO.test(x))) throw erro(400, 'equipe_invalida', 'tecnico_id/auxiliares: ids de usuario');
        if (new Set(ids).size !== ids.length) throw erro(400, 'equipe_invalida', 'O mesmo usuario aparece duas vezes na equipe');
        const pessoas = [];
        for (const id of ids) {
            const u = await db.collection('usuarios').doc(id).get();
            if (!u.exists || u.data()?.ativo === false) throw erro(400, 'equipe_invalida', `Usuario "${id}" nao existe ou esta desativado`, { usuario_id: id });
            pessoas.push({ id, ...u.data() });
        }
        return pessoas;
    }

    /**
     * Quem entra na equipe tem que EXECUTAR OS (os.executar ou acesso total) e ver
     * o POP da OS. `acessoDe(u)` = config/papeis.resolverAcesso; `popPermitidoPara`
     * vem da porta (mesma comparacao do middleware). Sem eles ninguem passa.
     */
    function conferirEquipe(pessoas, pop, { acessoDe = null, popPermitidoPara = null } = {}) {
        for (const u of pessoas) {
            const acesso = acessoDe ? acessoDe(u) : null;
            const executa = Boolean(acesso && (acesso.acessoTotal || acesso.permissoes.has('os.executar')));
            const vePop = Boolean(acesso && (acesso.pops === null || (pop !== null && popPermitidoPara && popPermitidoPara(acesso, pop))));
            if (!executa || !vePop) {
                throw erro(409, 'equipe_sem_acesso', `"${u.nome || u.login || u.id}" nao executa OS ou nao ve o POP desta`, { usuario_id: u.id });
            }
        }
    }

    const camposEquipe = (pessoas) => ({
        tecnico_id: pessoas[0]?.id ?? null,
        tecnico_nome: pessoas[0] ? (pessoas[0].nome || pessoas[0].login || pessoas[0].id) : null,
        auxiliares: pessoas.slice(1).map((p) => p.id),
        auxiliares_nomes: pessoas.slice(1).map((p) => p.nome || p.login || p.id),
        equipe: pessoas.map((p) => p.id),
    });

    /**
     * Sobreposicao (aviso, nunca bloqueio): para cada pessoa da equipe, as outras
     * OS em aberto dela no mesmo dia e na mesma faixa (manha/tarde).
     */
    async function sobreposicao(osId, equipe, agenda, { podePop = () => true } = {}) {
        if (!agenda || !Array.isArray(equipe) || !equipe.length) return [];
        const faixa = faixaDe(agenda);
        const saida = [];
        for (const u of equipe) {
            const snap = await col().where('equipe', 'array-contains', u).where('agenda_data', '==', agenda.data).limit(50).get();
            const outras = snap.docs.filter((d) => d.id !== osId && d.data()?.em_aberto && faixaDe(d.data()?.agenda) === faixa);
            if (!outras.length) continue;
            // OS de POP fora do acesso de quem pede: conta no total, mas id e numero nao saem.
            const visiveis = outras.filter((d) => podePop(popGravado(d.data())))
                .map((d) => ({ id: d.id, numero: d.data().numero ?? null, janela: d.data().agenda?.janela ?? null, hora: d.data().agenda?.hora ?? null }));
            saida.push({ usuario_id: u, data: agenda.data, faixa, total: outras.length, os: visiveis, ocultas: outras.length - visiveis.length });
        }
        return saida;
    }

    /** OS em aberto da ocorrencia (para oferecer encerrar a ocorrencia junto). */
    async function abertasDaOcorrencia(ocorrenciaId) {
        const snap = await col().where('ocorrencia_id', '==', String(ocorrenciaId)).limit(50).get();
        return snap.docs.filter((d) => d.data()?.em_aberto).length;
    }

    const eventoOcorrencia = (tx, ocorrenciaId, osId, tipo, textoEv, ator, quando) => {
        if (!ocorrenciaId) return;
        const ref = db.collection(OC.COLECAO).doc(String(ocorrenciaId)).collection(OC.SUB_EVENTOS).doc(`e${agora()}-os-${osId}-${tipo}`);
        tx.set(ref, { tipo: 'os', os_id: osId, os_evento: tipo, texto: textoEv, por: quem(ator), em: quando });
    };

    /**
     * Gerar OS a partir de uma ocorrencia em aberto e com contrato. Tecnico e
     * agenda sao opcionais; vindo os dois, a OS ja nasce `agendada`.
     * `podePop(pop|null)`: escopo de POP de quem pede (fora = 404).
     */
    async function gerar(ocorrenciaId, corpo = {}, ator = null, { podePop = () => true, acessoDe = null, popPermitidoPara = null } = {}) {
        exigirChave(corpo);
        if (!ID_SEGURO.test(String(ocorrenciaId ?? ''))) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
        const motivo = String(corpo.motivo ?? '');
        if (!MOTIVOS.includes(motivo)) throw erro(400, 'motivo_invalido', `motivo: ${MOTIVOS.join(' | ')}`);
        if (corpo.prioridade !== undefined && !CFG.PRIORIDADES.includes(corpo.prioridade)) throw erro(400, 'prioridade_invalida', `prioridade: ${CFG.PRIORIDADES.join(' | ')}`);
        if (corpo.externa !== undefined && typeof corpo.externa !== 'boolean') throw erro(400, 'externa_invalida', 'externa: true/false');
        let servicoId = null;
        if (corpo.servico_id !== undefined && corpo.servico_id !== null && corpo.servico_id !== '') {
            if (!ID_SEGURO.test(String(corpo.servico_id))) throw erro(400, 'servico_id_invalido', 'servico_id invalido');
            servicoId = String(corpo.servico_id);
        }
        const temAgenda = corpo.data !== undefined || corpo.janela !== undefined;
        const agenda = temAgenda ? validarAgenda(corpo, agora()) : null;
        const tecnicoId = corpo.tecnico_id === undefined || corpo.tecnico_id === null || corpo.tecnico_id === '' ? null : corpo.tecnico_id;
        if (agenda && tecnicoId === null) throw erro(400, 'agenda_sem_tecnico', 'Para agendar, escolha o tecnico');
        const pessoas = await lerEquipe(tecnicoId, corpo.auxiliares);
        const descricao = texto(corpo.descricao, 2000) || null;
        const cfg = await CFG.lerTudo(db, agora());

        const normal = {
            ocorrencia_id: String(ocorrenciaId), motivo, prioridade: corpo.prioridade ?? null, externa: corpo.externa === true,
            descricao, servico_id: servicoId, agenda, equipe: pessoas.map((p) => p.id),
        };
        const corpoHash = hash(normal);
        const id = idDaChave('s', ator, corpo.chave);
        const ref = col().doc(id);
        const ocRef = db.collection(OC.COLECAO).doc(String(ocorrenciaId));
        const criadaMs = agora();
        const criada = new Date(criadaMs).toISOString();
        const ano = OC.anoBrt(criadaMs);
        const contRef = db.collection(OC.CONTADORES).doc(`${CONTADOR_PREFIXO}${ano}`);

        const r = await db.runTransaction(async (tx) => {
            const ja = await tx.get(ref);
            if (ja.exists) {
                // Repeticao tambem passa pelo escopo de POP: tirar o POP de alguem nao
                // deixa a resposta repetida mostrar a OS dele.
                if (!podePop(popGravado(ja.data() || {}))) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
                if (ja.data()?.corpo_hash !== corpoHash) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outros dados: gere uma chave nova.');
                return { repetido: true, dados: ja.data() };
            }
            const oc = await tx.get(ocRef);
            if (!oc.exists) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
            const o = oc.data() || {};
            if (!o.em_aberto) throw erro(409, 'ocorrencia_fechada', 'Ocorrencia encerrada ou cancelada nao gera OS');
            if (!o.contrato_id) throw erro(409, 'ocorrencia_sem_contrato', 'A OS precisa do contrato (endereco e POP): ligue a ocorrencia a um contrato antes');
            const k = await tx.get(db.collection('cad_contratos').doc(String(o.contrato_id)));
            if (!k.exists) throw erro(409, 'contrato_nao_encontrado', 'O contrato desta ocorrencia nao existe mais');
            const contrato = k.data() || {};
            const pop = await popDe(contrato.pop_id);
            // POP conferido ANTES das outras regras: fora do acesso nada se revela.
            if (!podePop(pop)) throw erro(404, 'nao_encontrado', 'Ocorrencia nao encontrada');
            const clienteId = contrato.cliente_id ?? o.cliente_id ?? null;
            const cli = clienteId ? await tx.get(db.collection('cad_clientes').doc(String(clienteId))) : null;
            if (servicoId) {
                const sv = await tx.get(db.collection('cad_servicos').doc(servicoId));
                if (!sv.exists || String(sv.data()?.contrato_id ?? '') !== String(o.contrato_id)) throw erro(409, 'servico_de_outro_contrato', 'Este servico nao e do contrato da ocorrencia');
            }
            const cont = await tx.get(contRef);
            conferirEquipe(pessoas, pop, { acessoDe, popPermitidoPara });

            const n = Number(cont.exists ? cont.data()?.ultimo ?? 0 : 0) + 1;
            const prioridade = normal.prioridade || o.prioridade || 'normal';
            const status = agenda && pessoas.length ? 'agendada' : 'aberta';
            const dados = {
                numero: numeroDe(ano, n), ocorrencia_id: String(ocorrenciaId), protocolo: o.protocolo ?? null,
                cliente_id: clienteId, cliente_nome: cli?.exists ? (cli.data()?.nome ?? null) : null,
                contrato_id: String(o.contrato_id), servico_id: servicoId,
                pop_id: pop?.id ?? null, pop: pop?.nome ?? null,
                motivo, externa: normal.externa, prioridade, prazo_em: OC.prazoDe(criada, prioridade, cfg.sla),
                descricao: descricao ?? o.descricao ?? null,
                // Copia do endereco de instalacao no momento da OS (o tecnico nao depende de outra leitura).
                endereco: contrato.endereco_instalacao ?? null,
                contato: o.contato ?? null,
                ...camposEquipe(pessoas),
                agenda, agenda_data: agenda?.data ?? null,
                status, em_aberto: true,
                checkin: null, checkout: null, servico_prestado: null, recebido_por: null, pendencia: null,
                checklist: {}, fotos_total: 0, fotos_enviadas: 0, fotos_por_item: {}, fotos_dispensadas: null, fotos_falha: null,
                diagnostico: null, motivo_cancelamento: null, legado: null,
                criada_por: quem(ator), criada_em: criada, atualizada_em: criada, concluida_em: null,
                versao: 1, corpo_hash: corpoHash,
            };
            tx.set(contRef, { ultimo: n, atualizado_em: criada });
            tx.set(ref, dados);
            tx.set(ref.collection(SUB_EVENTOS).doc(idEvento(criadaMs, 1, 'a-criada')), { tipo: 'criada', para: status, texto: null, por: quem(ator), em: criada });
            if (status === 'agendada') {
                tx.set(ref.collection(SUB_EVENTOS).doc(idEvento(criadaMs, 1, 'b-agendada')), {
                    tipo: 'agendada', para: 'agendada', agenda, equipe: dados.equipe, texto: null, por: quem(ator), em: criada,
                });
            }
            const osIds = Array.isArray(o.os_ids) ? o.os_ids : [];
            tx.update(ocRef, { os_ids: [...osIds.filter((x) => x !== id), id], atualizada_em: criada });
            eventoOcorrencia(tx, ocorrenciaId, id, 'gerada', `${dados.numero} gerada (${motivo})`, ator, criada);
            return { repetido: false, dados };
        });
        if (!r.repetido) avisar('os', 'ocorrencias');
        const aviso = r.repetido ? [] : await sobreposicao(id, r.dados.equipe, r.dados.agenda, { podePop });
        return { ok: true, repetido: r.repetido, os: publico(id, r.dados, agora()), sobreposicao: aviso };
    }

    /** Le a OS na transacao e confere existencia. */
    async function carregar(tx, ref) {
        const d = await tx.get(ref);
        if (!d.exists) throw naoEncontrada();
        return d.data() || {};
    }

    /**
     * Uma mudanca com versao, numa transacao. `montar(atual, { quando })` devolve
     * { mudar, evento, ocEvento?, extra? }. `executor`: so o tecnico/auxiliar da
     * OS passa, a menos que `podeQualquer` (os.despachar ou acesso total). Fora
     * da equipe = 404 (nao revela).
     */
    async function alterar(id, corpo, ator, { executor = false, podeQualquer = false, montar }) {
        exigirVersao(corpo);
        const ref = col().doc(idValido(id));
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            // Fora da equipe ANTES da versao: o 409 `versao` devolve a OS inteira.
            const atual = await carregar(tx, ref);
            if (executor && !podeQualquer && !ehMembro(atual, ator)) throw naoEncontrada();
            if (corpo.versao !== Number(atual.versao ?? 0)) {
                throw erro(409, 'versao', 'Alguem mudou esta OS agora. Recarregue e confira.', { atual: publico(ref.id, atual, agora()) });
            }
            const plano = await montar(atual, { quando });
            const versao = Number(atual.versao ?? 0) + 1;
            const mudar = { ...plano.mudar, atualizada_em: quando, versao };
            if (mudar.status) mudar.em_aberto = !FINAIS.includes(mudar.status);
            tx.update(ref, mudar);
            tx.set(ref.collection(SUB_EVENTOS).doc(idEvento(agora(), versao, plano.evento.tipo)), {
                texto: null, ...plano.evento, por: quem(ator), em: quando,
            });
            if (plano.ocEvento) eventoOcorrencia(tx, atual.ocorrencia_id, ref.id, plano.ocEvento.tipo, plano.ocEvento.texto, ator, quando);
            return { dados: { ...atual, ...mudar }, extra: plano.extra ?? {}, ocMudou: Boolean(plano.ocEvento) };
        });
        avisar('os', ...(r.ocMudou ? ['ocorrencias'] : []));
        return { ok: true, os: publico(ref.id, r.dados, agora()), ...r.extra };
    }

    /** Despacho: troca tecnico/auxiliares (antes de sair para o campo). */
    async function atribuir(id, corpo = {}, ator = null, { acessoDe = null, popPermitidoPara = null, podePop = () => true } = {}) {
        exigirVersao(corpo);
        if (corpo.tecnico_id === undefined) throw erro(400, 'equipe_invalida', 'tecnico_id (ou null para tirar) obrigatorio');
        const pessoas = await lerEquipe(corpo.tecnico_id, corpo.auxiliares);
        const r = await alterar(id, corpo, ator, {
            montar: async (atual) => {
                if (!ATRIBUIVEL.includes(atual.status)) {
                    throw erro(409, FINAIS.includes(atual.status) ? 'os_fechada' : 'os_em_campo', `OS "${atual.status}" nao troca de equipe`, { status: atual.status });
                }
                if (!pessoas.length && atual.status === 'agendada') throw erro(409, 'sem_tecnico', 'OS agendada precisa de tecnico: reagende ou cancele');
                conferirEquipe(pessoas, popGravado(atual), { acessoDe, popPermitidoPara });
                const eq = camposEquipe(pessoas);
                return {
                    mudar: eq,
                    evento: { tipo: 'atribuicao', de: atual.equipe ?? [], para: eq.equipe, texto: eq.tecnico_nome },
                };
            },
        });
        return { ...r, sobreposicao: await sobreposicao(r.os.id, r.os.equipe, r.os.agenda, { podePop }) };
    }

    /** Despacho: agenda (dia + janela) e, se vier, a equipe. aberta/pendente/a_caminho/agendada -> agendada. */
    async function agendar(id, corpo = {}, ator = null, { acessoDe = null, popPermitidoPara = null, podePop = () => true } = {}) {
        exigirVersao(corpo);
        const agenda = validarAgenda(corpo, agora());
        const trocaEquipe = corpo.tecnico_id !== undefined;
        const pessoas = trocaEquipe ? await lerEquipe(corpo.tecnico_id, corpo.auxiliares) : null;
        const r = await alterar(id, corpo, ator, {
            montar: async (atual) => {
                exigirTransicao(atual.status, 'agendada');
                // A `pendencia` anterior fica gravada (e na linha do tempo): reagendar nao apaga o porque.
                const mudar = { status: 'agendada', agenda, agenda_data: agenda.data };
                if (trocaEquipe) {
                    conferirEquipe(pessoas, popGravado(atual), { acessoDe, popPermitidoPara });
                    Object.assign(mudar, camposEquipe(pessoas));
                }
                const equipe = trocaEquipe ? mudar.equipe : (atual.equipe ?? []);
                if (!equipe.length) throw erro(409, 'sem_tecnico', 'Escolha o tecnico antes de agendar');
                const reagendar = atual.status !== 'aberta';
                return {
                    mudar,
                    evento: { tipo: reagendar ? 'reagendada' : 'agendada', de: atual.status, para: 'agendada', agenda, agenda_antes: atual.agenda ?? null, equipe },
                };
            },
        });
        return { ...r, sobreposicao: await sobreposicao(r.os.id, r.os.equipe, r.os.agenda, { podePop }) };
    }

    /** Tecnico: "a caminho". */
    async function aCaminho(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        return alterar(id, corpo, ator, {
            executor: true, podeQualquer,
            montar: async (atual) => {
                exigirTransicao(atual.status, 'a_caminho');
                return { mudar: { status: 'a_caminho' }, evento: { tipo: 'a_caminho', de: atual.status, para: 'a_caminho' } };
            },
        });
    }

    /** Tecnico: "cheguei" (check-in, GPS opcional). agendada/a_caminho -> em_execucao. */
    async function checkin(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        const geo = localizacao(corpo);
        return alterar(id, corpo, ator, {
            executor: true, podeQualquer,
            montar: async (atual, { quando }) => {
                exigirTransicao(atual.status, 'em_execucao');
                return {
                    mudar: { status: 'em_execucao', checkin: { em: quando, ...geo, por: quem(ator) } },
                    evento: { tipo: 'checkin', de: atual.status, para: 'em_execucao', sem_gps: geo.sem_gps },
                };
            },
        });
    }

    /**
     * Tecnico: concluir (check-out, GPS opcional). em_execucao -> concluida.
     * Fatia E3: item obrigatorio do checklist do motivo sem resposta (ou foto
     * obrigatoria sem foto) = 409 `checklist_incompleto` com `faltando`, e nada
     * muda. O corpo pode trazer `checklist` (respostas do rascunho do aparelho,
     * gravadas junto), `servico_prestado` e `recebido_por`. Armazenamento fora
     * do ar: `justificativa_sem_foto` dispensa as fotos e a OS fica marcada
     * (`fotos_dispensadas`, decisao 8 do plano). Concluir a OS so OFERECE
     * encerrar a ocorrencia (`sugerir_encerrar`); nunca encerra sozinho.
     */
    async function concluir(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        const geo = localizacao(corpo);
        const servico = texto(corpo.servico_prestado, 2000) || null;
        const recebido = recebidoPor(corpo.recebido_por);
        const checklists = await lerChecklists();
        const justificativa = texto(corpo.justificativa_sem_foto, 300);
        const naoConfigurado = !arm().disponivel;
        const falhaRecente = ultimaFalhaArmazenamento > 0 && agora() - ultimaFalhaArmazenamento < FALHA_ARMAZENAMENTO_MS;
        const ignorados = [];
        const r = await alterar(id, corpo, ator, {
            executor: true, podeQualquer,
            montar: async (atual, { quando }) => {
                exigirTransicao(atual.status, 'concluida');
                const itens = itensDoMotivo(checklists, atual.motivo);
                ignorados.length = 0;
                const novas = corpo.checklist === undefined ? {} : validarRespostas(itens, corpo.checklist, { estrito: false, ignorados });
                const respostas = juntarRespostas(atual.checklist, novas);
                // Armazenamento "fora": sem bucket, falha real nos ultimos 10 min, ou
                // falha de foto registrada NESTA OS (bucket existe, mas caiu na visita).
                const causa = naoConfigurado ? 'nao_configurado' : (falhaRecente || atual.fotos_falha) ? 'falha' : null;
                const semFoto = causa !== null && justificativa.length >= 10;
                const faltando = faltandoNoChecklist(itens, respostas, atual.fotos_por_item, { semFoto });
                if (faltando.length) {
                    throw erro(409, 'checklist_incompleto', `Falta preencher: ${faltando.map((x) => x.nome).join(', ')}`, {
                        faltando, armazenamento_disponivel: causa === null, ignorados: [...ignorados],
                    });
                }
                const fotosFaltando = semFoto ? faltandoNoChecklist(itens, respostas, atual.fotos_por_item).filter((x) => x.tipo === 'foto').map((x) => x.id) : [];
                return {
                    mudar: {
                        status: 'concluida', concluida_em: quando, servico_prestado: servico, recebido_por: recebido,
                        checklist: respostas,
                        // Foto dispensada SEMPRE fica para revisao de quem despacha (item 4 da
                        // revisao): o tecnico fecha na casa do cliente, o controle vem depois.
                        ...(fotosFaltando.length ? {
                            fotos_dispensadas: { itens: fotosFaltando, motivo: justificativa, causa: naoConfigurado ? 'nao_configurado' : 'falha', revisar: true, em: quando, por: quem(ator) },
                        } : {}),
                        checkout: { em: quando, ...geo, por: quem(ator) },
                    },
                    evento: {
                        tipo: 'concluida', de: atual.status, para: 'concluida', texto: servico, recebido_por: recebido, sem_gps: geo.sem_gps,
                        ...(fotosFaltando.length ? { fotos_dispensadas: fotosFaltando } : {}),
                    },
                    ocEvento: { tipo: 'concluida', texto: `${atual.numero ?? 'OS'} concluida${servico ? `: ${servico.slice(0, 200)}` : ''}` },
                };
            },
        });
        const abertas = r.os.ocorrencia_id ? await abertasDaOcorrencia(r.os.ocorrencia_id) : 0;
        return { ...r, ignorados: [...ignorados], ocorrencia: { id: r.os.ocorrencia_id ?? null, os_em_aberto: abertas, sugerir_encerrar: abertas === 0 } };
    }

    /** Tecnico: pendente (cliente ausente, falta material, outra visita). Saindo da execucao, grava o check-out. */
    async function pendente(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        const motivo = String(corpo.motivo ?? '');
        if (!MOTIVOS_PENDENCIA.includes(motivo)) throw erro(400, 'motivo_invalido', `motivo: ${MOTIVOS_PENDENCIA.join(' | ')}`);
        const t = texto(corpo.texto, 500) || null;
        if (motivo === 'outro' && !t) throw erro(400, 'texto_obrigatorio', 'Motivo "outro": escreva o que aconteceu');
        const geo = localizacao(corpo);
        return alterar(id, corpo, ator, {
            executor: true, podeQualquer,
            montar: async (atual, { quando }) => {
                exigirTransicao(atual.status, 'pendente');
                const mudar = { status: 'pendente', pendencia: { motivo, texto: t, em: quando, por: quem(ator) } };
                if (atual.status === 'em_execucao') mudar.checkout = { em: quando, ...geo, por: quem(ator) };
                return {
                    mudar,
                    evento: { tipo: 'pendente', de: atual.status, para: 'pendente', motivo, texto: t, ...(mudar.checkout ? { sem_gps: geo.sem_gps } : {}) },
                };
            },
        });
    }

    /**
     * Tecnico: marca/preenche itens do checklist (fatia E3), com `versao`. So com
     * a OS em execucao; fora da equipe = 404. `respostas`: { item_id: valor },
     * null tira. Devolve o que ainda falta (`checklist_faltando`).
     */
    async function marcarChecklist(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        const checklists = await lerChecklists();
        return alterar(id, corpo, ator, {
            executor: true, podeQualquer,
            montar: async (atual) => {
                if (atual.status !== EM_EXECUCAO) throw erro(409, 'os_fora_de_execucao', 'Checklist so com a OS em execucao (depois do check-in)', { status: atual.status });
                const itens = itensDoMotivo(checklists, atual.motivo);
                const novas = validarRespostas(itens, corpo.respostas);
                if (!Object.keys(novas).length) throw erro(400, 'checklist_invalido', 'respostas: pelo menos um item');
                const respostas = juntarRespostas(atual.checklist, novas);
                const faltando = faltandoNoChecklist(itens, respostas, atual.fotos_por_item);
                return {
                    mudar: { checklist: respostas },
                    evento: { tipo: 'checklist', itens: Object.keys(novas), faltando: faltando.length },
                    extra: { checklist_faltando: faltando },
                };
            },
        });
    }

    /** Visao publica da foto (sem caminho no bucket nem hash do corpo). */
    const visaoFoto = (fid, d = {}) => {
        const { caminho: _c, corpo_hash: _h, ...resto } = d;
        return { id: fid, ...resto };
    };
    const armIndisponivel = () => erro(503, 'armazenamento_indisponivel', 'Armazenamento de arquivos nao configurado (FIREBASE_STORAGE_BUCKET): a foto nao foi gravada.');

    /** Confere OS para foto: existe, equipe, em execucao, item de foto do motivo, teto. */
    function conferirParaFoto(atual, ator, podeQualquer, itemId, checklists) {
        if (!podeQualquer && !ehMembro(atual, ator)) throw naoEncontrada();
        if (atual.status !== EM_EXECUCAO) throw erro(409, 'os_fora_de_execucao', 'Foto so com a OS em execucao (depois do check-in)', { status: atual.status });
        if (itemId !== null) {
            const it = itensDoMotivo(checklists, atual.motivo).find((x) => x.id === itemId);
            if (!it || it.tipo !== 'foto') throw erro(400, 'item_invalido', `"${itemId}" nao e item de foto do checklist desta OS`);
        }
        if (Number(atual.fotos_total ?? 0) >= MAX_FOTOS || Number(atual.fotos_enviadas ?? atual.fotos_total ?? 0) >= MAX_FOTOS_ENVIADAS) {
            throw erro(409, 'fotos_demais', `Ja tem ${MAX_FOTOS} fotos nesta OS (teto)`, { limite: MAX_FOTOS });
        }
    }

    /**
     * Tecnico: envia uma foto (JSON com base64, como os documentos da A5). Tipo
     * pelos BYTES (so JPG/PNG: 415), ate 5 MB (413); sem armazenamento = 503.
     * Em qualquer recusa nada e gravado (nem objeto, nem metadado, nem evento).
     * `chave` = id da foto (clique duplo nao duplica). Nao muda a `versao` da OS
     * (como o comentario): so o contador de fotos, que o concluir le.
     */
    async function enviarFoto(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        exigirChave(corpo);
        if (!corpo || typeof corpo !== 'object' || Array.isArray(corpo)) throw erro(400, 'dados_invalidos', 'corpo deve ser um objeto');
        for (const k of Object.keys(corpo)) {
            if (!['chave', 'item_id', 'legenda', 'nome_arquivo', 'conteudo_base64'].includes(k)) throw erro(400, 'dados_invalidos', `campo desconhecido: ${k.slice(0, 40)}`);
        }
        const itemId = corpo.item_id === undefined || corpo.item_id === null || corpo.item_id === '' ? null : String(corpo.item_id);
        if (itemId !== null && !/^[a-z0-9_]{1,40}$/.test(itemId)) throw erro(400, 'item_invalido', 'item_id invalido');
        const legenda = texto(corpo.legenda, 200) || null;
        const arq = armazenamentoPadrao.lerArquivoBase64(corpo.conteudo_base64);
        if (arq.erro?.codigo === 'arquivo_grande') throw erro(413, 'arquivo_grande', 'Foto maior que 5 MB: reduza antes de enviar');
        if (arq.erro?.codigo === 'tipo_arquivo' || (arq.formato && !FORMATOS_FOTO.includes(arq.formato.ext))) {
            throw erro(415, 'tipo_arquivo', 'So JPG ou PNG (conferido pelo conteudo do arquivo)');
        }
        if (arq.erro) throw erro(400, 'arquivo_invalido', arq.erro.mensagem);
        if (!armazenamentoPadrao.imagemCompleta(arq.buffer, arq.formato.ext)) {
            throw erro(400, 'arquivo_incompleto', 'A foto chegou cortada (sem o fim do arquivo). Envie de novo.');
        }
        const a = arm();
        if (!a.disponivel) throw armIndisponivel();
        const checklists = await lerChecklists();
        const ref = col().doc(idValido(id));
        const fid = idDaChave('f', ator, `${ref.id}|${corpo.chave}`);
        const fRef = ref.collection(SUB_ANEXOS).doc(fid);
        const sha = crypto.createHash('sha256').update(arq.buffer).digest('hex');
        const corpoHash = hash({ itemId, legenda, sha });

        // Antes de subir o arquivo: OS, equipe, status, teto e chave repetida.
        const pre = await ref.get();
        if (!pre.exists) throw naoEncontrada();
        const atualPre = pre.data() || {};
        if (!podeQualquer && !ehMembro(atualPre, ator)) throw naoEncontrada();
        const ja = await fRef.get();
        if (ja.exists) {
            if (ja.data()?.corpo_hash !== corpoHash) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outra foto: gere uma chave nova.');
            return { ok: true, repetido: true, foto: visaoFoto(fid, ja.data()), os: publico(ref.id, atualPre, agora()) };
        }
        conferirParaFoto(atualPre, ator, podeQualquer, itemId, checklists);

        const ext = arq.formato.ext;
        const caminho = `atendimento/os/${ref.id}/${fid}-${sha.slice(0, 16)}.${ext}`;
        const nomeDownload = `${String(atualPre.numero || ref.id).replace(/[^A-Za-z0-9-]/g, '')}-${fid.slice(0, 9)}.${ext}`;
        try {
            await a.salvar(caminho, arq.buffer, { contentType: arq.formato.mime, nomeDownload });
        } catch (e) {
            console.error('⚠️ foto da OS (salvar no storage):', e?.message);
            // Falha real: vale para o concluir com justificativa (processo e esta OS).
            ultimaFalhaArmazenamento = agora();
            try { await ref.update({ fotos_falha: { em: new Date(agora()).toISOString(), por: quem(ator) } }); }
            catch (e2) { console.error('⚠️ foto da OS (marcar falha):', e2?.message); }
            throw erro(503, 'armazenamento_falhou', 'Nao consegui gravar a foto no armazenamento. Tente de novo.');
        }
        const quandoMs = agora();
        const quando = new Date(quandoMs).toISOString();
        let r;
        try {
            r = await db.runTransaction(async (tx) => {
                const atual = await carregar(tx, ref);
                const f = await tx.get(fRef);
                if (f.exists) return { repetido: true, dados: f.data(), os: atual, conflito: f.data()?.corpo_hash !== corpoHash };
                conferirParaFoto(atual, ator, podeQualquer, itemId, checklists);
                const dados = {
                    item_id: itemId, legenda, nome_arquivo: texto(corpo.nome_arquivo, 120) || null,
                    formato: ext, mime: arq.formato.mime, tamanho_bytes: arq.buffer.length, sha256: sha,
                    caminho, nome_download: nomeDownload, corpo_hash: corpoHash,
                    os_id: ref.id, criado_em: quando, por: quem(ator), ativo: true, removida: null,
                };
                const porItem = { ...(atual.fotos_por_item && typeof atual.fotos_por_item === 'object' ? atual.fotos_por_item : {}) };
                if (itemId) porItem[itemId] = Number(porItem[itemId] ?? 0) + 1;
                const mudar = {
                    fotos_total: Number(atual.fotos_total ?? 0) + 1, fotos_por_item: porItem,
                    fotos_enviadas: Number(atual.fotos_enviadas ?? atual.fotos_total ?? 0) + 1,
                };
                tx.set(fRef, dados);
                tx.update(ref, mudar);
                tx.set(ref.collection(SUB_EVENTOS).doc(idEvento(quandoMs, Number(atual.versao ?? 0), `foto-${fid}`)), {
                    tipo: 'foto', foto_id: fid, item_id: itemId, texto: legenda, por: quem(ator), em: quando,
                });
                return { repetido: false, dados, os: { ...atual, ...mudar } };
            });
        } catch (e) {
            // Recusado depois de subir (OS mudou no meio): o objeto sai, nada fica —
            // a menos que outro envio com a MESMA chave e o mesmo arquivo ja tenha
            // gravado o metadado apontando para este objeto.
            let emUso = false;
            try { const f = await fRef.get(); emUso = f.exists && f.data()?.caminho === caminho; } catch (_) { emUso = true; }
            if (!emUso) {
                try { await a.apagar(caminho); } catch (e2) { console.error('⚠️ foto da OS (apagar upload recusado):', e2?.message); }
            }
            throw e;
        }
        if (r.repetido && r.dados?.caminho !== caminho) {
            try { await a.apagar(caminho); } catch (e2) { console.error('⚠️ foto da OS (apagar upload repetido):', e2?.message); }
        }
        if (r.conflito) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outra foto: gere uma chave nova.');
        if (!r.repetido) avisar('os');
        return { ok: true, repetido: r.repetido, foto: visaoFoto(fid, r.dados), os: publico(ref.id, r.os, agora()) };
    }

    /**
     * Fotos da OS, cada uma com URL assinada curta (5 min; o objeto nunca e
     * publico). `exigirMembro`: quem so executa ve so as OS em que esta.
     */
    async function fotos(id, { ator = null, exigirMembro = false } = {}) {
        const ref = col().doc(idValido(id));
        const d = await ref.get();
        if (!d.exists) throw naoEncontrada();
        if (exigirMembro && !ehMembro(d.data(), ator)) throw naoEncontrada();
        const snap = await ref.collection(SUB_ANEXOS).orderBy('criado_em', 'asc').limit(MAX_FOTOS_ENVIADAS).get();
        const a = arm();
        const ativas = snap.docs.filter((f) => f.data()?.ativo !== false);
        // Assinaturas em paralelo (revisao do PR da E3, item 9).
        const itens = await Promise.all(ativas.map(async (f) => {
            const dados = f.data() || {};
            let url = null;
            if (a.disponivel && dados.caminho) {
                try { url = await a.urlAssinada(dados.caminho, { segundos: FOTO_URL_SEGUNDOS, contentType: dados.mime, nomeDownload: dados.nome_download }); }
                catch (e) { console.error('⚠️ foto da OS (url assinada):', e?.message); }
            }
            return { ...visaoFoto(f.id, dados), url };
        }));
        return {
            ok: true, fotos: itens, limite: MAX_FOTOS, armazenamento_disponivel: Boolean(a.disponivel),
            expira_em: new Date(agora() + FOTO_URL_SEGUNDOS * 1000).toISOString(),
        };
    }

    /**
     * Despacho: remove uma foto (foto errada, de outra casa). Soft delete do
     * metadado (`ativo:false`, `removida`), contadores da OS descontados, evento
     * `foto_removida`, e o objeto sai do armazenamento (falhou = fica pendente,
     * como na A5). Repetir = mesma resposta (`repetido`).
     */
    async function removerFoto(id, fotoId, corpo = {}, ator = null) {
        const motivo = texto(corpo.motivo, 200);
        if (motivo.length < 3) throw erro(400, 'motivo_obrigatorio', 'motivo (3 a 200) obrigatorio');
        const ref = col().doc(idValido(id));
        if (!/^f[0-9a-f]{24}$/.test(String(fotoId ?? ''))) throw erro(404, 'nao_encontrado', 'Foto nao encontrada');
        const fRef = ref.collection(SUB_ANEXOS).doc(String(fotoId));
        const quandoMs = agora();
        const quando = new Date(quandoMs).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref);
            const f = await tx.get(fRef);
            if (!f.exists) throw erro(404, 'nao_encontrado', 'Foto nao encontrada');
            const foto = f.data() || {};
            if (foto.ativo === false) return { repetido: true, foto, os: atual };
            const removida = { em: quando, por: quem(ator), motivo };
            const porItem = { ...(atual.fotos_por_item && typeof atual.fotos_por_item === 'object' ? atual.fotos_por_item : {}) };
            if (foto.item_id && porItem[foto.item_id] !== undefined) {
                porItem[foto.item_id] = Math.max(0, Number(porItem[foto.item_id]) - 1);
                if (!porItem[foto.item_id]) delete porItem[foto.item_id];
            }
            const mudar = { fotos_total: Math.max(0, Number(atual.fotos_total ?? 0) - 1), fotos_por_item: porItem };
            tx.update(fRef, { ativo: false, removida, arquivo_apagar_pendente: true });
            tx.update(ref, mudar);
            tx.set(ref.collection(SUB_EVENTOS).doc(idEvento(quandoMs, Number(atual.versao ?? 0), `foto-removida-${fotoId}`)), {
                tipo: 'foto_removida', foto_id: String(fotoId), item_id: foto.item_id ?? null, texto: motivo, por: quem(ator), em: quando,
            });
            return { repetido: false, foto: { ...foto, ativo: false, removida, arquivo_apagar_pendente: true }, os: { ...atual, ...mudar } };
        });
        let arquivo = 'ja_removido';
        if (r.foto.arquivo_apagar_pendente) {
            try {
                const a = arm();
                if (!a.disponivel) throw new Error('indisponivel');
                await a.apagar(r.foto.caminho);
                await fRef.update({ arquivo_apagar_pendente: false, arquivo_apagado_em: new Date(agora()).toISOString() });
                r.foto.arquivo_apagar_pendente = false;
                arquivo = 'apagado';
            } catch (e) {
                console.error('⚠️ foto da OS (apagar do storage):', e?.message);
                arquivo = 'apagar_pendente';
            }
        }
        if (!r.repetido) avisar('os');
        return { ok: true, repetido: r.repetido, foto: visaoFoto(String(fotoId), r.foto), os: publico(ref.id, r.os, agora()), arquivo };
    }

    /** Despacho: cancelar (com motivo). Nao mexe em rede nem em nada fora do atendimento. */
    async function cancelar(id, corpo = {}, ator = null) {
        const motivo = texto(corpo.motivo, 500);
        if (motivo.length < 3) throw erro(400, 'motivo_obrigatorio', 'Para cancelar, escreva o motivo');
        return alterar(id, corpo, ator, {
            montar: async (atual, { quando }) => {
                exigirTransicao(atual.status, 'cancelada');
                return {
                    mudar: { status: 'cancelada', motivo_cancelamento: motivo, concluida_em: quando },
                    evento: { tipo: 'cancelada', de: atual.status, para: 'cancelada', texto: motivo },
                    ocEvento: { tipo: 'cancelada', texto: `${atual.numero ?? 'OS'} cancelada: ${motivo.slice(0, 200)}` },
                };
            },
        });
    }

    /**
     * Comentario: so acrescenta. `chave` = id do evento. Em OS concluida/cancelada
     * vira `nota_interna` (nao reabre). Executor so comenta OS em que esta.
     */
    async function comentar(id, corpo = {}, ator = null, { podeQualquer = false } = {}) {
        exigirChave(corpo);
        const t = texto(corpo.texto, 2000);
        if (!t) throw erro(400, 'texto_obrigatorio', 'texto do comentario e obrigatorio');
        const ref = col().doc(idValido(id));
        const evRef = ref.collection(SUB_EVENTOS).doc(idDaChave('c', ator, corpo.chave));
        const quando = new Date(agora()).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref);
            if (!podeQualquer && !ehMembro(atual, ator)) throw naoEncontrada();
            const ja = await tx.get(evRef);
            if (ja.exists) {
                if (ja.data()?.texto !== t) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outro texto: gere uma chave nova.');
                return { repetido: true, evento: ja.data(), os: atual };
            }
            const evento = { tipo: atual.em_aberto ? 'comentario' : 'nota_interna', texto: t, por: quem(ator), em: quando };
            tx.set(evRef, evento);
            return { repetido: false, evento, os: atual };
        });
        if (!r.repetido) avisar('os');
        return { ok: true, repetido: r.repetido, evento: { id: evRef.id, ...r.evento }, os: publico(ref.id, r.os, agora()) };
    }

    /**
     * Telefone do aviso: o do contato da ocorrencia (copiado na OS) ou o primeiro
     * celular do cadastro do cliente. NUNCA do corpo da requisicao.
     */
    async function telefoneDoAviso(os) {
        const doContato = digitos(os?.contato?.telefone);
        if (doContato.length >= 10) return doContato.slice(0, 13);
        if (!os?.cliente_id || !ID_SEGURO.test(String(os.cliente_id))) return null;
        const c = await db.collection('cad_clientes').doc(String(os.cliente_id)).get();
        const ct = c.exists ? c.data()?.contatos || {} : {};
        for (const v of [...(Array.isArray(ct.celulares) ? ct.celulares : []), ...(Array.isArray(ct.telefones) ? ct.telefones : [])]) {
            const d = digitos(v);
            if (d.length >= 10) return d.slice(0, 13);
        }
        return null;
    }

    function exigirModelo(modelo) {
        if (!Object.prototype.hasOwnProperty.call(MODELOS_AVISO, String(modelo ?? ''))) {
            throw erro(400, 'modelo_invalido', `modelo: ${Object.keys(MODELOS_AVISO).join(' | ')}`);
        }
        return String(modelo);
    }

    /** Modelos que valem para esta OS agora: o do status dela e, para quem despacha, o 'livre'. */
    const modelosPermitidos = (os, podeLivre) => [MODELO_DO_STATUS[os?.status], podeLivre ? 'livre' : null].filter(Boolean);
    function exigirModeloDaOs(modelo, os, podeLivre) {
        const permitidos = modelosPermitidos(os, podeLivre);
        if (!permitidos.includes(modelo)) {
            throw erro(409, 'modelo_fora_do_status', `Modelo "${modelo}" nao vale para OS "${os?.status}"`, { status: os?.status ?? null, permitidos });
        }
    }

    /**
     * Previa do aviso: o texto pronto (a pessoa edita) e o telefone que vai receber.
     * `exigirMembro` (quem so executa): so OS em que esta, e sem o modelo 'livre'.
     */
    async function previaAviso(id, modelo, { ator = null, exigirMembro = false } = {}) {
        const m = exigirModelo(modelo);
        const d = await col().doc(idValido(id)).get();
        if (!d.exists) throw naoEncontrada();
        const os = d.data() || {};
        if (exigirMembro && !ehMembro(os, ator)) throw naoEncontrada();
        exigirModeloDaOs(m, os, !exigirMembro);
        return { ok: true, modelo: m, texto: textoDoModelo(m, os), telefone: await telefoneDoAviso(os), modelos: modelosPermitidos(os, !exigirMembro) };
    }

    /**
     * Aviso manual ao cliente (secao 6). Quem chama e uma PESSOA logada, com o
     * texto final que ela conferiu. `entregar(telefone, texto)` vem da rota e
     * devolve { sucesso, erro? }. Ordem: reserva o evento (chave) numa transacao
     * -> entrega -> marca enviado/falhou. Clique duplo com a mesma chave nao manda
     * duas vezes; falhou (ou ficou preso em 'enviando' por mais de 2 min), a mesma
     * chave tenta de novo. Modelo tem que casar com o status da OS (OS cancelada:
     * so 'livre', de quem despacha). Teto de 5 avisos por hora por OS (429).
     */
    async function registrarAviso(id, corpo = {}, ator = null, { exigirMembro = false, entregar } = {}) {
        exigirChave(corpo);
        const modelo = exigirModelo(corpo.modelo);
        const t = texto(corpo.texto, MAX_TEXTO_AVISO + 1);
        if (!t) throw erro(400, 'texto_obrigatorio', 'texto do aviso e obrigatorio');
        if (t.length > MAX_TEXTO_AVISO) throw erro(400, 'texto_longo', `texto: ate ${MAX_TEXTO_AVISO} caracteres`);
        if (typeof entregar !== 'function') throw new Error('registrarAviso sem entregar');
        const ref = col().doc(idValido(id));
        const evRef = ref.collection(SUB_EVENTOS).doc(idDaChave('a', ator, corpo.chave));

        // Telefone lido fora da transacao (cadastro do cliente); a OS e conferida dentro.
        const pre = await ref.get();
        if (!pre.exists) throw naoEncontrada();
        if (exigirMembro && !ehMembro(pre.data(), ator)) throw naoEncontrada();
        exigirModeloDaOs(modelo, pre.data(), !exigirMembro);
        const telefone = await telefoneDoAviso(pre.data());
        if (!telefone) throw erro(409, 'sem_telefone', 'Esta OS nao tem telefone do cliente (contato ou cadastro)');

        const agoraMs = agora();
        const quando = new Date(agoraMs).toISOString();
        const reserva = await db.runTransaction(async (tx) => {
            const atual = await carregar(tx, ref);
            if (exigirMembro && !ehMembro(atual, ator)) throw naoEncontrada();
            exigirModeloDaOs(modelo, atual, !exigirMembro);
            const ja = await tx.get(evRef);
            if (ja.exists) {
                const e = ja.data() || {};
                if (e.texto !== t || e.modelo !== modelo) throw erro(409, 'chave_reusada', 'Esta chave ja foi usada com outro texto: gere uma chave nova.');
                if (e.estado === 'enviado') return { repetido: true, evento: e, os: atual };
                const desde = Date.parse(e.enviando_desde ?? e.em ?? '');
                const preso = !Number.isFinite(desde) || agoraMs - desde > ENVIANDO_MAX_MS;
                if (e.estado === 'enviando' && !preso) throw erro(409, 'aviso_em_andamento', 'Este aviso ja esta sendo enviado');
            }
            // Teto por OS: conta as tentativas da ultima hora (lista curta no proprio doc da OS).
            const umaHora = agoraMs - 60 * 60 * 1000;
            const recentes = (Array.isArray(atual.avisos_em) ? atual.avisos_em : []).filter((x) => Date.parse(x) > umaHora);
            if (recentes.length >= AVISOS_POR_HORA) {
                throw erro(429, 'avisos_demais', `Ja foram ${AVISOS_POR_HORA} avisos nesta OS na ultima hora. Espere um pouco.`);
            }
            const evento = { tipo: 'aviso', modelo, texto: t, telefone, estado: 'enviando', enviando_desde: quando, erro: null, por: quem(ator), em: quando };
            tx.set(evRef, evento);
            // Sem mudar a `versao`: aviso nao e mudanca da OS (como o comentario).
            tx.update(ref, { avisos_em: [...recentes, quando] });
            return { repetido: false, evento, os: atual };
        });
        if (reserva.repetido) {
            return { ok: true, repetido: true, evento: { id: evRef.id, ...reserva.evento }, os: publico(ref.id, reserva.os, agora()) };
        }

        let envio;
        try { envio = await entregar(telefone, t); } catch (e) { envio = { sucesso: false, erro: e?.message || 'falha ao enviar' }; }
        const ok = Boolean(envio?.sucesso);
        const fim = { estado: ok ? 'enviado' : 'falhou', erro: ok ? null : String(envio?.erro || 'falha ao enviar').slice(0, 200), enviado_em: ok ? new Date(agora()).toISOString() : null };
        await evRef.set(fim, { merge: true });
        avisar('os');
        if (!ok) throw erro(envio?.indisponivel ? 503 : 502, 'aviso_nao_enviado', 'O aviso nao saiu. Confira o WhatsApp e tente de novo (mesma chave).', { detalhe: fim.erro });
        return { ok: true, repetido: false, evento: { id: evRef.id, ...reserva.evento, ...fim }, os: publico(ref.id, reserva.os, agora()) };
    }

    /** OS + linha do tempo. `exigirMembro`: quem so executa (sem os.ver) ve so as dele. */
    async function ver(id, { ator = null, exigirMembro = false } = {}) {
        const ref = col().doc(idValido(id));
        const d = await ref.get();
        if (!d.exists) throw naoEncontrada();
        if (exigirMembro && !ehMembro(d.data(), ator)) throw naoEncontrada();
        const snap = await ref.collection(SUB_EVENTOS).orderBy('em', 'asc').limit(MAX_EVENTOS + 1).get();
        const eventos = snap.docs.slice(0, MAX_EVENTOS).map((e) => ({ id: e.id, ...e.data() }));
        // Fatia E3: o checklist do motivo (itens ativos) e o que falta para concluir.
        const os = d.data() || {};
        const itens = itensDoMotivo(await lerChecklists(), os.motivo);
        const checklist = { itens, faltando: faltandoNoChecklist(itens, os.checklist, os.fotos_por_item), limite_fotos: MAX_FOTOS };
        return { ok: true, os: publico(d.id, os, agora()), eventos, eventos_cortados: snap.size > MAX_EVENTOS, checklist };
    }

    /**
     * "Minhas OS do dia": as OS do usuario logado (tecnico OU auxiliar) que estao
     * no campo — agendadas para hoje ou atrasadas, a caminho e em execucao —, na
     * ordem do dia/janela. Uma consulta: equipe array-contains + em_aberto.
     * `podePop(pop)`: escopo de POP (POP tirado do usuario depois = some da lista).
     */
    async function minhas(ator, { podePop = () => true } = {}) {
        const hoje = hojeBrt(agora());
        if (!ator?.id || !ID_SEGURO.test(String(ator.id))) return { ok: true, hoje, itens: [], cortado: false };
        const snap = await col().where('equipe', 'array-contains', String(ator.id)).where('em_aberto', '==', true).limit(MAX_MINHAS).get();
        const itens = [];
        for (const d of snap.docs) {
            const os = d.data() || {};
            if (!NO_CAMPO.includes(os.status)) continue;
            if (os.status === 'agendada' && !(os.agenda_data && os.agenda_data <= hoje)) continue;
            if (!podePop(popGravado(os))) continue;
            itens.push(publico(d.id, os, agora()));
        }
        const pesoStatus = { em_execucao: 0, a_caminho: 1, agendada: 2 };
        itens.sort((a, b) => pesoStatus[a.status] - pesoStatus[b.status] || ordemNoDia(a.agenda).localeCompare(ordemNoDia(b.agenda)) || a.id.localeCompare(b.id));
        return { ok: true, hoje, itens, cortado: snap.size >= MAX_MINHAS };
    }

    /**
     * Lista (despacho, quadro, agenda). Formato FECHADO de consulta, cada um com
     * indice declarado (teste em test/atendimentoOs.test.js):
     *   lista:  [UM filtro da ordem FILTRO_DE_CONSULTA] + [pop_id == | in] + criada_em desc
     *   agenda: agenda_data >= de, <= ate + [pop_id == | in], agenda_data asc (outros filtros em memoria)
     * Filtros: status (ou em_aberto), motivo, tecnico_id, ocorrencia_id,
     * contrato_id, data, de+ate (ate 31 dias), pop_id. `popIds`: null = todos.
     */
    async function listar(filtros = {}, { popIds = null } = {}) {
        const lim = filtros.limite === undefined ? LIMITE_PADRAO : Number(filtros.limite);
        if (!(Number.isInteger(lim) && lim >= 1 && lim <= LIMITE_MAX)) throw erro(400, 'limite_invalido', `limite: 1 a ${LIMITE_MAX}`);
        const agoraMs = agora();
        const pedidos = [];
        if (filtros.status !== undefined && filtros.status !== '') {
            if (filtros.status === 'em_aberto') pedidos.push(['em_aberto', true]);
            else if (STATUS.includes(filtros.status)) pedidos.push(['status', filtros.status]);
            else throw erro(400, 'status_invalido', `status: ${STATUS.join(' | ')} | em_aberto`);
        }
        if (filtros.motivo !== undefined && filtros.motivo !== '') {
            if (!MOTIVOS.includes(filtros.motivo)) throw erro(400, 'motivo_invalido', `motivo: ${MOTIVOS.join(' | ')}`);
            pedidos.push(['motivo', filtros.motivo]);
        }
        if (filtros.data !== undefined && filtros.data !== '') {
            if (!dataValida(String(filtros.data))) throw erro(400, 'data_invalida', 'data: AAAA-MM-DD');
            pedidos.push(['agenda_data', String(filtros.data)]);
        }
        for (const campo of ['tecnico_id', 'ocorrencia_id', 'contrato_id']) {
            const v = filtros[campo];
            if (v === undefined || v === '') continue;
            if (!ID_SEGURO.test(String(v))) throw erro(400, 'filtro_invalido', `${campo} invalido`);
            pedidos.push([campo, String(v)]);
        }
        pedidos.sort((a, b) => FILTRO_DE_CONSULTA.indexOf(a[0]) - FILTRO_DE_CONSULTA.indexOf(b[0]));
        const temDe = filtros.de !== undefined && filtros.de !== '';
        const temAte = filtros.ate !== undefined && filtros.ate !== '';
        const faixa = temDe || temAte;
        if (faixa) {
            if (!temDe || !temAte || !dataValida(String(filtros.de)) || !dataValida(String(filtros.ate))) throw erro(400, 'faixa_invalida', 'de e ate: AAAA-MM-DD, os dois');
            const dias = diasEntre(String(filtros.de), String(filtros.ate));
            if (dias < 0 || dias > DIAS_FAIXA_MAX) throw erro(400, 'faixa_invalida', `de..ate: ate ${DIAS_FAIXA_MAX} dias, de antes de ate`);
        }

        let q = col();
        let naMemoria;
        if (faixa) {
            naMemoria = pedidos;
        } else {
            if (pedidos.length) q = q.where(pedidos[0][0], '==', pedidos[0][1]);
            naMemoria = pedidos.slice(1);
        }
        if (filtros.pop_id !== undefined && filtros.pop_id !== null) q = q.where('pop_id', '==', String(filtros.pop_id));
        else if (popIds !== null) {
            if (!popIds.length) return { ok: true, itens: [], proximo: null };
            // O `in` do Firestore aceita ate 30: cortar calado esconderia OS. Pede o ?pop=.
            if (popIds.length > 30) throw erro(400, 'pops_demais', 'Acesso com mais de 30 POPs: escolha um POP (?pop=)');
            q = q.where('pop_id', 'in', popIds.map(String));
        }
        if (faixa) q = q.where('agenda_data', '>=', String(filtros.de)).where('agenda_data', '<=', String(filtros.ate)).orderBy('agenda_data', 'asc');
        else q = q.orderBy('criada_em', 'desc');

        let depois = null;
        if (filtros.cursor !== undefined && filtros.cursor !== '') {
            const c = String(filtros.cursor);
            if (!ID_SEGURO.test(c)) throw erro(400, 'cursor_invalido', 'cursor invalido');
            depois = await col().doc(c).get();
            if (!depois.exists) throw erro(400, 'cursor_invalido', 'cursor invalido');
        }

        const itens = [];
        let proximo = null;
        const lote = naMemoria.length ? Math.min(LIMITE_MAX, lim * 3) : lim + 1;
        // Com filtro em memoria varre no maximo 5 lotes; o cursor volta do ponto lido.
        for (let rodada = 0; rodada < (naMemoria.length ? 5 : 1); rodada++) {
            const snap = await (depois ? q.startAfter(depois) : q).limit(lote).get();
            let ultimo = null;
            for (const d of snap.docs) {
                const dados = d.data() || {};
                if (naMemoria.length && !naMemoria.every(([c, v]) => String(dados[c] ?? '') === String(v))) { ultimo = d; continue; }
                if (itens.length === lim) { proximo = itens[itens.length - 1].id; break; }
                itens.push(publico(d.id, dados, agoraMs));
                ultimo = d;
            }
            if (proximo) break;
            if (snap.size < lote) break;
            depois = ultimo;
            if (rodada === 4 && naMemoria.length) proximo = ultimo?.id ?? null;
        }
        return { ok: true, itens, proximo };
    }

    /**
     * Quem pode ser escalado (issue #17): usuarios ativos que EXECUTAM OS, na mesma
     * regra do conferirEquipe (os.executar ou acesso total + ve o POP). So id, nome
     * e papel saem: nunca telefone, e-mail, hash nem permissoes. `popAlvo` = POP ja
     * resolvido (objeto) ou null; sem ele, vale quem ve ALGUM dos `popsDoPedido`
     * (os POPs do acesso de quem pede; null = todos os conhecidos).
     */
    async function tecnicos({ popAlvo = null, popsDoPedido = [], acessoDe = null, popPermitidoPara = null } = {}) {
        if (!acessoDe) return { ok: true, tecnicos: [] };
        const lista = await usuariosDespacho(db);
        const saida = [];
        for (const u of lista) {
            if (u.ativo === false) continue;
            const acesso = acessoDe(u);
            if (!acesso || !(acesso.acessoTotal || acesso.permissoes.has('os.executar'))) continue;
            const ve = (pop) => acesso.pops === null || Boolean(popPermitidoPara && popPermitidoPara(acesso, pop));
            const passa = popAlvo ? ve(popAlvo) : (acesso.pops === null || popsDoPedido.some(ve));
            if (!passa) continue;
            const papel = (acesso.papeis || [])[0] ?? null;
            saida.push({ id: u.id, nome: u.nome || u.login || u.id, papel });
        }
        saida.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
        return { ok: true, tecnicos: saida };
    }

    return {
        gerar, atribuir, agendar, aCaminho, checkin, concluir, pendente, cancelar, comentar, previaAviso, registrarAviso, ver, minhas, listar, sobreposicao, tecnicos,
        marcarChecklist, enviarFoto, fotos, removerFoto,
    };
}

// Leitura limitada (200, ordem por login) com cache de 60s por banco: o despacho
// abre a lista a cada OS e a equipe muda pouco. Tem que cair junto com o cadastro.
const USUARIOS_MAX = 200;
const USUARIOS_CACHE_MS = 60 * 1000;
const cacheUsuarios = new WeakMap();
async function usuariosDespacho(db) {
    const guardado = cacheUsuarios.get(db);
    if (guardado && guardado.ate > Date.now()) return guardado.lista;
    const snap = await db.collection('usuarios').orderBy('login').limit(USUARIOS_MAX).get();
    const lista = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    cacheUsuarios.set(db, { lista, ate: Date.now() + USUARIOS_CACHE_MS });
    return lista;
}
const limparCacheTecnicos = (db) => { if (db) cacheUsuarios.delete(db); };

module.exports = {
    criarOs, limparCacheTecnicos, _limparFalhaArmazenamento: () => { ultimaFalhaArmazenamento = 0; }, corpoParaAuditoria, ErroOs, ligado, ehRotaDeOs, textoDoModelo,
    COLECAO, SUB_EVENTOS, SUB_ANEXOS, MAX_FOTOS, MOTIVOS, STATUS, FINAIS, TRANSICOES, JANELAS, MOTIVOS_PENDENCIA, FILTRO_DE_CONSULTA, MODELOS_AVISO,
    CONTADOR_PREFIXO, AVISOS_POR_HORA, ENVIANDO_MAX_MS, MODELO_DO_STATUS, hojeBrt, faixaDe, numeroDe, faltandoNoChecklist,
};
