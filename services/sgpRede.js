// services/sgpRede.js
// =====================================================
// Rede do cliente pelo SGP: sessao PPPoE (ler e derrubar) e MAC amarrado ao
// servico (ler, trocar, limpar). Fase D do plano `.specs/planos/acoes-do-tecnico.md`.
//
// Tudo passa por `sgpService.chamar` (portao `sgpGate`, URL validada, nenhum
// corpo em log). Nada aqui escreve na OLT nem no concentrador: quem escreve e o
// SGP, pela API dele.
//
// Rotas (D0, medido em 06/12/2026 com identificadores inexistentes):
//   POST /ws/radius/radacct/list            { username }  sessoes do login
//   POST /ws/radius/disconnect/             { login }     200 {"result":"Servico Desconectado"}
//                                                         404 {"result":"Servico nao localizado"}
//   POST /api/ura/clientes/                 { contrato }  contratos[].servicos[] com id/login/mac/senha
//   POST /api/suporte/service/update/{id}/  { servico_tipo:1, action:'change_mac', mac } | { action:'mac_delete' }
//                                                         404 {"detail":"Nao encontrado."} p/ id inexistente
//   POST /api/ura/cliente/servico/senha/edit/ { servico, tipo:1, senha }  (Postman oficial; NAO medido ao vivo)
//   POST /api/ura/titulos/                  { cpfcnpj }  titulos do cliente; o contrato e filtrado aqui (so leitura)
//
// SENHA PPPoE: so sai de `servicoAoVivo(..., { comSenha: true })`, nunca e
// gravada, nunca entra em log, job ou auditoria.
// =====================================================
'use strict';

const sgp = require('./sgpService');
const { statusDoSgp } = require('./cadastro/modelo');

const ID_SEGURO = /^[A-Za-z0-9_.-]{1,64}$/;
const SERVICO_ID = /^\d{1,12}$/;
const MAX_LOGINS = 5;

const minusculo = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

function escolher(obj, chaves) {
    for (const k of chaves) {
        const v = obj?.[k];
        if (v !== undefined && v !== null && v !== '') return v;
    }
    return null;
}

function idDe(obj, chaves = ['id']) {
    const v = escolher(obj, chaves);
    return v === null || (typeof v !== 'string' && typeof v !== 'number') ? null : String(v).trim() || null;
}

/** 'aa-bb-cc-dd-ee-ff', 'AABB.CCDD.EEFF', 'aabbccddeeff' -> 'AA:BB:CC:DD:EE:FF'. Invalido = null. */
function normalizarMac(valor) {
    if (typeof valor !== 'string') return null;
    const hex = valor.replace(/[\s:.-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{12}$/.test(hex)) return null;
    if (/^0{12}$/.test(hex) || /^F{12}$/.test(hex)) return null;
    // Bit de multicast no primeiro octeto: nao e endereco de roteador.
    if (parseInt(hex.slice(0, 2), 16) & 1) return null;
    return hex.match(/../g).join(':');
}

const macOuVazio = (v) => (typeof v === 'string' && v.trim() ? (normalizarMac(v) || v.trim().toUpperCase()) : '');

// ─────────────────────────────────────────────────────
// Copia do SGP no Firestore: o contrato, os logins dele e as ONUs
// ─────────────────────────────────────────────────────

/**
 * O contrato como a copia diaria o conhece: POP, logins PPPoE (do contrato e dos
 * servicos do cliente) e as ONUs desses logins. null = contrato que nao esta na
 * copia (a acao responde 404).
 */
async function contratoDaCopia(db, contratoId) {
    const chave = String(contratoId ?? '').trim();
    if (!db || !ID_SEGURO.test(chave)) return null;
    const doc = await db.collection('sgp_contratos').doc(chave).get();
    if (!doc.exists) return null;
    const contrato = doc.data() || {};

    let cliente = null;
    const idCliente = idDe(contrato, ['id_cliente']);
    if (idCliente && ID_SEGURO.test(idCliente)) {
        const c = await db.collection('sgp_clientes').doc(idCliente).get();
        cliente = c.exists ? c.data() || {} : null;
    }
    const entrada = (cliente?.contratos || []).find((k) => idDe(k, ['id_contrato', 'id']) === chave) || null;
    // So o login PPPoE dos SERVICOS (revisao do PR #69, item 3). O
    // `contratoCentralLogin` e o acesso da Central do Assinante, nao a conexao:
    // usa-lo como login de rede derrubaria/trocaria o MAC de outra coisa.
    const vistos = new Set();
    const logins = [];
    for (const sv of [...(entrada?.servicos || []), ...(Array.isArray(contrato.servicos) ? contrato.servicos : [])]) {
        const l = typeof sv?.login === 'string' ? sv.login.trim() : '';
        if (!l || vistos.has(l.toLowerCase())) continue;
        vistos.add(l.toLowerCase());
        logins.push(l);
    }
    logins.splice(MAX_LOGINS);

    const onus = new Map();
    for (const login of logins) {
        const snap = await db.collection('sgp_onus').where('login', '==', login).limit(3).get();
        for (const d of snap.docs) onus.set(d.id, { id: d.id, ...d.data() });
    }
    const popId = contrato.pop_id ?? entrada?.pop_id ?? null;
    return {
        contratoId: chave,
        popId: popId === null || popId === undefined ? null : String(popId),
        clienteId: idCliente,
        nome: cliente?.nome ?? contrato?.nome ?? null,
        logins,
        onus: [...onus.values()],
    };
}

/** O login como o contrato o tem (caixa original), ou null se nao for dele. */
function loginDoContrato(copia, login) {
    const alvo = minusculo(login);
    if (!copia || !alvo) return null;
    return copia.logins.find((l) => minusculo(l) === alvo) || null;
}

// ─────────────────────────────────────────────────────
// Sessao PPPoE (RADIUS do SGP)
// ─────────────────────────────────────────────────────

/** Campos escolhidos a dedo: o registro cru do RADIUS pode trazer senha. */
function resumirSessao(s) {
    return {
        id: escolher(s, ['acctsessionid', 'acct_session_id', 'acctuniqueid', 'radacctid', 'id']),
        desde: escolher(s, ['acctstarttime', 'acct_start_time', 'dataconexao', 'data_conexao', 'start', 'data_inicio']),
        fim: escolher(s, ['acctstoptime', 'acct_stop_time', 'stop', 'data_fim']),
        ip: escolher(s, ['framedipaddress', 'framed_ip_address', 'ip']),
        mac: escolher(s, ['callingstationid', 'calling_station_id', 'mac']),
        nas: escolher(s, ['nasipaddress', 'nas_ip_address', 'nas', 'nas_nome', 'nas_ip']),
    };
}

/** Mesma sessao? Pelo id de accounting quando houver; senao inicio + NAS. */
function mesmaSessao(a, b) {
    if (!a || !b) return false;
    if (a.id && b.id) return String(a.id) === String(b.id);
    return String(a.desde || '') === String(b.desde || '') && String(a.nas || '') === String(b.nas || '');
}

/**
 * Sessoes ATIVAS do login agora (leitura ao vivo, sem cache).
 * { online, sessao, sessoes } | { erro: 'sgp_indisponivel' | 'sgp_desligado' }
 */
async function sessaoDoLogin(login) {
    if (!sgp.sgpAtivo()) return { erro: 'sgp_desligado' };
    const alvo = minusculo(login);
    if (!alvo) return { erro: 'login_invalido' };
    const dados = await sgp.chamar('/ws/radius/radacct/list', { username: login });
    // 2xx com corpo vazio NAO e "nenhuma sessao" (item 5 da revisao): seria
    // "offline" falso, e a confirmacao de queda viraria sucesso falso.
    if (!dados || dados._httpErro || dados._naoJson || dados._vazio) return { erro: 'sgp_indisponivel' };
    const lista = Array.isArray(dados) ? dados : (dados.sessoes || dados.radacct || dados.results || null);
    if (!Array.isArray(lista)) return { erro: 'sgp_indisponivel' };
    const sessoes = lista
        .filter((s) => minusculo(s?.username) === alvo)
        .map(resumirSessao)
        .filter((s) => !s.fim)
        .sort((a, b) => String(b.desde || '').localeCompare(String(a.desde || '')));
    return { online: sessoes.length > 0, sessao: sessoes[0] || null, sessoes };
}

/**
 * Derruba a sessao PPPoE do login. O cliente reconecta sozinho em segundos e o
 * SGP manda o plano de novo. Devolve a resposta crua resumida; quem decide se
 * funcionou e a leitura de volta (`redeJobs`), nunca este retorno.
 */
async function derrubarSessao(login) {
    const r = await sgp.chamar('/ws/radius/disconnect/', { login });
    if (!r) return { http: null, texto: null };
    if (r._httpErro) return { http: r._httpErro, texto: null };
    return { http: r._status || 200, texto: typeof r.result === 'string' ? r.result.slice(0, 120) : null };
}

// ─────────────────────────────────────────────────────
// Servico do contrato, ao vivo (MAC, id do servico, senha so quando pedida)
// ─────────────────────────────────────────────────────

/** O que se compara antes/depois de trocar o MAC (sem segredo nenhum). */
function resumirServico(s) {
    return {
        id: idDe(s, ['id', 'servico_id']),
        login: typeof s?.login === 'string' ? s.login : null,
        mac: macOuVazio(s?.mac),
        ip: s?.ip ?? null,
        grupo: s?.grupo ?? null,
        plano: idDe(s?.plano, ['id']) ?? (typeof s?.plano === 'string' ? s.plano : null),
        tipo: s?.tipo ?? null,
    };
}

/** Servico ativo? Sem campo de status = conta como ativo (o SGP nem sempre manda). */
function ativo(s) {
    if (s?.ativo === false || s?.ativo === 0) return false;
    const st = minusculo(String(s?.status ?? s?.situacao ?? ''));
    return !/cancel|inativ|desativ|suspens/.test(st);
}

/**
 * O servico (login PPPoE) do contrato, lido AGORA no SGP.
 * { servico: {id, login, mac, ...}, senha? } | { erro }
 */
async function servicoAoVivo(contratoId, login, { comSenha = false } = {}) {
    if (!sgp.sgpAtivo()) return { erro: 'sgp_desligado' };
    const chave = String(contratoId ?? '').trim();
    if (!ID_SEGURO.test(chave)) return { erro: 'contrato_invalido' };
    const dados = await sgp.chamar('/api/ura/clientes/', { contrato: chave, omitir_titulos: 1, omitir_contatos: 1 });
    if (!dados || dados._httpErro || dados._naoJson || dados._vazio) return { erro: 'sgp_indisponivel' };
    const alvo = minusculo(login);
    let achados = [];
    for (const cliente of Array.isArray(dados.clientes) ? dados.clientes : []) {
        for (const k of cliente?.contratos || []) {
            if (idDe(k, ['id_contrato', 'id']) !== chave) continue;
            achados.push(...(k.servicos || []).filter((x) => minusculo(x?.login) === alvo));
        }
    }
    if (!achados.length) return { erro: 'servico_nao_encontrado' };
    // Mesmo login em mais de um servico do contrato (item 9 da revisao): fica so
    // com os ativos; se ainda sobrar mais de um, recusa — trocar o MAC "do
    // primeiro" poderia acertar o servico errado.
    if (achados.length > 1) achados = achados.filter(ativo);
    if (achados.length !== 1) return { erro: 'servico_ambiguo' };
    const s = achados[0];
    const saida = { servico: resumirServico(s) };
    if (comSenha) saida.senha = typeof s.senha === 'string' ? s.senha : null;
    return saida;
}

/**
 * Troca (mac = 'AA:BB:..') ou limpa (mac = null) o MAC amarrado ao servico.
 * Manda SO a acao: `change_mac`/`mac_delete` nao mexem em outro campo.
 */
async function alterarMac(servicoId, mac) {
    const id = String(servicoId ?? '');
    if (!SERVICO_ID.test(id)) return { http: null, texto: null, erro: 'servico_invalido' };
    const corpo = mac ? { servico_tipo: 1, action: 'change_mac', mac } : { servico_tipo: 1, action: 'mac_delete' };
    const r = await sgp.chamar(`/api/suporte/service/update/${id}/`, corpo);
    if (!r) return { http: null, texto: null };
    if (r._httpErro) return { http: r._httpErro, texto: null };
    const texto = r.msg || r.mensagem || r.detail || null;
    return { http: r._status || 200, texto: typeof texto === 'string' ? texto.slice(0, 120) : null };
}

// ─────────────────────────────────────────────────────
// Status do contrato (ponte minima, plano cliente-e-contrato 2.4)
// D0 de 06/12/2026: status/edit com contrato inexistente = 404
// {"error":"Contrato não encontrado."}; ura/clientes sem o contrato = clientes [].
// ─────────────────────────────────────────────────────

/**
 * Status do contrato lido AGORA no SGP. { status, texto, motivo } | { erro }.
 * `status` ja vem no nosso vocabulario (null = texto que nao reconhecemos).
 */
async function statusContratoAoVivo(contratoId) {
    if (!sgp.sgpAtivo()) return { erro: 'sgp_desligado' };
    const chave = String(contratoId ?? '').trim();
    if (!ID_SEGURO.test(chave)) return { erro: 'contrato_invalido' };
    const dados = await sgp.chamar('/api/ura/clientes/', { contrato: chave, omitir_titulos: 1, omitir_contatos: 1 });
    if (!dados || dados._httpErro || dados._naoJson || dados._vazio || !Array.isArray(dados.clientes)) return { erro: 'sgp_indisponivel' };
    for (const cliente of dados.clientes) {
        for (const k of cliente?.contratos || []) {
            if (idDe(k, ['id_contrato', 'id']) !== chave) continue;
            return { status: statusDoSgp(k.status), texto: typeof k.status === 'string' ? k.status : String(k.status ?? ''), motivo: k.motivo_status ?? null };
        }
    }
    return { erro: 'contrato_nao_encontrado' };
}

/** Muda o status no SGP (codigo 1..7). So a ponte (`redeJobs.statusSgp`) chama. */
async function editarStatusContrato(contratoId, codigo) {
    const chave = String(contratoId ?? '').trim();
    if (!ID_SEGURO.test(chave) || !Number.isInteger(codigo) || codigo < 1 || codigo > 7) return { http: null, texto: null, erro: 'pedido_invalido' };
    const r = await sgp.chamar('/api/ura/contrato/status/edit/', { contrato: /^\d+$/.test(chave) ? Number(chave) : chave, status: codigo });
    if (!r) return { http: null, texto: null };
    if (r._httpErro) return { http: r._httpErro, texto: null };
    const t = r.msg || r.mensagem || r.detail || r.result || r.error || null;
    return { http: r._status || 200, texto: typeof t === 'string' ? t.slice(0, 120) : null };
}

// ─────────────────────────────────────────────────────
// Senha do servico (bloqueio de verdade, plano bloqueio-de-verdade.md, fatia 1)
// ─────────────────────────────────────────────────────

// Corpo tirado da colecao Postman oficial do SGP (documentada nas notas internas da integracao,
// item "Senha do Servico – Atualizar"): { servico: <id do servico>, tipo: 1
// (Internet), senha }. Exemplo de resposta la: {"resposta":"Senha alterada."}.
// NAO MEDIDO AO VIVO: o primeiro passo do teste no PPPoE de teste confirma este
// corpo. Se o SGP pedir outro formato, muda SO aqui.
const CAMINHO_SENHA = '/api/ura/cliente/servico/senha/edit/';
const TIPO_SERVICO_INTERNET = 1;

/**
 * Troca a senha PPPoE do servico no SGP. A senha so vai no corpo (que
 * `sgp.chamar` nunca loga) e NUNCA volta no retorno. Quem decide se pegou e a
 * leitura de volta (`servicoAoVivo(..., { comSenha: true })`), nao este retorno.
 */
async function alterarSenhaServico(servicoId, senha) {
    const id = String(servicoId ?? '');
    if (!SERVICO_ID.test(id) || typeof senha !== 'string' || !senha) return { http: null, texto: null, erro: 'pedido_invalido' };
    const r = await sgp.chamar(CAMINHO_SENHA, { servico: Number(id), tipo: TIPO_SERVICO_INTERNET, senha });
    if (!r) return { http: null, texto: null };
    if (r._httpErro) return { http: r._httpErro, texto: null };
    const t = r.resposta || r.msg || r.mensagem || r.detail || r.result || r.error || null;
    return { http: r._status || 200, texto: typeof t === 'string' ? t.slice(0, 120) : null };
}

/**
 * Titulos do contrato, lidos AGORA no SGP (so leitura). Consulta pelo
 * `cpfcnpj` (filtro documentado da colecao oficial) e filtra o contrato aqui
 * pelo `clienteContrato` de cada titulo (o mesmo campo que o sync de baixas usa).
 * Titulo sem `clienteContrato` = nao da para saber de quem e: erro (quem chama
 * pula o contrato, nunca conclui "pagou").
 * { vencidos: n, pagamentos: ['AAAA-MM-DD', ...] } | { erro }
 */
async function titulosDoContrato(contratoId, cpfcnpj, hojeISO = null) {
    if (!sgp.sgpAtivo()) return { erro: 'sgp_desligado' };
    const chave = String(contratoId ?? '').trim();
    if (!ID_SEGURO.test(chave)) return { erro: 'contrato_invalido' };
    if (!sgp.normalizarCpf(cpfcnpj)) return { erro: 'sem_cpf' };
    const todos = await sgp.listarTitulos(cpfcnpj);
    if (!Array.isArray(todos)) return { erro: 'sgp_indisponivel' };
    if (todos.some((t) => t?.clienteContrato === undefined || t?.clienteContrato === null || t?.clienteContrato === '')) return { erro: 'titulo_sem_contrato' };
    const doContrato = todos.filter((t) => String(t.clienteContrato) === chave);
    const st = (t) => String(t?.status ?? '').toLowerCase();
    const abertos = doContrato.filter((t) => st(t) === sgp.TITULO_ABERTO);
    const pagamentos = doContrato.filter((t) => st(t) === sgp.TITULO_PAGO)
        .map((t) => String(t.dataPagamento || '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    return { vencidos: sgp.abertosVencidos(abertos, hojeISO).length, pagamentos };
}

module.exports = {
    statusContratoAoVivo, editarStatusContrato, alterarSenhaServico, titulosDoContrato,
    contratoDaCopia, loginDoContrato, sessaoDoLogin, derrubarSessao, servicoAoVivo, alterarMac,
    normalizarMac, macOuVazio, mesmaSessao, resumirSessao, resumirServico, ID_SEGURO,
};
