// config/permissoesRotas.js
// Tabela rota -> permissao. FECHADA POR PADRAO: rota que nao esta aqui so passa
// para quem tem acesso total (dono/administrador/emergencia/token legado), e o
// teste test/permissoes.test.js falha se alguma rota registrada ficar de fora.
//
// Campos de cada regra:
//   perm     'publica' | 'autenticado' | '<permissao>' | ['<a>', '<b>'] (qualquer uma) | (req) => '<permissao>'
//   auditar  'dinheiro' | 'rede' — grava INTENCAO antes (sem ela a acao nao roda: 503)
//            e RESULTADO depois, com a mesma `correlacao`. Escrita sem `auditar`
//            entra so no registro generico (auditarEscrita).
//   capturar (params, req) => [[colecao, doc, ...]] — documentos lidos antes e
//            depois da acao, gravados em `antes`/`depois` do resultado.
//   limite   async (req, db) => { chave, valor, parametros } — limite numerico (ex.:
//            dias de baixa retroativa), calculado do MESMO dado que o handler usa
//            (o ciclo :ref, a data da promessa), nunca de campo que o handler
//            ignora. Passou do limite = 403 precisa_permissao.
//   alvo     (params, req) => { cliente_id, onu, ... } — o que a acao atinge.
//   chaveAlvo ['serial', 'contrato'] — campos do alvo que formam a chave do pedido
//            de permissao (padrao: o primeiro campo preenchido).
//   validar  (req) => texto | null — formato do corpo; texto = 400 para TODOS
//            (inclusive acesso total), antes da permissao.
//   popRede  'onu' | 'pon' | 'contrato' — escrita de rede: usuario com POP restrito
//            so age em ONU/PON/contrato de um POP dele, derivado no servidor (404
//            caso contrario). 'contrato': o `login` do corpo TEM que ser do contrato.
'use strict';

const docRef = (ref) => String(ref ?? '').replace(/\//g, '-');
const PUBLICA = 'publica';
const AUTENTICADO = 'autenticado';
const ID_SEGURO = /^[A-Za-z0-9_.-]{1,100}$/;
const DIAS_MAX = 3650;   // teto dos parametros de pedido (services/pedidosPermissao.js)

const hojeBrt = (agora) => new Date(agora - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Dias entre a data informada (AAAA-MM-DD) e hoje (BRT). Sem data = 0.
function diasRetroativos(valor, agora = Date.now()) {
    if (!valor || typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(valor)) return 0;
    const ms = Date.parse(`${hojeBrt(agora)}T00:00:00Z`) - Date.parse(`${valor.slice(0, 10)}T00:00:00Z`);
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 86400000) : 0;
}

/**
 * Dias de atraso de uma baixa no ciclo `ref` (MM/AAAA ou MM-AAAA, o :ref da rota
 * que o handler grava em historico_pagamentos). Ciclo atual (getCicloAtual, o
 * mesmo do handler) ou o seguinte = 0. Ciclo anterior = dias desde o vencimento
 * dele (no minimo 1, para limite 0 = so o ciclo atual). Ciclo depois do seguinte
 * e ref ilegivel = teto (decisao do dono: adiantar mais de um mes pede permissao).
 */
function diasDoCiclo(ref, diaVencimento, agora = Date.now()) {
    const m = String(ref ?? '').trim().match(/^(\d{1,2})[/-](\d{4})$/);
    if (!m || +m[1] < 1 || +m[1] > 12) return DIAS_MAX;
    const mes = +m[1];
    const ano = +m[2];
    const dia = [10, 20, 30].includes(diaVencimento) ? diaVencimento : 10;
    const { getCicloAtual } = require('../services/statusService');
    const atual = getCicloAtual(dia, new Date(agora));
    const distancia = (ano * 12 + mes) - (atual.anoRef * 12 + atual.mesRef);
    if (distancia > 1) return DIAS_MAX;
    if (distancia >= 0) return 0;
    const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const venc = Date.UTC(ano, mes - 1, Math.min(dia, ultimoDia));
    const dias = Math.floor((Date.parse(`${hojeBrt(agora)}T00:00:00Z`) - venc) / 86400000);
    return Math.min(Math.max(dias, 1), DIAS_MAX);
}

async function lerDoc(db, colecao, id) {
    const chave = String(id ?? '');
    if (!db || !ID_SEGURO.test(chave)) return null;
    const d = await db.collection(colecao).doc(chave).get();
    return d.exists ? d.data() || {} : null;
}

const limiteDias = (dias) => ({ chave: 'baixar.retroativo_dias', valor: dias, parametros: { retroativo_dias: dias } });

const limiteBaixa = async (req, db) => {
    const cli = await lerDoc(db, 'clientes', req.rotaParams?.clienteId);
    return limiteDias(diasDoCiclo(req.rotaParams?.ref, parseInt(cli?.dia_vencimento, 10)));
};

/**
 * Data da promessa em AAAA-MM-DD: Timestamp do Firestore, Date, ms, 'AAAA-MM-DD',
 * 'DD/MM/AAAA' ou 'DD-MM-AAAA' (data real conferida). Qualquer outra coisa = null.
 */
function dataDaPromessa(v) {
    if (v === undefined || v === null || v === '') return null;
    let d = null;
    if (typeof v?.toDate === 'function') { try { d = v.toDate(); } catch (_) { d = null; } }
    else if (v instanceof Date) d = v;
    else if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v);
    else if (typeof v === 'object' && Number.isFinite(v._seconds ?? v.seconds)) d = new Date((v._seconds ?? v.seconds) * 1000);
    if (d) return Number.isNaN(d.getTime()) ? null : hojeBrt(d.getTime());   // dia em BRT
    if (typeof v !== 'string') return null;
    const t = v.trim();
    let a; let m; let dia;
    let r = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
    if (r) [, a, m, dia] = r;
    else if ((r = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [, dia, m, a] = r;
    else return null;
    const ms = Date.UTC(+a, +m - 1, +dia);
    const x = new Date(ms);
    if (x.getUTCFullYear() !== +a || x.getUTCMonth() !== +m - 1 || x.getUTCDate() !== +dia) return null;
    return x.toISOString().slice(0, 10);
}

// Promessa: a data prometida contra hoje. Promessa vencida baixada depois =
// retroativa. Promessa que existe com data ilegivel = teto (fechado). Promessa
// que nao existe = 0 (o handler responde 404).
const limitePromessa = async (req, db) => {
    const p = await lerDoc(db, 'promessas', req.rotaParams?.id);
    if (!p) return limiteDias(0);
    const data = dataDaPromessa(p.data_promessa);
    return limiteDias(data ? Math.min(diasRetroativos(data), DIAS_MAX) : DIAS_MAX);
};

const capCliente = (p) => [['clientes', p.clienteId]];
const capHistorico = (p) => [['clientes', p.clienteId], ['clientes', p.clienteId, 'historico_pagamentos', docRef(p.ref)]];
const capPromessa = (p) => [['promessas', p.id]];
const capPlano = (p) => [['planos', p.id]];
const capUsuario = (p) => [['usuarios', p.id]];
const alvoCliente = (p) => ({ cliente_id: p.clienteId || null });

// So 'resetar' (o comando de reset em services/fttxJobs.js) e reset; qualquer
// outra coisa pede a permissao mais forte. Comando que nao e texto ja morreu no
// `validar` (array ['desautorizar'] pulava a confirmacao do serial no handler).
const operacaoFttx = (req) => (req.body?.comando === 'resetar' ? 'rede.reset_onu' : 'rede.desautorizar_onu');
operacaoFttx.possiveis = ['rede.reset_onu', 'rede.desautorizar_onu'];
const comandoTexto = (req) => (typeof req.body?.comando !== 'string' ? 'comando precisa ser texto' : null);
const serialAlvo = (v) => (v === undefined || v === null || v === '' ? null : String(v).trim().toUpperCase());

// Fase D (acoes do tecnico): corpo das acoes por contrato + login PPPoE. Formato
// vale para todo mundo (400 antes da permissao), inclusive acesso total.
const ID_CONTRATO = /^[A-Za-z0-9_.-]{1,64}$/;
const textoAte = (v, max) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
function corpoDeRede(req, { motivoObrigatorio = false } = {}) {
    const b = req.body || {};
    if (typeof b.contratoId !== 'string' && typeof b.contratoId !== 'number') return 'contratoId e obrigatorio';
    if (!ID_CONTRATO.test(String(b.contratoId))) return 'contratoId invalido';
    if (typeof b.login !== 'string' || !b.login.trim() || b.login.length > 64) return 'login (texto ate 64) e obrigatorio';
    if (!textoAte(b.chave, 200)) return 'chave invalida';
    if (motivoObrigatorio) {
        if (typeof b.motivo !== 'string' || b.motivo.trim().length < 3 || b.motivo.length > 200) return 'motivo (3 a 200 caracteres) e obrigatorio';
    } else if (!textoAte(b.motivo, 200)) return 'motivo: texto ate 200 caracteres';
    return null;
}
// Bloqueio: login opcional (contrato de um login so), motivo ate 200. Nada de senha no corpo.
function corpoDeBloqueio(req) {
    const b = req.body || {};
    if (!ID_CONTRATO.test(String(req.rotaParams?.contratoId ?? ''))) return 'contrato invalido';
    if (!(b.login === undefined || b.login === null || (typeof b.login === 'string' && b.login.length <= 64))) return 'login: texto ate 64';
    if (!textoAte(b.motivo, 200)) return 'motivo: texto ate 200 caracteres';
    return null;
}
const alvoContrato = (p, req) => ({ contrato: req.body?.contratoId ?? null, login: typeof req.body?.login === 'string' ? req.body.login.trim() : null });
const REDE_CONTRATO = { auditar: 'rede', popRede: 'contrato', alvo: alvoContrato, chaveAlvo: ['contrato'] };

// Cadastro proprio (plano cliente-e-contrato, fatia A1): o alvo e o contrato
// da URL; POP derivado de `cad_contratos/<id>` no servidor (popRede 'cad_contrato').
const STATUS_CONTRATO = ['novo', 'ativo', 'reduzido', 'suspenso', 'cancelado', 'inativo', 'inviavel'];
const capCadContrato = (p) => [['cad_contratos', p.id]];
const alvoCadContrato = (p) => ({ contrato: p.id ?? null });
const CAD_CONTRATO = { popRede: 'cad_contrato', alvo: alvoCadContrato, chaveAlvo: ['contrato'], capturar: capCadContrato };
const versaoOk = (v) => Number.isInteger(v) && v >= 0;
function corpoDeStatus(req) {
    const b = req.body || {};
    if (!STATUS_CONTRATO.includes(b.para)) return `para deve ser ${STATUS_CONTRATO.join('|')}`;
    if (typeof b.motivo_id !== 'string' || !ID_CONTRATO.test(b.motivo_id)) return 'motivo_id e obrigatorio';
    if (!versaoOk(b.versao)) return 'versao (inteiro) e obrigatoria';
    if (!textoAte(b.observacao, 500)) return 'observacao: texto ate 500 caracteres';
    if (!textoAte(b.chave, 200)) return 'chave invalida';
    return null;
}
// motivo_id/versao: o handler exige para CANCELAR; contrato ja cancelado so roda
// os efeitos pendentes e dispensa os dois (revisao do PR #74, item 4).
function corpoDeCancelar(req) {
    const b = req.body || {};
    if (typeof b.confirmacao !== 'string' && typeof b.confirmacao !== 'number') return 'confirmacao (o numero do contrato) e obrigatoria';
    if (b.motivo_id !== undefined && (typeof b.motivo_id !== 'string' || !ID_CONTRATO.test(b.motivo_id))) return 'motivo_id invalido';
    if (b.versao !== undefined && !versaoOk(b.versao)) return 'versao deve ser inteiro';
    if (!textoAte(b.observacao, 500)) return 'observacao: texto ate 500 caracteres';
    if (!textoAte(b.chave, 200)) return 'chave invalida';
    for (const k of ['remover_onu', 'abrir_recolhimento', 'cancelar_parcelas_efi']) {
        if (b[k] !== undefined && typeof b[k] !== 'boolean') return `${k} deve ser true/false`;
    }
    return null;
}
const CAMPOS_DIVERGENCIA = ['status', 'plano_sgp_id', 'vencimento_dia', 'pop_id'];
const corpoDeDivergencia = (req) => (CAMPOS_DIVERGENCIA.includes(req.body?.campo) ? null : `campo deve ser ${CAMPOS_DIVERGENCIA.join('|')}`);
function corpoDeAceitar(req) {
    const b = req.body || {};
    if (![...CAMPOS_DIVERGENCIA, 'cobranca_cliente_id'].includes(b.campo)) return `campo deve ser ${CAMPOS_DIVERGENCIA.join('|')}|cobranca_cliente_id`;
    if (!versaoOk(b.versao)) return 'versao (inteiro) e obrigatoria';
    if (b.motivo_id !== undefined && (typeof b.motivo_id !== 'string' || !ID_CONTRATO.test(b.motivo_id))) return 'motivo_id invalido';
    // Revisao do PR #76, item 13: o valor do SGP que a pessoa viu (pode ser null).
    if (!Object.prototype.hasOwnProperty.call(b, 'valor')) return 'valor (o do SGP que aparece na tela) e obrigatorio';
    if (b.valor !== null && !['string', 'number'].includes(typeof b.valor)) return 'valor deve ser texto, numero ou null';
    return null;
}
// Aceitar o STATUS do SGP e mudar status (item 5): a mesma permissao do painel.
// Cancelado do SGP nao se aceita por divergencia (409 usar_cancelamento): vai pelo /cancelar.
const permAceitar = (req) => (req.body?.campo === 'status' ? 'cliente.status' : 'cliente.editar');
permAceitar.possiveis = ['cliente.status', 'cliente.editar'];

// Fatia A2 (cliente/contrato novo): POP do corpo (`onde.pop_id`), conferido no
// servidor contra o acesso de quem pede (popRede 'cad_novo'). Senha nunca entra
// pelo corpo (a intencao da auditoria grava o corpo). Criar exige a chave de
// idempotencia (clique duplo nao duplica).
// Revisao do PR #76, item 11: chave com cara de segredo, em QUALQUER nivel (sem
// limite de fundo), sem diferenca de maiuscula — antes de a auditoria gravar o corpo.
const SEGREDO = /senha|pass|secret|token/i;
function segredoNoCorpo(obj, caminho = '') {
    if (!obj || typeof obj !== 'object') return null;
    for (const [k, v] of Object.entries(obj)) {
        if (SEGREDO.test(k)) return `${caminho}${k}`;
        const dentro = segredoNoCorpo(v, `${caminho}${k}.`);
        if (dentro) return dentro;
    }
    return null;
}
function corpoDeNovo(req, { criar = false } = {}) {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return 'corpo deve ser um objeto';
    const segredo = segredoNoCorpo(b);
    if (segredo) return `${segredo}: senha nao e gravada no nosso banco (defina no SGP)`;
    if (criar && (typeof b.chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(b.chave))) return 'chave (8 a 100 caracteres) e obrigatoria';
    return null;
}
// Revisao 2 do PR #76, item 1: nas rotas do cadastro a auditoria grava o corpo
// NORMALIZADO (so campos conhecidos), nunca o req.body cru.
const corpoNovoAuditoria = (req) => {
    const base = require('../services/cadastro/novoCliente').corpoParaAuditoria(req.body || {});
    // Fatia E4: o pedido de OS de instalacao do wizard (so quando veio e OS_ENABLED ligada).
    const OS = require('../services/atendimento/os');
    const inst = req.body?.instalacao;
    if (!OS.ligado() || inst === undefined || inst === null || inst === false) return base;
    return { ...base, instalacao: inst === true ? true : OS.corpoParaAuditoria('instalacao', inst && typeof inst === 'object' ? inst : {}) };
};
const CAMPOS_AUDITORIA_CADASTRO = ['para', 'motivo_id', 'versao', 'observacao', 'confirmacao', 'remover_onu', 'abrir_recolhimento',
    'cancelar_parcelas_efi', 'campo', 'valor', 'estado', 'nota', 'descricao', 'ativo', 'chave', 'comodato_devolvido', 'motivo'];
function corpoCadastroAuditoria(req) {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const saida = {};
    for (const k of CAMPOS_AUDITORIA_CADASTRO) {
        const v = b[k];
        if (v === undefined) continue;
        if (v === null || typeof v === 'boolean' || typeof v === 'number') saida[k] = v;
        else if (typeof v === 'string') saida[k] = v.slice(0, 500);
    }
    if (Array.isArray(b.para)) saida.para = b.para.filter((x) => typeof x === 'string').slice(0, 10);
    return saida;
}
const CAD_NOVO = { popRede: 'cad_novo', corpoAuditoria: corpoNovoAuditoria };

// Fatia A3 (edicao por bloco): formato na porta (400 para todos, antes de a
// auditoria gravar), corpo NORMALIZADO na auditoria, alvo pela URL.
function corpoDeEdicao({ chave = true, versao = true } = {}) {
    return (req) => {
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b)) return 'corpo deve ser um objeto';
        const segredo = segredoNoCorpo(b);
        if (segredo) return `${segredo}: senha nao e gravada no nosso banco`;
        if (chave && (typeof b.chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(b.chave))) return 'chave (8 a 100 caracteres) e obrigatoria';
        if (versao && !versaoOk(b.versao)) return 'versao (inteiro) e obrigatoria';
        return null;
    };
}
const corpoEdicao = (tipo) => (req) => require('../services/cadastro/edicao').corpoParaAuditoria(tipo, req.body || {});
// Fatia A4: reajuste em lote. Formato na porta (400 para todos); a auditoria grava
// o corpo normalizado (regra, motivo e os contratos selecionados).
function corpoDeReajuste({ aplicar = false } = {}) {
    return (req) => {
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b)) return 'corpo deve ser um objeto';
        const segredo = segredoNoCorpo(b);
        if (segredo) return `${segredo}: campo nao aceito`;
        if (!b.regra || typeof b.regra !== 'object') return 'regra e obrigatoria';
        if (aplicar) {
            if (typeof b.chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(b.chave)) return 'chave (8 a 100 caracteres) e obrigatoria';
            if (!Array.isArray(b.itens) || !b.itens.length) return 'itens (os contratos selecionados) e obrigatorio';
        }
        return null;
    };
}
const corpoReajuste = (req) => require('../services/cadastro/reajuste').corpoParaAuditoria(req.body || {});
const CAD_CLIENTE = { popRede: 'cad_cliente', alvo: (p) => ({ cad_cliente: p.id ?? null }), chaveAlvo: ['cad_cliente'] };
const capCadCliente = (p) => [['cad_clientes', p.id]];
// Editar rede do servico pede a permissao de rede; so CTO/porta, a de cadastro.
const CAMPOS_REDE_SERVICO = ['login', 'mac', 'ip_fixo', 'onu_serial'];
const permServico = (req) => (CAMPOS_REDE_SERVICO.some((k) => req.body && typeof req.body === 'object' && Object.prototype.hasOwnProperty.call(req.body, k)) ? 'servico.rede_editar' : 'cliente.editar');
permServico.possiveis = ['servico.rede_editar', 'cliente.editar'];

// Fatia A5: documentos (o base64 NUNCA vai para a auditoria: so o metadado),
// lista negra, comodato, troca de titular, remover cliente e os ofertados.
// `auditar` aceita qualquer rotulo: 'dado_pessoal' (quem abriu o RG de quem, LGPD)
// e 'cadastro' tambem gravam a INTENCAO antes (sem ela a acao nao roda).
const corpoA5 = (modulo, ...args) => (req) => require(`../services/cadastro/${modulo}`).corpoParaAuditoria(...args, req.body || {});
function corpoDeDocumento(req) {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return 'corpo deve ser um objeto';
    const segredo = segredoNoCorpo(b);
    if (segredo) return `${segredo}: campo nao aceito`;
    if (typeof b.chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(b.chave)) return 'chave (8 a 100 caracteres) e obrigatoria';
    if (typeof b.conteudo_base64 !== 'string' || !b.conteudo_base64) return 'conteudo_base64 (o arquivo) e obrigatorio';
    return null;
}
const ALVO_DOCUMENTO = { popRede: 'cad_cliente', alvo: (p) => ({ cad_cliente: p.id ?? null, documento: p.doc ?? null }), chaveAlvo: ['cad_cliente'] };
const alvoComodato = (p) => ({ contrato: p.id ?? null, comodato: p.item ?? null });
const COMODATO = { popRede: 'cad_contrato', alvo: alvoComodato, chaveAlvo: ['contrato'], capturar: (p) => (p.item ? [['cad_comodato', p.item]] : []) };
// Revisao do PR #83, item 3: documento com a MESMA normalizacao do servico (CNPJ alfanumerico incluso).
const docDaListaNegra = (v) => (typeof v === 'string' || typeof v === 'number' ? (require('../services/cadastro/modelo').normalizarDocumento(v) || null) : null);
const alvoListaNegra = (p, req) => ({ documento: docDaListaNegra(p.doc ?? req.body?.cpfcnpj) });

// Fatia E1 (ocorrencias): formato na porta (400 para todos), corpo NORMALIZADO na
// auditoria e, nas rotas com :id, o POP gravado na ocorrencia (fora do acesso = 404).
function corpoDeAtendimento({ chave = false, versao = false } = {}) {
    return (req) => {
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b)) return 'corpo deve ser um objeto';
        const segredo = segredoNoCorpo(b);
        if (segredo) return `${segredo}: campo nao aceito`;
        if (chave && (typeof b.chave !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(b.chave))) return 'chave (8 a 100 caracteres) e obrigatoria';
        if (versao && !versaoOk(b.versao)) return 'versao (inteiro) e obrigatoria';
        return null;
    };
}
const corpoAtd = (acao) => (req) => require('../services/atendimento/ocorrencias').corpoParaAuditoria(acao, req.body || {});
const corpoAtdConfig = (req) => require('../services/atendimento/config').corpoParaAuditoria(String(req.rotaParams?.tipo ?? ''), req.body || {});
const ATD_OCORRENCIA = { popRede: 'atd_ocorrencia', alvo: (p) => ({ ocorrencia: p.id ?? null }), chaveAlvo: ['ocorrencia'] };
// Fatia E2 (OS, flag OS_ENABLED): POP gravado na OS (fora do acesso = 404); quem
// so executa e conferido no handler (so as OS em que esta).
const corpoOs = (acao) => (req) => require('../services/atendimento/os').corpoParaAuditoria(acao, req.body || {});
const ATD_OS = { popRede: 'atd_os', alvo: (p) => ({ os_id: p.id ?? null }), chaveAlvo: ['os_id'] };
// Foto da OS (E3): mesmo formato de porta do documento da A5 (chave + arquivo).
function corpoDeFotoOs(req) {
    const base = corpoDeAtendimento({ chave: true })(req);
    if (base) return base;
    if (typeof req.body.conteudo_base64 !== 'string' || !req.body.conteudo_base64) return 'conteudo_base64 (a foto) e obrigatorio';
    return null;
}

// Chat da IA: a pergunta inteira ja vai para ia_logs; na auditoria fica so o comeco.
const corpoIaChat = (req) => ({ texto: typeof req.body?.texto === 'string' ? req.body.texto.slice(0, 200) : null });

// [metodo, caminhos, perm, opcoes]
const TABELA = [
    // ── publicas e de qualquer autenticado ──
    ['POST', ['/api/auth/login'], PUBLICA],
    ['GET', ['/api/status', '/api/health', '/api/status-stream'], PUBLICA],
    ['GET', ['/api/auth/verificar', '/api/auth/eu'], AUTENTICADO],
    ['POST', ['/api/auth/trocar-senha', '/api/auth/ticket-sse', '/api/auth/sair-de-todos'], AUTENTICADO],
    ['GET', ['/api/permissoes/catalogo'], AUTENTICADO],
    ['POST', ['/api/permissoes/pedidos'], AUTENTICADO],
    ['GET', ['/api/permissoes/meus-pedidos'], AUTENTICADO],

    // ── painel ──
    ['GET', ['/api/horario', '/api/horario/cobranca', '/api/ciclo-info', '/api/metricas', '/api/metricas/fila',
        '/api/metricas/fluxos', '/api/estados', '/api/rede', '/api/dashboard/alertas', '/api/dashboard/fluxo-clientes',
        '/api/alertas/bloquear'], 'painel.ver'],
    ['POST', ['/api/notificacoes/marcar-lida', '/api/notificacoes/marcar-todas-lidas'], 'painel.ver'],
    ['GET', ['/api/dashboard/resumo-bases', '/api/dashboard/caixa-hoje'], 'financeiro.ver'],

    // ── bot ──
    ['GET', ['/api/whatsapp/qr'], 'bot.configurar'],
    ['POST', ['/api/horario', '/api/horario/cobranca', '/api/bot/toggle', '/api/estados/:numero/reset',
        '/api/whatsapp/desconectar', '/api/whatsapp/resetar-sessao', '/api/whatsapp/teste-envio'], 'bot.configurar'],
    ['POST', ['/api/rede'], 'aviso_rede.editar'],

    // ── clientes (gestao, lista do SGP) ──
    ['GET', ['/api/gestao/clientes', '/api/gestao/clientes/contagem', '/api/gestao/clientes/agrupar',
        '/api/gestao/cliente/:id', '/api/gestao/pops', '/api/gestao/metricas',
        '/api/clientes/buscar', '/api/clientes/busca-global', '/api/clientes/recentes', '/api/clientes/paginados',
        '/api/sgp/cliente/:clienteId'], 'clientes.ver'],

    // ── rede (leitura) ──
    ['GET', ['/api/gestao/cliente/:id/sinal', '/api/gestao/rede/quedas', '/api/gestao/rede/onus-criticas',
        '/api/gestao/rede/estado', '/api/fttx/status', '/api/fttx/onus', '/api/fttx/onu/:id',
        '/api/fttx/onu/:id/diagnostico', '/api/fttx/topologia', '/api/fttx/servicos', '/api/fttx/job/:id',
        '/api/fttx/jobs', '/api/olt/estado', '/api/olt/onu/:ident/sinal', '/api/olt/alarmes'], 'rede.ver'],
    ['POST', ['/api/fttx/nao-autorizadas'], 'rede.ver'],
    // Fase D: a previa da gaveta do cliente e os jobs de rede.
    ['GET', ['/api/rede/servico/:contratoId', '/api/rede/job/:id', '/api/rede/jobs'], 'rede.ver'],

    // ── rede (escrita) ──
    ['POST', ['/api/fttx/operacao'], operacaoFttx, {
        auditar: 'rede', popRede: 'onu', validar: comandoTexto, chaveAlvo: ['onu', 'serial'],
        alvo: (p, req) => ({ onu: req.body?.onuId ?? null, serial: serialAlvo(req.body?.phyAddr), comando: req.body?.comando ?? null }),
    }],
    ['POST', ['/api/rede/sessao/derrubar'], 'rede.derrubar_sessao', { ...REDE_CONTRATO, validar: (req) => corpoDeRede(req) }],
    ['POST', ['/api/rede/servico/mac'], 'rede.trocar_mac', { ...REDE_CONTRATO, validar: (req) => corpoDeRede(req, { motivoObrigatorio: true }) }],
    // Ver senha e leitura de dado sensivel: POST auditado (intencao antes), nunca GET.
    ['POST', ['/api/rede/servico/senha'], 'senha_pppoe.ver', { ...REDE_CONTRATO, validar: (req) => corpoDeRede(req) }],
    // Bloqueio de verdade (fatia 1): contrato da URL; POP derivado da copia no servidor.
    ['GET', ['/api/clientes/:contratoId/bloqueio'], 'clientes.ver'],
    ['POST', ['/api/clientes/:contratoId/bloqueio', '/api/clientes/:contratoId/desbloqueio', '/api/clientes/:contratoId/bloqueio/descartar-senha'], 'cliente.bloquear', {
        auditar: 'rede', popRede: 'contrato_url', chaveAlvo: ['contrato'], validar: corpoDeBloqueio,
        alvo: (p, req) => ({ contrato: p.contratoId ?? null, login: typeof req.body?.login === 'string' ? req.body.login.trim() : null }),
    }],
    ['POST', ['/api/fttx/autorizar'], 'rede.autorizar_onu', {
        auditar: 'rede', popRede: 'pon', chaveAlvo: ['serial', 'contrato'],
        alvo: (p, req) => ({ serial: serialAlvo(req.body?.serial), contrato: req.body?.contratoId ?? null, login: req.body?.pppoeLogin ?? null }),
    }],

    // ── financeiro (leitura) ──
    // Fatia A3: o wizard do tecnico precisa da tabela de planos (nome, velocidade,
    // preco de tabela) e das bases da lista de cobranca. So leitura.
    ['GET', ['/api/planos', '/api/bases'], ['financeiro.ver', 'cliente.cadastrar']],
    ['GET', ['/api/bases/:id/clientes', '/api/bases/:baseId/clientes/:clienteId',
        '/api/carne', '/api/carne/renovacao', '/api/carne/completo/:clienteId',
        '/api/efi/cliente/:id/parcela-do-ciclo', '/api/efi/cliente/:id/carnes', '/api/efi/conciliacao/status',
        '/api/relatorio', '/api/relatorio/inadimplentes', '/api/graficos/cobrancas', '/api/planilha/resumo',
        '/api/exportar/clientes'], 'financeiro.ver'],
    // O tecnico de campo da baixa sem ver o resto do financeiro: precisa do mes.
    ['GET', ['/api/clientes/:clienteId/historico'], ['financeiro.ver', 'baixar']],
    ['POST', ['/api/efi/carne/simular', '/api/efi/carne/:id/substituir/simular',
        '/api/efi/cliente/:id/cancelar-parcelas/simular'], 'financeiro.ver'],

    // ── cobranca ──
    ['GET', ['/api/cobrar/agenda', '/api/promessas', '/api/logs/cobrancas', '/api/logs/comprovantes',
        '/api/sgp/status', '/api/sgp/divergencias', '/api/sgp/espelho/status'], 'cobranca.ver'],
    ['POST', ['/api/boas-vindas/efi/previa'], 'cobranca.ver'],
    ['POST', ['/api/cobrar/manual', '/api/clientes/:clienteId/cobrar-individual', '/api/promessas/:id/cobrar',
        '/api/boas-vindas/enviar', '/api/boas-vindas/manual', '/api/boas-vindas/efi/enviar'], 'cobranca.disparar'],

    // ── dinheiro ──
    ['POST', ['/api/clientes/:clienteId/historico/:ref/pagar'], 'baixar', {
        auditar: 'dinheiro', capturar: capHistorico, limite: limiteBaixa, alvo: alvoCliente,
    }],
    ['POST', ['/api/promessas/:id/pago'], 'baixar', {
        auditar: 'dinheiro', capturar: capPromessa, limite: limitePromessa, alvo: (p) => ({ promessa: p.id }),
    }],
    ['POST', ['/api/clientes/:clienteId/historico/:ref/reverter'], 'estorno', {
        auditar: 'dinheiro', capturar: capHistorico, alvo: alvoCliente,
    }],
    ['POST', ['/api/admin/baixa-retroativa'], 'baixa.retroativa_lote', { auditar: 'dinheiro' }],
    ['POST', ['/api/efi/carne', '/api/efi/instalacao', '/api/efi/reserva/:chave/conferir', '/api/efi/carne/:id/substituir',
        '/api/efi/cliente/:id/cancelar-parcelas', '/api/carne', '/api/carne/renovacao/auto',
        '/api/carne/renovacao/liberar', '/api/carne/renovacao/gerar'], 'carne.emitir', { auditar: 'dinheiro' }],
    ['DELETE', ['/api/carne/:id'], 'carne.emitir', { auditar: 'dinheiro' }],
    ['POST', ['/api/carne/:id/imprimir', '/api/carne/:id/entregar'], 'carne.entregar'],

    // ── promessa ──
    ['POST', ['/api/promessas', '/api/promessas/:id/cancelar', '/api/promessas/verificar'], 'promessa.gerenciar', { capturar: (p) => (p.id ? capPromessa(p) : []) }],
    ['DELETE', ['/api/promessas/:id'], 'promessa.gerenciar', { capturar: capPromessa }],

    // ── cliente ──
    ['POST', ['/api/clientes'], 'cliente.cadastrar'],
    ['PUT', ['/api/bases/:baseId/clientes/:clienteId', '/api/bases/:baseId/clientes/:clienteId/config-cobranca'], 'cliente.editar', { capturar: capCliente, alvo: alvoCliente }],
    ['POST', ['/api/bases/:baseId/clientes/:clienteId/status', '/api/bases/:baseId/clientes/:clienteId/bloqueio'], 'cliente.status', { capturar: capCliente, alvo: alvoCliente }],
    ['POST', ['/api/sgp/confirmar', '/api/cancelamentos/:id/confirmar'], 'cliente.status'],
    ['POST', ['/api/bases'], 'sistema.admin'],
    ['DELETE', ['/api/bases/:id'], 'sistema.admin'],
    ['DELETE', ['/api/bases/:baseId/clientes/:clienteId'], 'sistema.admin', { capturar: capCliente, alvo: alvoCliente }],

    // ── cadastro proprio (fatia A1) ──
    // Listas e ficha: o handler recorta pelo POP de cada contrato (escopo.popPermitido).
    ['GET', ['/api/cadastro/clientes/:id', '/api/cadastro/motivos', '/api/cadastro/divergencias',
        '/api/cadastro/aplicar-sgp'], 'clientes.ver'],
    // Revisao do PR #76, item 15: o estado (flags) serve tambem ao atendimento.
    ['GET', ['/api/cadastro/estado'], ['clientes.ver', 'atendimento.ver']],
    // Contrato pela URL: POP do nosso contrato na porta (fora do acesso = 404).
    ['GET', ['/api/cadastro/contratos/:id', '/api/cadastro/contratos/:id/status'], 'clientes.ver', { popRede: 'cad_contrato' }],
    ['PUT', ['/api/cadastro/motivos/:id'], 'plano.editar'],
    // Mudar status mexe na conexao (ponte) e na cobranca: intencao antes, como rede.
    ['POST', ['/api/cadastro/contratos/:id/status'], 'cliente.status', { ...CAD_CONTRATO, auditar: 'rede', validar: corpoDeStatus }],
    ['POST', ['/api/cadastro/contratos/:id/cancelar/simular'], 'contrato.cancelar', { popRede: 'cad_contrato', alvo: alvoCadContrato, chaveAlvo: ['contrato'] }],
    ['POST', ['/api/cadastro/contratos/:id/cancelar'], 'contrato.cancelar', { ...CAD_CONTRATO, auditar: 'dinheiro', validar: corpoDeCancelar }],
    // Aceitar muda status/cobranca: intencao antes, como dinheiro (item 6).
    ['POST', ['/api/cadastro/divergencias/:id/aceitar'], permAceitar, { ...CAD_CONTRATO, auditar: 'dinheiro', validar: corpoDeAceitar }],
    ['POST', ['/api/cadastro/divergencias/:id/ignorar'], 'cliente.editar', { ...CAD_CONTRATO, validar: corpoDeDivergencia }],
    ['POST', ['/api/cadastro/aplicar-sgp/:id/concluir', '/api/cadastro/aplicar-sgp/fechar-cumpridos'], 'cliente.editar'],
    ['GET', ['/api/cadastro/recolhimentos'], 'atendimento.ver'],
    // Fatia A2: wizard de cliente/contrato novo (tecnico interno e de campo).
    ['GET', ['/api/cadastro/clientes/verificar', '/api/cadastro/sugerir-login'], 'cliente.cadastrar'],
    ['POST', ['/api/cadastro/clientes/simular', '/api/cadastro/clientes/:id/contratos/simular'], 'cliente.cadastrar', { ...CAD_NOVO, validar: (req) => corpoDeNovo(req) }],
    // Cria pessoa, contrato, servico e (com "Cobrar pelo painel") o doc da lista de
    // cobranca: intencao antes, como dinheiro.
    ['POST', ['/api/cadastro/clientes', '/api/cadastro/clientes/:id/contratos'], 'cliente.cadastrar', { ...CAD_NOVO, auditar: 'dinheiro', validar: (req) => corpoDeNovo(req, { criar: true }) }],
    ['POST', ['/api/cadastro/recolhimentos/:id/concluir'], 'atendimento.operar'],
    // Fatia A3: edicao por bloco com `versao` + `chave`; antes/depois na auditoria.
    ['PATCH', ['/api/cadastro/clientes/:id'], 'cliente.editar', { ...CAD_CLIENTE, capturar: capCadCliente, validar: corpoDeEdicao(), corpoAuditoria: corpoEdicao('cliente') }],
    ['GET', ['/api/cadastro/clientes/:id/anotacoes'], 'clientes.ver', { popRede: 'cad_cliente' }],
    // Anotacao e append-only e vale tambem em registro do SGP (sem versao).
    ['POST', ['/api/cadastro/clientes/:id/anotacoes'], 'cliente.editar', { ...CAD_CLIENTE, validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoEdicao('anotacao') }],
    ['PATCH', ['/api/cadastro/contratos/:id'], 'cliente.editar', { ...CAD_CONTRATO, validar: corpoDeEdicao(), corpoAuditoria: corpoEdicao('contrato') }],
    // Plano, vencimento e forma: dinheiro (so dono/administrador), intencao antes.
    ['POST', ['/api/cadastro/contratos/:id/financeiro/simular'], 'contrato.financeiro', { popRede: 'cad_contrato', alvo: alvoCadContrato, chaveAlvo: ['contrato'], validar: corpoDeEdicao({ chave: false, versao: false }), corpoAuditoria: corpoEdicao('financeiro') }],
    ['PATCH', ['/api/cadastro/contratos/:id/financeiro'], 'contrato.financeiro', { ...CAD_CONTRATO, auditar: 'dinheiro', validar: corpoDeEdicao(), corpoAuditoria: corpoEdicao('financeiro') }],
    // Fatia A4: reajuste em lote (o handler exige acesso total: 403 lote_requer_acesso_total).
    ['POST', ['/api/cadastro/reajustes/simular'], 'contrato.financeiro', { validar: corpoDeReajuste(), corpoAuditoria: corpoReajuste }],
    ['POST', ['/api/cadastro/reajustes/aplicar'], 'contrato.financeiro', { auditar: 'dinheiro', validar: corpoDeReajuste({ aplicar: true }), corpoAuditoria: corpoReajuste }],
    ['GET', ['/api/cadastro/reajustes/:id'], 'contrato.financeiro'],
    ['POST', ['/api/cadastro/reajustes/:id/retomar'], 'contrato.financeiro', { auditar: 'dinheiro' }],
    ['PATCH', ['/api/cadastro/servicos/:id'], permServico, {
        popRede: 'cad_servico', auditar: 'rede', alvo: (p) => ({ servico: p.id ?? null }), chaveAlvo: ['servico'],
        capturar: (p) => [['cad_servicos', p.id]], validar: corpoDeEdicao(), corpoAuditoria: corpoEdicao('servico'),
    }],
    // Fatia A5: documentos do cliente. Lista = clientes.ver; enviar, remover e BAIXAR =
    // cliente.editar (o socio ve que existe, nao abre o RG). Baixar e POST com intencao antes.
    ['GET', ['/api/cadastro/clientes/:id/documentos'], 'clientes.ver', { popRede: 'cad_cliente' }],
    ['POST', ['/api/cadastro/clientes/:id/documentos'], 'cliente.editar', { ...ALVO_DOCUMENTO, validar: corpoDeDocumento, corpoAuditoria: corpoA5('documentos') }],
    ['POST', ['/api/cadastro/clientes/:id/documentos/:doc/baixar'], 'cliente.editar', { ...ALVO_DOCUMENTO, auditar: 'dado_pessoal' }],
    ['POST', ['/api/cadastro/clientes/:id/documentos/:doc/remover'], 'cliente.editar', {
        ...ALVO_DOCUMENTO, auditar: 'dado_pessoal', capturar: (p) => [['cad_clientes', p.id, 'anexos', p.doc]], validar: corpoDeEdicao({ versao: false }),
    }],
    // Lista negra: so dono/administrador (cliente.remover nao e pedivel).
    ['GET', ['/api/cadastro/lista-negra'], 'cliente.remover'],
    ['POST', ['/api/cadastro/lista-negra'], 'cliente.remover', { auditar: 'cadastro', alvo: alvoListaNegra, chaveAlvo: ['documento'], validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoA5('listaNegra') }],
    ['POST', ['/api/cadastro/lista-negra/:doc/retirar'], 'cliente.remover', {
        auditar: 'cadastro', alvo: alvoListaNegra, chaveAlvo: ['documento'], capturar: (p) => [['cad_lista_negra', p.doc]], validar: corpoDeEdicao({ versao: false }),
    }],
    // Troca de titular: mexe na lista de cobranca (pagador) = dinheiro, intencao antes.
    ['POST', ['/api/cadastro/contratos/:id/titular/simular'], 'contrato.financeiro', { popRede: 'cad_contrato', alvo: alvoCadContrato, chaveAlvo: ['contrato'], validar: corpoDeEdicao({ chave: false, versao: false }), corpoAuditoria: corpoA5('titular') }],
    ['POST', ['/api/cadastro/contratos/:id/titular'], 'contrato.financeiro', { ...CAD_CONTRATO, auditar: 'dinheiro', validar: corpoDeEdicao(), corpoAuditoria: corpoA5('titular') }],
    // Comodato: equipamento emprestado por contrato (cadastro; valor de reposicao some sem financeiro.ver).
    ['GET', ['/api/cadastro/contratos/:id/comodato'], 'clientes.ver', { popRede: 'cad_contrato' }],
    ['POST', ['/api/cadastro/contratos/:id/comodato'], 'cliente.editar', { ...COMODATO, validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoA5('comodato', 'registrar') }],
    ['POST', ['/api/cadastro/contratos/:id/comodato/:item/recolher'], 'cliente.editar', { ...COMODATO, validar: corpoDeEdicao(), corpoAuditoria: corpoA5('comodato', 'recolher') }],
    ['POST', ['/api/cadastro/contratos/:id/comodato/:item/devolver'], 'cliente.editar', { ...COMODATO, validar: corpoDeEdicao(), corpoAuditoria: corpoA5('comodato', 'devolver') }],
    // Remover cliente: cliente.remover (nao pedivel) e o handler exige acesso total.
    ['POST', ['/api/cadastro/clientes/:id/remover/simular'], 'cliente.remover', { ...CAD_CLIENTE }],
    ['POST', ['/api/cadastro/clientes/:id/remover'], 'cliente.remover', { ...CAD_CLIENTE, auditar: 'cadastro', capturar: capCadCliente, validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoA5('remover') }],
    // Vencimentos e fidelidades oferecidos (item 43): o wizard le; so dono/administrador muda.
    ['GET', ['/api/cadastro/vencimentos', '/api/cadastro/fidelidades'], ['cliente.cadastrar', 'clientes.ver']],
    ['PUT', ['/api/cadastro/vencimentos'], 'plano.editar', { auditar: 'dinheiro', validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoA5('ofertados', 'vencimentos') }],
    ['POST', ['/api/cadastro/fidelidades'], 'plano.editar', { auditar: 'dinheiro', validar: corpoDeEdicao({ versao: false }), corpoAuditoria: corpoA5('ofertados', 'fidelidade_criar') }],
    ['PUT', ['/api/cadastro/fidelidades/:id'], 'plano.editar', { auditar: 'dinheiro', capturar: (p) => [['cad_fidelidades', p.id]], validar: corpoDeEdicao(), corpoAuditoria: corpoA5('ofertados', 'fidelidade_editar') }],

    // ── planos ──
    // Fatia A4: preco/politica de plano e dinheiro: intencao antes.
    ['POST', ['/api/planos'], 'plano.editar', { auditar: 'dinheiro' }],
    ['PUT', ['/api/planos/:id'], 'plano.editar', { auditar: 'dinheiro', capturar: capPlano }],

    // ── atendimento ──
    ['GET', ['/api/conversas', '/api/conversas/:numero/mensagens', '/api/conversas/:numero/midia/:id',
        '/api/chamados', '/api/agendamentos', '/api/agendamentos/disponibilidade', '/api/agendamentos/paginados',
        '/api/instalacoes', '/api/instalacoes-agendadas', '/api/cancelamentos', '/api/atendimentos',
        '/api/graficos/atendimentos'], 'atendimento.ver'],
    ['POST', ['/api/conversas/:numero/responder', '/api/conversas/:numero/lida', '/api/conversas/:numero/status',
        '/api/conversas/:numero/chamado', '/api/chamados/:id/assumir', '/api/chamados/:id/fechar',
        '/api/agendamentos/:id/concluir', '/api/agendamentos/:id/cancelar',
        '/api/instalacoes/:id/confirmar', '/api/instalacoes/:id/finalizar',
        '/api/instalacoes-agendadas/:id/confirmar', '/api/instalacoes-agendadas/:id/concluir',
        '/api/instalacoes-agendadas/:id/cancelar', '/api/cancelamentos', '/api/cancelamentos/:id/cancelar'], 'atendimento.operar'],
    // Apagar mensagem do historico: so dono/administrador (nao pedivel, nenhum papel ganha).
    ['DELETE', ['/api/conversas/:numero/mensagens/:msgId'], 'conversa.apagar_mensagem'],
    ['PUT', ['/api/instalacoes/:id'], 'atendimento.operar'],
    ['DELETE', ['/api/instalacoes/:id', '/api/cancelamentos/:id'], 'atendimento.operar'],

    // ── atendimento novo: ocorrencias (fatia E1, flag ATENDIMENTO_V2_ENABLED) ──
    // O /api/chamados antigo (acima) segue igual durante a E1.
    ['GET', ['/api/atendimento/config'], ['ocorrencia.ver', 'ocorrencia.abrir']],
    ['PUT', ['/api/atendimento/config/:tipo'], 'atendimento.configurar', { validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoAtdConfig }],
    // Lista: o handler recorta pelos POPs de quem pede (pop_id gravado na ocorrencia).
    ['GET', ['/api/atendimento/ocorrencias'], 'ocorrencia.ver'],
    // Abrir: o POP sai do contrato lido no servico (fora do acesso = 404, sem POP e restrito = 403).
    ['POST', ['/api/atendimento/ocorrencias'], 'ocorrencia.abrir', { validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoAtd('abrir') }],
    // Fatia E5 (issue #39): ocorrencia de grupo (queda em massa) e encerramento em lote.
    ['POST', ['/api/atendimento/ocorrencias/grupo'], 'ocorrencia.lote', { validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoAtd('grupo') }],
    ['GET', ['/api/atendimento/ocorrencias/:id'], 'ocorrencia.ver', { popRede: 'atd_ocorrencia' }],
    ['POST', ['/api/atendimento/ocorrencias/:id/status'], 'ocorrencia.gerenciar', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoAtd('status') }],
    ['POST', ['/api/atendimento/ocorrencias/:id/encerrar-lote'], 'ocorrencia.lote', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoAtd('encerrar_lote') }],
    ['POST', ['/api/atendimento/ocorrencias/:id/responsavel'], 'ocorrencia.gerenciar', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoAtd('responsavel') }],
    ['POST', ['/api/atendimento/ocorrencias/:id/comentarios'], 'ocorrencia.abrir', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoAtd('comentario') }],
    ['PATCH', ['/api/atendimento/ocorrencias/:id'], 'ocorrencia.gerenciar', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoAtd('classificar') }],

    // ── ordens de servico (fatia E2, flag OS_ENABLED: desligada = 404 antes desta porta) ──
    // Nada aqui escreve na rede ou no SGP; so o "avisar" manda WhatsApp, pelo clique de uma pessoa.
    // Gerar: da ocorrencia (POP dela na porta; o da OS sai do contrato, no servico).
    ['POST', ['/api/atendimento/ocorrencias/:id/os'], 'os.despachar', { ...ATD_OCORRENCIA, validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoOs('gerar') }],
    // Lista: o handler recorta pelos POPs de quem pede (pop_id gravado na OS).
    ['GET', ['/api/atendimento/os'], 'os.ver'],
    // Fatia E4: ocorrencia + OS numa transacao. Instalacao: POP do NOSSO contrato na
    // porta. Recolhimento: POP do contrato do recolhimento, conferido no servico (404).
    ['POST', ['/api/atendimento/contratos/:id/instalacao'], 'os.despachar', {
        popRede: 'cad_contrato', alvo: alvoCadContrato, chaveAlvo: ['contrato'], validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoOs('instalacao'),
    }],
    ['POST', ['/api/atendimento/recolhimentos/:id/os'], 'os.despachar', {
        alvo: (p) => ({ recolhimento: p.id ?? null }), chaveAlvo: ['recolhimento'], validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoOs('recolhimento'),
    }],
    // Minhas OS do dia: as do usuario logado (tecnico ou auxiliar), recortadas pelo POP.
    ['GET', ['/api/atendimento/os/minhas'], 'os.executar'],
    // Quem pode ser escalado (id, nome, papel): so para quem despacha. Antes de /os/:id.
    ['GET', ['/api/atendimento/os/tecnicos'], 'os.despachar'],
    // Ver: quem so executa (sem os.ver) so ve OS em que esta (senao 404, no handler).
    ['GET', ['/api/atendimento/os/:id'], ['os.ver', 'os.executar'], { popRede: 'atd_os' }],
    ['POST', ['/api/atendimento/os/:id/atribuir'], 'os.despachar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('atribuir') }],
    ['POST', ['/api/atendimento/os/:id/agendar'], 'os.despachar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('agendar') }],
    ['POST', ['/api/atendimento/os/:id/cancelar'], 'os.despachar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('cancelar') }],
    ['POST', ['/api/atendimento/os/:id/a-caminho'], 'os.executar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('a_caminho') }],
    ['POST', ['/api/atendimento/os/:id/checkin'], 'os.executar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('checkin') }],
    ['POST', ['/api/atendimento/os/:id/pendente'], 'os.executar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('pendente') }],
    ['POST', ['/api/atendimento/os/:id/concluir'], 'os.executar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('concluir') }],
    // Fatia E3: checklist e fotos, so quem executa (e no handler: so as OS em que esta).
    // A foto nunca vai inteira para a auditoria: so o metadado (corpoOs('foto')).
    ['POST', ['/api/atendimento/os/:id/checklist'], 'os.executar', { ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('checklist') }],
    ['POST', ['/api/atendimento/os/:id/fotos'], 'os.executar', { ...ATD_OS, validar: corpoDeFotoOs, corpoAuditoria: corpoOs('foto') }],
    ['GET', ['/api/atendimento/os/:id/fotos'], ['os.ver', 'os.executar', 'os.despachar'], { popRede: 'atd_os' }],
    // Revisar fotos dispensadas (armazenamento fora na conclusao): so quem despacha.
    ['POST', ['/api/atendimento/os/:id/fotos/revisao'], 'os.despachar', {
        ...ATD_OS, validar: corpoDeAtendimento({ versao: true }), corpoAuditoria: corpoOs('foto_revisao'),
    }],
    // Remover foto (errada): so quem despacha; soft delete, com o metadado antes/depois.
    ['POST', ['/api/atendimento/os/:id/fotos/:foto/remover'], 'os.despachar', {
        ...ATD_OS, validar: corpoDeAtendimento(), corpoAuditoria: corpoOs('foto_remover'),
        capturar: (p) => (p.foto ? [['atd_os', p.id, 'anexos', p.foto]] : []),
    }],
    ['POST', ['/api/atendimento/os/:id/comentarios'], ['os.executar', 'os.despachar'], { ...ATD_OS, validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoOs('comentario') }],
    // Aviso manual ao cliente (routes/atendimentoAviso.js): previa do texto e envio.
    ['GET', ['/api/atendimento/os/:id/aviso'], ['os.despachar', 'os.executar'], { popRede: 'atd_os' }],
    ['POST', ['/api/atendimento/os/:id/avisar'], ['os.despachar', 'os.executar'], { ...ATD_OS, validar: corpoDeAtendimento({ chave: true }), corpoAuditoria: corpoOs('aviso') }],

    // ── logs e sistema ──
    ['GET', ['/api/logs/bot', '/api/logs/correcoes', '/api/logs/stats', '/api/logs/erros', '/api/admin/backup-info'], 'logs.ver'],
    ['POST', ['/api/admin/limpar-estado', '/api/admin/backup', '/api/jme/migrar', '/api/migrar/planilha',
        '/api/sgp/sincronizar', '/api/sgp/sincronizar-pagamentos', '/api/sgp/espelho/rodar',
        '/api/efi/conciliacao/rodar', '/api/logs/correcoes'], 'sistema.admin'],

    // ── assistente de IA do painel (so leitura; o POST nao escreve nada fora de ia_logs) ──
    ['GET', ['/api/ia/estado'], 'ia.usar'],
    ['POST', ['/api/ia/chat'], 'ia.usar', { corpoAuditoria: corpoIaChat }],
    // Confirmar/cancelar acao proposta pela IA (issue #20): sem modelo no meio. A
    // execucao passa de novo por esta porta, na rota do botao, com origem 'ia'.
    ['POST', ['/api/ia/acoes/:id/confirmar', '/api/ia/acoes/:id/cancelar'], 'ia.agir', { corpoAuditoria: () => ({}) }],

    // ── novas: usuarios, permissoes, auditoria ──
    ['GET', ['/api/usuarios', '/api/usuarios/:id'], 'usuarios.gerenciar'],
    ['POST', ['/api/usuarios'], 'usuarios.gerenciar'],
    ['PUT', ['/api/usuarios/:id'], 'usuarios.gerenciar', { capturar: capUsuario }],
    ['POST', ['/api/usuarios/:id/resetar-senha', '/api/usuarios/:id/desativar', '/api/usuarios/:id/reativar',
        '/api/usuarios/:id/revogar-sessoes'], 'usuarios.gerenciar', { capturar: capUsuario }],
    ['GET', ['/api/permissoes/pedidos'], 'permissao.aprovar'],
    ['POST', ['/api/permissoes/pedidos/:id/aprovar', '/api/permissoes/pedidos/:id/negar', '/api/permissoes/pedidos/:id/revogar'], 'permissao.aprovar'],
    ['GET', ['/api/auditoria', '/api/auditoria/cliente/:id', '/api/auditoria/exportar'], ['auditoria.ver', 'auditoria.ver_tudo']],
];

// Mesmo casamento do Express 5 (path-to-regexp com `strict:false` e
// `caseSensitive:false`): barra final opcional, maiusculas indiferentes.
// Divergir daqui abriria brecha (o Express acha uma rota, a tabela acha outra).
function compilar(caminho) {
    const nomes = [];
    const corpo = caminho.split('/').map((seg) => {
        if (seg.startsWith(':')) { nomes.push(seg.slice(1)); return '([^/]+)'; }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('/');
    return { re: new RegExp(`^${corpo}/?$`, 'i'), nomes };
}

const REGRAS = [];
for (const [metodo, caminhos, perm, opcoes = {}] of TABELA) {
    for (const caminho of caminhos) {
        const corpoAuditoria = opcoes.corpoAuditoria || (caminho.startsWith('/api/cadastro') ? corpoCadastroAuditoria : undefined);
        REGRAS.push({ metodo, caminho, perm, ...opcoes, ...(corpoAuditoria ? { corpoAuditoria } : {}), ...compilar(caminho) });
    }
}

const decodificar = (v) => { try { return decodeURIComponent(v); } catch (_) { return v; } };

/**
 * Regra da requisicao, com `params` extraidos. Rota estatica ganha de rota com
 * parametro (o Express casa na ordem de registro, e nao ha conflito real hoje,
 * mas o desempate deixa a tabela independente da ordem).
 */
function casarRota(metodo, caminho) {
    const m = String(metodo || '').toUpperCase() === 'HEAD' ? 'GET' : String(metodo || '').toUpperCase();
    let melhor = null;
    for (const r of REGRAS) {
        if (r.metodo !== m) continue;
        const achou = r.re.exec(caminho);
        if (!achou) continue;
        if (!melhor || r.nomes.length < melhor.regra.nomes.length) {
            const params = {};
            r.nomes.forEach((n, i) => { params[n] = decodificar(achou[i + 1]); });
            melhor = { regra: r, params };
        }
    }
    return melhor;
}

// Permissoes que so aparecem em rota com alvo: pedido delas TEM que dizer o alvo
// (pedido sem alvo nessas valeria para qualquer cliente/ONU).
const permsDaRegra = (r) => (typeof r.perm === 'function' ? r.perm.possiveis || [] : [].concat(r.perm));
const COM_ALVO = new Set();
const SEM_ALVO = new Set();
for (const r of REGRAS) for (const p of permsDaRegra(r)) (r.alvo ? COM_ALVO : SEM_ALVO).add(p);
const alvoObrigatorio = (perm) => COM_ALVO.has(perm) && !SEM_ALVO.has(perm);

module.exports = { TABELA, REGRAS, casarRota, diasRetroativos, diasDoCiclo, dataDaPromessa, alvoObrigatorio, DIAS_MAX, PUBLICA, AUTENTICADO };
