// services/bloqueioService.js
// =====================================================
// Bloqueio de verdade (plano .specs/planos/bloqueio-de-verdade.md, fatia 1).
//
// Bloquear = trocar a senha PPPoE no SGP por uma aleatoria e derrubar a sessao:
// o roteador do cliente tenta reconectar com a senha antiga e nao entra.
// Desbloquear = devolver a senha original e derrubar de novo: o roteador
// reconecta sozinho. Nada aqui suspende/cancela o contrato no SGP (fora de escopo).
//
// Estado em `bloqueios/{contratoId}` (o id do contrato do SGP, o da ficha):
//   (sem doc) | liberado -> bloqueando -> bloqueado -> desbloqueando -> liberado
//   falhou   = troca de senha nao confirmada (guarda a cifrada; caminho: desbloquear)
//   conferir = a senha do SGP nao e a nossa nem a original (alguem mexeu, ou o SGP
//              normalizou): guarda a cifrada e espera o dono — "desbloquear de novo"
//              ou "descartar senha guardada" (acao explicita, auditada)
// A cifrada SO sai do banco depois da original confirmada no SGP, ou no descarte.
//
// Cada escrita sobe `seq` e so passa quem tem a `op` em andamento (transacao):
// o estado so anda pra frente e um clique repetido nao chama o SGP de novo.
// Os timers reivindicam com o `seq` que leram (mudou no meio = pula).
//
// Flags: BLOQUEIO_REAL_ENABLED e BLOQUEIO_SO_LOGINS travam SO o bloquear
// (botao e rebloqueio da promessa). Desbloquear precisa so da chave e do SGP:
// nenhuma flag pode deixar um cliente preso sem saida.
// NENHUMA senha sai em resposta, log, auditoria ou erro.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const sgpRede = require('./sgpRede');
const auditoria = require('./auditoria');
const { normalizarDataPromessa } = require('./promessaService');
const { getCicloStatusParaCliente } = require('./statusService');

const COLECAO = 'bloqueios';
const ESTADOS_TRAVA = ['bloqueando', 'desbloqueando'];
const ESTADOS_ATIVOS = ['bloqueando', 'bloqueado', 'desbloqueando', 'falhou', 'conferir'];
const TRAVA_VELHA_MS = 10 * 60 * 1000;   // op parada ha mais que isso pode ser retomada pela mesma acao
const num = (v, padrao) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : padrao);
const confirmarAteMs = () => num(process.env.BLOQUEIO_CONFIRMAR_ATE_MS, 60 * 1000);
const confirmarCadaMs = () => num(process.env.BLOQUEIO_CONFIRMAR_CADA_MS, 10 * 1000);
const promessaMaxDias = () => num(process.env.BLOQUEIO_PROMESSA_MAX_DIAS, 30);
const SISTEMA = Object.freeze({ id: 'sistema', nome: 'sistema' });
// `promessa_pendente` = { ate, em }: promessa que ainda nao conseguiu liberar. O
// booleano ao lado existe so para a rotina achar os docs com um `where` simples.
const pp = (v) => ({ promessa_pendente: v || null, promessa_pendente_ativa: Boolean(v) });

// Dependencias trocaveis no teste (relogio, espera, aviso ao dono).
const padrao = {
    agora: () => Date.now(),
    espera: (ms) => new Promise((r) => setTimeout(r, ms)),
    avisar: (evento, texto) => require('./avisoDono').avisar(evento, texto),
};
let dep = { ...padrao };
let segundoPlano = Promise.resolve();
function _usar(novo = {}) { dep = { ...padrao, ...novo }; emVoo.clear(); avisados.clear(); segundoPlano = Promise.resolve(); }
/** Teste: espera o trabalho de segundo plano (desbloqueio da promessa) terminar. */
const _aguardarSegundoPlano = () => segundoPlano;

const agoraIso = () => new Date(dep.agora()).toISOString();
const diaBrt = (ms) => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);
const hojeBrt = () => diaBrt(dep.agora());
const horaBrt = () => new Date(dep.agora() - 3 * 3600000).getUTCHours();
const minusculo = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const somarDias = (dia, n) => new Date(Date.parse(`${dia}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ─────────────────────────────────────────────────────
// Flags e pre-condicoes
// ─────────────────────────────────────────────────────

const ligadoPorFlag = () => process.env.BLOQUEIO_REAL_ENABLED === 'true';

/** Lista de logins liberados para BLOQUEAR (vazia = todos). */
function soLogins() {
    return String(process.env.BLOQUEIO_SO_LOGINS || '').split(',').map(minusculo).filter(Boolean);
}
function loginPermitido(login) {
    const lista = soLogins();
    return !lista.length || lista.includes(minusculo(login));
}

/** A chave de 32 bytes (64 hex ou base64). null = ausente/invalida. */
function chave() {
    const bruta = String(process.env.BLOQUEIO_CHAVE || '').trim();
    if (!bruta) return null;
    let buf = null;
    if (/^[0-9a-fA-F]{64}$/.test(bruta)) buf = Buffer.from(bruta, 'hex');
    else {
        try { buf = Buffer.from(bruta, 'base64'); } catch (_) { buf = null; }
    }
    return buf && buf.length === 32 ? buf : null;
}

/** Desbloquear: so precisa da chave e do SGP. { ok, motivo }. */
function podeDesbloquear() {
    if (!chave()) return { ok: false, motivo: 'sem_chave' };
    if (!require('./sgpService').sgpAtivo()) return { ok: false, motivo: 'sgp_desligado' };
    return { ok: true, motivo: null };
}

/** Bloquear: flag + chave + SGP. { ligado, motivo }. */
function situacao() {
    if (!ligadoPorFlag()) return { ligado: false, motivo: 'flag_desligada' };
    const d = podeDesbloquear();
    return d.ok ? { ligado: true, motivo: null } : { ligado: false, motivo: d.motivo };
}

// ─────────────────────────────────────────────────────
// Cifra
// ─────────────────────────────────────────────────────

/** 'v1:iv:tag:dado' (base64). O contrato entra como AAD: a cifra de um nao abre no outro. */
function cifrar(texto, contratoId) {
    const k = chave();
    if (!k) throw new Error('BLOQUEIO_CHAVE ausente');
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', k, iv, { authTagLength: 16 });
    c.setAAD(Buffer.from(String(contratoId)));
    const dado = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), dado.toString('base64')].join(':');
}

/** Texto, ou null se nao abrir (chave trocada, doc mexido). Nunca lanca com o conteudo. */
function decifrar(cifrado, contratoId) {
    try {
        const k = chave();
        const [v, iv, tag, dado] = String(cifrado || '').split(':');
        if (!k || v !== 'v1' || !iv || !tag || dado === undefined) return null;
        const t = Buffer.from(tag, 'base64');
        if (t.length !== 16) return null;
        const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'), { authTagLength: 16 });
        d.setAAD(Buffer.from(String(contratoId)));
        d.setAuthTag(t);
        return Buffer.concat([d.update(Buffer.from(dado, 'base64')), d.final()]).toString('utf8');
    } catch (_) {
        return null;
    }
}

// O SGP pode guardar a senha com espaco nas pontas ou mudar a caixa: compara
// normalizado. A senha aleatoria ja nasce minuscula e alfanumerica.
const normal = (s) => String(s ?? '').trim();
const igual = (a, b) => typeof a === 'string' && typeof b === 'string' && normal(a) === normal(b);

/** Impressao da senha NOSSA (aleatoria): compara sem guardar a senha. */
function impressao(senha, contratoId) {
    const k = chave();
    if (!k || typeof senha !== 'string') return null;
    return crypto.createHmac('sha256', k).update(`bloqueio|${contratoId}|${normal(senha).toLowerCase()}`).digest('hex');
}

/** 12 letras minusculas/numeros: o formato mais comum de senha PPPoE, sem caractere que um SGP normalize. */
function senhaAleatoria() {
    const alfabeto = 'abcdefghjkmnpqrstuvwxyz23456789';
    let s = '';
    for (const b of crypto.randomBytes(12)) s += alfabeto[b % alfabeto.length];
    return s;
}

// ─────────────────────────────────────────────────────
// Documento
// ─────────────────────────────────────────────────────

const ref = (db, contratoId) => db.collection(COLECAO).doc(String(contratoId));

/** O que pode sair do doc para a tela. Lista fechada: nada de senha nem impressao. */
function publico(d) {
    if (!d) return null;
    return {
        contrato_id: d.contrato_id ?? null,
        login: d.login ?? null,
        nome: d.nome ?? null,
        estado: d.estado ?? null,
        bloqueado_em: d.bloqueado_em ?? null,
        bloqueado_por: d.bloqueado_por ?? null,
        motivo: d.motivo ?? null,
        origem: d.origem ?? null,
        queda_confirmada: d.queda_confirmada ?? null,
        promessa_ate: d.promessa_ate ?? null,
        aguarda_promessa: Boolean(d.aguarda_promessa),
        liberado_em: d.liberado_em ?? null,
        liberado_por: d.liberado_por ?? null,
        liberado_motivo: d.liberado_motivo ?? null,
        senha_guardada: Boolean(d.senha_original),
        alerta: d.alerta ?? null,
        ultimo_erro: d.ultimo_erro ?? null,
        atualizado_em: d.atualizado_em ?? null,
    };
}

async function ler(db, contratoId) {
    const d = await ref(db, contratoId).get();
    return d.exists ? d.data() || null : null;
}

class Recusa extends Error {
    constructor(status, codigo, erro, extra = {}) {
        super(erro);
        this.status = status;
        this.codigo = codigo;
        this.extra = extra;
    }
}

const EM_ANDAMENTO = 'Ja existe um bloqueio/desbloqueio em andamento neste contrato';

/**
 * Pega a vez (transacao). `tipo` 'bloquear' | 'desbloquear'. Devolve
 * { op, doc } para seguir, ou { jaEstava: doc } quando nao ha nada a fazer.
 * `esperadoSeq` (timers): o doc tem que estar como foi lido.
 */
async function reivindicar(db, contratoId, tipo, { por = null, campos = {}, login = null, esperadoSeq } = {}) {
    const r = ref(db, contratoId);
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(r);
        const d = snap.exists ? snap.data() || {} : null;
        if (esperadoSeq !== undefined && (Number(d?.seq) || 0) !== Number(esperadoSeq)) {
            throw new Recusa(409, 'mudou', 'O bloqueio deste contrato mudou desde a leitura — nada foi feito.');
        }
        const estado = d?.estado || null;
        const trava = d?.op || null;
        const velha = trava && dep.agora() - Date.parse(trava.em) > TRAVA_VELHA_MS;
        if (ESTADOS_TRAVA.includes(estado)) {
            // Op parada (processo caiu no meio): so a MESMA acao retoma.
            const mesma = (estado === 'bloqueando' && tipo === 'bloquear') || (estado === 'desbloqueando' && tipo === 'desbloquear');
            if (!velha || !mesma) throw new Recusa(409, 'em_andamento', EM_ANDAMENTO, { estado: publico(d) });
        }
        if (tipo === 'bloquear') {
            const outro = d?.login && login && minusculo(d.login) !== minusculo(login);
            if (['bloqueado', 'falhou', 'conferir', 'bloqueando'].includes(estado) && outro) {
                throw new Recusa(409, 'outro_login_bloqueado', `Este contrato ja tem o login ${d.login} bloqueado. Desbloqueie antes.`, { estado: publico(d) });
            }
            if (estado === 'bloqueado') return { jaEstava: d };
            if (estado === 'conferir') throw new Recusa(409, 'conferir', 'A senha deste cliente precisa ser conferida antes (veja o alerta na ficha).', { estado: publico(d) });
        }
        if (tipo === 'desbloquear') {
            if (!d || estado === 'liberado') return { jaEstava: d };
            if (!d.senha_original && !ESTADOS_TRAVA.includes(estado)) return { jaEstava: d };
        }
        // Retomada de op parada: guarda quando a op ORIGINAL comecou (a promessa
        // que chegou durante ela continua valendo na retomada).
        const agora = agoraIso();
        const origemEm = ESTADOS_TRAVA.includes(estado) && trava ? (trava.origem_em || trava.em || agora) : agora;
        const op = { id: crypto.randomUUID(), tipo, em: agora, origem_em: origemEm, por };
        const novo = {
            ...(d || {}),
            ...campos,
            contrato_id: String(contratoId),
            estado: tipo === 'bloquear' ? 'bloqueando' : 'desbloqueando',
            estado_antes: ESTADOS_TRAVA.includes(estado) ? (d.estado_antes ?? null) : estado,
            op,
            seq: (Number(d?.seq) || 0) + 1,
            ultimo_erro: null,
            atualizado_em: op.em,
        };
        tx.set(r, novo);
        return { op, doc: novo };
    });
}

/** Grava `mudanca` (objeto ou fn(doc) -> objeto) so se a op ainda e a nossa. Sobe seq. */
async function gravarSeDono(db, contratoId, opId, mudanca) {
    const r = ref(db, contratoId);
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(r);
        const d = snap.exists ? snap.data() || {} : null;
        if (!d || d.op?.id !== opId) throw new Error('bloqueio: a vez foi perdida (outra op assumiu o contrato)');
        const m = typeof mudanca === 'function' ? mudanca(d) : mudanca;
        const novo = { ...d, ...m, seq: (Number(d.seq) || 0) + 1, atualizado_em: agoraIso() };
        tx.set(r, novo);
        return novo;
    });
}

/** Passo na auditoria (so acrescenta). Nunca com senha nem texto cru do SGP. */
async function passo(db, contratoId, acao, extra = {}) {
    try {
        await auditoria.registrar(db, {
            fase: 'passo', acao: `bloqueio.${acao}`, alvo: { contrato_id: String(contratoId), login: extra.login ?? null },
            usuario_id: extra.usuario_id ?? null, nome: extra.por ?? null, resultado: extra.resultado ?? 'ok',
            motivo: extra.motivo ?? null, depois: extra.depois ?? null,
        });
    } catch (e) {
        console.error(`⚠️ BLOQUEIO: auditoria do passo ${acao} falhou:`, e?.message || e);
    }
}

// Falha que passa sozinha (vale tentar de novo); o resto precisa do dono.
const TRANSITORIOS = ['sgp_indisponivel', 'senha_indisponivel', 'em_andamento', 'mudou', 'desbloqueio_indisponivel'];

// Aviso ao dono com trava por (evento, contrato): o mesmo alerta nao se repete
// dentro da janela (padrao 6 h). Sem `chave`, sai sempre (ex.: lista do dia).
const JANELA_AVISO_MS = () => num(process.env.BLOQUEIO_AVISO_JANELA_MS, 6 * 3600 * 1000);
const avisados = new Map();   // `${evento}|${chave}` -> ms
function avisarDono(evento, texto, chave = null) {
    if (chave !== null && chave !== undefined) {
        const k = `${evento}|${chave}`;
        const ultimo = avisados.get(k);
        if (ultimo !== undefined && dep.agora() - ultimo < JANELA_AVISO_MS()) return;
        avisados.set(k, dep.agora());
    }
    Promise.resolve().then(() => dep.avisar(evento, texto)).catch((e) => console.error('⚠️ BLOQUEIO (aviso ao dono):', e?.message || e));
}

// ─────────────────────────────────────────────────────
// Cobranca (doc de `clientes`, so dos cobrados pelo painel)
// ─────────────────────────────────────────────────────

/** id do doc de cobranca ligado ao contrato (cad_contratos.cobranca_cliente_id), ou null. */
async function cobrancaDoContrato(db, contratoId) {
    try {
        const d = await db.collection('cad_contratos').doc(String(contratoId)).get();
        const id = d.exists ? d.data()?.cobranca_cliente_id : null;
        return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(id) ? id : null;
    } catch (_) {
        return null;
    }
}

/**
 * Espelha 'bloqueado' no doc de cobranca. So mexe em pendente/promessa/isento:
 * bloqueado/cancelado ja estao fora do ciclo, e 'pago' e baixa que nao se apaga.
 */
async function espelharBloqueio(db, cobId, contratoId, { em, motivo }) {
    if (!cobId) return { mudou: false };
    const r = db.collection('clientes').doc(cobId);
    return db.runTransaction(async (tx) => {
        const s = await tx.get(r);
        if (!s.exists) return { mudou: false };
        const cob = s.data() || {};
        if (['bloqueado', 'cancelado', 'pago'].includes(cob.status)) return { mudou: false, status: cob.status };
        tx.update(r, {
            status: 'bloqueado', status_antes_bloqueio: cob.status || 'pendente', bloqueado_em: em,
            motivo_bloqueio: motivo || 'Bloqueio de conexao pelo painel',
            bloqueio_rede: { contrato_id: String(contratoId), em }, atualizado_em: em,
        });
        return { mudou: true, antes: cob.status || 'pendente' };
    });
}

/** Desfaz o espelho — so o bloqueio que NOS escrevemos (carimbo confere). */
async function espelharLiberacao(db, cobId, contratoId, { em, motivo }) {
    if (!cobId) return { mudou: false };
    const r = db.collection('clientes').doc(cobId);
    return db.runTransaction(async (tx) => {
        const s = await tx.get(r);
        if (!s.exists) return { mudou: false };
        const cob = s.data() || {};
        const nosso = cob.bloqueio_rede && String(cob.bloqueio_rede.contrato_id) === String(contratoId) && cob.bloqueio_rede.em === cob.bloqueado_em;
        if (cob.status !== 'bloqueado' || !nosso) {
            if (cob.bloqueio_rede) tx.update(r, { bloqueio_rede: null, atualizado_em: em });
            return { mudou: false, status: cob.status };
        }
        let status = cob.status_antes_bloqueio || 'pendente';
        if (motivo === 'pagou') status = 'pago';
        else if (motivo === 'promessa') status = 'promessa';
        if (!['pago', 'pendente', 'isento', 'promessa'].includes(status)) status = 'pendente';
        tx.update(r, {
            status, status_antes_bloqueio: null, bloqueado_em: null, motivo_bloqueio: null,
            bloqueio_rede: null, desbloqueado_em: em, atualizado_em: em,
        });
        return { mudou: true, status };
    });
}

// ─────────────────────────────────────────────────────
// Leituras ao vivo
// ─────────────────────────────────────────────────────

const ERROS_SGP = {
    sgp_desligado: [503, 'Integracao com o SGP desligada'],
    servico_nao_encontrado: [404, 'O SGP nao tem este login entre os servicos deste contrato'],
    servico_ambiguo: [409, 'Este login aparece em mais de um servico ativo do contrato no SGP — resolva no SGP antes'],
    contrato_invalido: [404, 'Contrato invalido'],
    senha_indisponivel: [502, 'O SGP nao devolveu a senha deste servico — nada foi trocado.'],
};
function recusaDoSgp(erro) {
    const [status, texto] = ERROS_SGP[erro] || [502, 'O SGP nao respondeu — nada foi trocado. Tente em alguns minutos.'];
    return new Recusa(status, erro || 'sgp_indisponivel', texto);
}

/** Le a senha ao vivo (com ate duas novas tentativas se o SGP falhar). */
async function lerSenha(contratoId, login, tentativas = 3) {
    let ultimo = null;
    for (let i = 0; i < tentativas; i++) {
        const r = await sgpRede.servicoAoVivo(contratoId, login, { comSenha: true });
        if (!r.erro && typeof r.senha === 'string' && r.senha) return r;
        ultimo = r;
        if (r.erro && r.erro !== 'sgp_indisponivel') break;
        if (i < tentativas - 1) await dep.espera(Math.min(confirmarCadaMs(), 2000));
    }
    if (ultimo && !ultimo.erro) return { erro: 'senha_indisponivel' };
    return ultimo || { erro: 'sgp_indisponivel' };
}

/** Espera o login sumir das sessoes. true = caiu; false = continua; null = RADIUS mudo. */
async function conferirQueda(login) {
    // Teto por relogio E por contagem: relogio parado (teste) nao vira laco eterno.
    const limite = dep.agora() + confirmarAteMs();
    const maxLeituras = Math.max(1, Math.ceil(confirmarAteMs() / Math.max(confirmarCadaMs(), 1)));
    let ultima = null;
    for (let i = 0; i < maxLeituras; i++) {
        await dep.espera(confirmarCadaMs());
        const s = await sgpRede.sessaoDoLogin(login);
        if (!s?.erro) {
            ultima = !s.online;
            if (ultima) return true;
        }
        if (dep.agora() >= limite) break;
    }
    return ultima;
}

// ─────────────────────────────────────────────────────
// Uma acao por contrato no processo
// ─────────────────────────────────────────────────────

const emVoo = new Map();   // `${contratoId}` -> { tipo, promessa }

function umaVez(contratoId, tipo, fn) {
    const k = String(contratoId);
    const atual = emVoo.get(k);
    if (atual) {
        if (atual.tipo === tipo) return atual.promessa;
        return Promise.reject(new Recusa(409, 'em_andamento', EM_ANDAMENTO));
    }
    const promessa = Promise.resolve().then(fn).finally(() => emVoo.delete(k));
    emVoo.set(k, { tipo, promessa });
    return promessa;
}

// ─────────────────────────────────────────────────────
// Bloquear
// ─────────────────────────────────────────────────────

/**
 * Bloqueia o login do contrato. `quem` = { id, nome } (timer: 'sistema').
 * `esperadoSeq` so nos timers. Devolve { ok, estado, ja_estava?, aviso? }; lanca Recusa.
 * Promessa que chegou enquanto bloqueava (`promessa_pendente`) desbloqueia logo depois.
 */
function bloquear(db, { contratoId, login, nome = null, motivo = null, origem = 'painel', quem = {}, esperadoSeq } = {}) {
    const s = situacao();
    if (!s.ligado) return Promise.reject(new Recusa(503, 'bloqueio_desligado', 'O bloqueio de conexao esta desligado neste servidor', { motivo: s.motivo }));
    if (!loginPermitido(login)) return Promise.reject(new Recusa(403, 'login_fora_do_teste', 'Por enquanto o bloqueio so vale para o PPPoE de teste (BLOQUEIO_SO_LOGINS)'));
    return umaVez(contratoId, 'bloquear', () => executarBloqueio(db, { contratoId, login, nome, motivo, origem, quem, esperadoSeq }))
        .then(async (r) => {
            const pend = r?.promessa_pendente || null;
            delete r?.promessa_pendente;
            if (!pend) return r;
            try {
                const d = await desbloquear(db, { contratoId, motivo: 'promessa', promessaAte: pend, quem: SISTEMA });
                return { ...d, aviso: 'Uma promessa chegou durante o bloqueio: o cliente foi liberado em seguida.' };
            } catch (e) {
                console.error(`⚠️ BLOQUEIO: desbloqueio da promessa pendente (${contratoId}) falhou:`, e?.codigo || e?.message);
                await guardarPromessaPendente(db, contratoId, pend);
                avisarDono('bloqueio_promessa_falhou', `⚠️ *Promessa registrada, conexao NAO liberada*: contrato ${contratoId} (${e?.codigo || 'erro'}). A promessa chegou durante o bloqueio; ${TRANSITORIOS.includes(e?.codigo) ? 'tento de novo a cada 15 min.' : 'libere pela ficha.'}`, contratoId);
                return { ...r, aviso: 'Uma promessa chegou durante o bloqueio, mas a liberacao falhou. O dono foi avisado.' };
            }
        });
}

async function executarBloqueio(db, { contratoId, login, nome, motivo, origem, quem, esperadoSeq }) {
    const por = quem.nome || quem.id || 'painel';
    const cobId = await cobrancaDoContrato(db, contratoId);
    const vez = await reivindicar(db, contratoId, 'bloquear', {
        por, login, esperadoSeq,
        campos: { login, nome: nome ?? null, cobranca_cliente_id: cobId },
    });
    if (vez.jaEstava) return { ok: true, ja_estava: true, estado: publico(vez.jaEstava) };
    const { op } = vez;
    const ctx = { login, por, usuario_id: quem.id ?? null };
    const tinhaCifrada = Boolean(vez.doc.senha_original);
    // Promessa que chegou DURANTE esta op (gravada depois de op.em) vale; velha, nao.
    const pendenteDaOp = (d) => (d.promessa_pendente?.ate && String(d.promessa_pendente.em || '') >= String(op.origem_em || op.em) ? d.promessa_pendente : null);

    // Nada foi trocado no SGP e nao havia cifrada: volta para o estado de antes.
    const desistir = async (recusa) => {
        await gravarSeDono(db, contratoId, op.id, (d) => {
            const volta = ['bloqueado', 'falhou', 'conferir'].includes(vez.doc.estado_antes) ? vez.doc.estado_antes : 'liberado';
            const pend = pendenteDaOp(d);
            const valida = pend && pend.ate >= hojeBrt() ? pend : null;
            if (volta !== 'liberado') return { estado: volta, op: null, ultimo_erro: recusa.codigo, ...pp(valida) };
            // Voltou a liberado: a promessa que chegou no meio vira o prazo (rebloqueio em X+1).
            return {
                estado: 'liberado', op: null, ultimo_erro: recusa.codigo, ...pp(null),
                ...(valida ? { promessa_ate: valida.ate, aguarda_promessa: true } : {}),
            };
        }).catch((e) => console.error('⚠️ BLOQUEIO: falhou soltando a vez:', e?.message || e));
        await passo(db, contratoId, 'bloquear_desistiu', { ...ctx, resultado: 'erro', motivo: recusa.codigo });
        throw recusa;
    };
    // Algo pode ter mudado no SGP: a cifrada fica, estado 'falhou', dono avisado.
    const manter = async (recusa, alerta, avisar = true) => {
        // A promessa desta op continua valendo: a rotina de 15 min tenta liberar.
        await gravarSeDono(db, contratoId, op.id, (d) => ({ estado: 'falhou', op: null, ultimo_erro: recusa.codigo, alerta, ...pp(pendenteDaOp(d)) }))
            .catch((e) => console.error('⚠️ BLOQUEIO: falhou soltando a vez:', e?.message || e));
        await passo(db, contratoId, 'bloquear_incerto', { ...ctx, resultado: 'erro', motivo: recusa.codigo });
        if (avisar) avisarDono('bloqueio_incerto', `⚠️ *Bloqueio*: contrato ${contratoId}, login ${login} — ${alerta}`, contratoId);
        throw recusa;
    };

    // 1. Senha atual, ao vivo.
    const lida = await lerSenha(contratoId, login);
    if (lida.erro) {
        const r = recusaDoSgp(lida.erro);
        return tinhaCifrada ? manter(r, 'Bloqueio interrompido: a senha original continua guardada. Use Desbloquear ou tente de novo.', false) : desistir(r);
    }
    const servicoId = lida.servico?.id;
    if (!servicoId) {
        const r = new Recusa(502, 'servico_sem_id', 'O SGP nao devolveu o id do servico — nada foi trocado.');
        return tinhaCifrada ? manter(r, 'Bloqueio interrompido: a senha original continua guardada.', false) : desistir(r);
    }
    const ehNossa = (s) => Boolean(vez.doc.senha_nossa_hash) && impressao(s, contratoId) === vez.doc.senha_nossa_hash;

    if (!ehNossa(lida.senha)) {
        // Retomada com cifrada ja guardada: a guardada e a original e NUNCA se
        // sobrescreve. A senha do SGP tem que ser ela; senao, conferir e parar.
        let original = lida.senha;
        if (tinhaCifrada) {
            const guardada = decifrar(vez.doc.senha_original, contratoId);
            if (guardada === null) return manter(new Recusa(500, 'senha_guardada_ilegivel', 'Nao consegui abrir a senha original guardada. O dono foi avisado.'), 'Nao consegui abrir a senha original guardada (BLOQUEIO_CHAVE trocada?).');
            if (!igual(lida.senha, guardada)) {
                const alerta = 'Ao retomar o bloqueio, a senha no SGP nao era a original guardada nem a do painel. Nada foi trocado e a original continua guardada. Confira no SGP.';
                await gravarSeDono(db, contratoId, op.id, (dd) => ({ estado: 'conferir', op: null, ultimo_erro: 'senha_mudou_fora', alerta, ...pp(pendenteDaOp(dd)) }));
                await passo(db, contratoId, 'bloquear_conferir', { ...ctx, resultado: 'erro', motivo: 'senha_mudou_fora' });
                avisarDono('bloqueio_senha_mudou', `⚠️ *Bloqueio*: contrato ${contratoId}, login ${login} — ${alerta}`, contratoId);
                throw new Recusa(409, 'conferir', alerta);
            }
            original = guardada;
        }
        const nova = senhaAleatoria();
        const hashNova = impressao(nova, contratoId);
        // 2. Guarda a original cifrada ANTES de mexer no SGP (so se ainda nao havia).
        await gravarSeDono(db, contratoId, op.id, {
            ...(tinhaCifrada ? {} : { senha_original: cifrar(original, contratoId) }),
            senha_nossa_hash: hashNova, servico_id: String(servicoId),
        });
        await passo(db, contratoId, 'senha_guardada', ctx);
        // 3. Troca no SGP. Quem prova e a leitura de volta, nunca o HTTP.
        const resp = await sgpRede.alterarSenhaServico(servicoId, nova);
        await passo(db, contratoId, 'senha_trocada_enviado', { ...ctx, depois: { http: resp?.http ?? null } });
        const pegou = (r) => !r.erro && impressao(r.senha, contratoId) === hashNova;
        let volta = await lerSenha(contratoId, login);
        if (!pegou(volta) && !volta.erro && igual(volta.senha, original)) {
            // Uma leitura so nao decide: rele antes de concluir que o SGP recusou.
            await dep.espera(Math.min(confirmarCadaMs(), 3000));
            volta = await lerSenha(contratoId, login);
        }
        if (!pegou(volta)) {
            const recusou = !volta.erro && igual(volta.senha, original);
            return manter(
                recusou
                    ? new Recusa(502, 'sgp_recusou', `O SGP nao trocou a senha${resp?.http ? ` (HTTP ${resp.http})` : ''} — o cliente continua conectado.`, { http: resp?.http ?? null })
                    : new Recusa(502, 'nao_confirmado', 'O SGP nao confirmou a troca de senha. Nada foi reenviado — confira antes de tentar de novo.'),
                recusou
                    ? 'O SGP nao trocou a senha: o cliente continua conectado. A original segue guardada; Desbloquear limpa o registro.'
                    : 'Troquei a senha no SGP mas a leitura de volta nao confirmou. A original esta guardada (cifrada): use Desbloquear ou confira no SGP.',
            );
        }
    }

    // 4. Derruba a sessao (o roteador tenta voltar com a senha antiga e nao entra).
    const d = await sgpRede.derrubarSessao(login);
    await passo(db, contratoId, 'sessao_derrubada_enviado', { ...ctx, depois: { http: d?.http ?? null } });
    // 5. Confere que sumiu das sessoes.
    const caiu = await conferirQueda(login);
    // 6. Espelha na cobranca (so dos cobrados).
    const em = agoraIso();
    let cobranca = { mudou: false };
    try { cobranca = await espelharBloqueio(db, cobId, contratoId, { em, motivo }); }
    catch (e) { console.error('⚠️ BLOQUEIO: espelho na cobranca falhou:', e?.message || e); }

    const alerta = caiu === true ? null : (caiu === false
        ? 'A sessao continuou aberta depois do derrubar. Confira no SGP/concentrador.'
        : 'O RADIUS nao respondeu para conferir a queda.');
    let pendente = null;
    const final = await gravarSeDono(db, contratoId, op.id, (dd) => {
        pendente = pendenteDaOp(dd);
        return {
            estado: 'bloqueado', op: null, estado_antes: null,
            bloqueado_em: em, bloqueado_por: por, motivo: motivo || null, origem,
            promessa_ate: null, aguarda_promessa: false, ...pp(null),
            liberado_em: null, liberado_por: null, liberado_motivo: null,
            queda_confirmada: caiu === true, alerta, cobranca_espelhada: Boolean(cobranca.mudou),
        };
    });
    await passo(db, contratoId, 'bloqueado', { ...ctx, depois: { queda_confirmada: caiu === true, cobranca: cobranca.mudou ? 'bloqueado' : null, origem } });
    if (alerta) avisarDono('bloqueio_sem_queda', `⚠️ *Bloqueio*: contrato ${contratoId}, login ${login} — senha trocada, mas ${alerta}`, contratoId);
    return { ok: true, estado: publico(final), aviso: alerta, promessa_pendente: pendente?.ate || null };
}

// ─────────────────────────────────────────────────────
// Desbloquear
// ─────────────────────────────────────────────────────

/**
 * Desbloqueia. `motivo`: 'manual' | 'promessa' | 'pagou'. `promessaAte` (AAAA-MM-DD)
 * so com promessa, ja validada. So precisa da chave e do SGP (nenhuma flag trava).
 * Devolve { ok, estado, ja_estava? }. Lanca Recusa (409 'conferir' quando a senha
 * do SGP nao e a nossa nem a original: nada e sobrescrito, a cifrada fica).
 */
function desbloquear(db, { contratoId, motivo = 'manual', promessaAte = null, quem = {}, esperadoSeq } = {}) {
    const s = podeDesbloquear();
    if (!s.ok) return Promise.reject(new Recusa(503, 'desbloqueio_indisponivel', 'Nao da para desbloquear agora (chave ou SGP indisponivel)', { motivo: s.motivo }));
    return umaVez(contratoId, 'desbloquear', () => executarDesbloqueio(db, { contratoId, motivo, promessaAte, quem, esperadoSeq }));
}

async function executarDesbloqueio(db, { contratoId, motivo, promessaAte, quem, esperadoSeq }) {
    const por = quem.nome || quem.id || 'painel';
    const vez = await reivindicar(db, contratoId, 'desbloquear', { por, esperadoSeq });
    if (vez.jaEstava) return { ok: true, ja_estava: true, estado: publico(vez.jaEstava) };
    const { op, doc } = vez;
    const login = doc.login;
    const ctx = { login, por, usuario_id: quem.id ?? null };
    const voltar = async (recusa, estado = null) => {
        await gravarSeDono(db, contratoId, op.id, { estado: estado || doc.estado_antes || 'bloqueado', op: null, ultimo_erro: recusa.codigo })
            .catch((e) => console.error('⚠️ BLOQUEIO: falhou soltando a vez:', e?.message || e));
        await passo(db, contratoId, 'desbloquear_desistiu', { ...ctx, resultado: 'erro', motivo: recusa.codigo });
        throw recusa;
    };

    const original = decifrar(doc.senha_original, contratoId);
    if (original === null) {
        avisarDono('bloqueio_chave', `⚠️ *Desbloqueio*: contrato ${contratoId}, login ${login} — nao consegui abrir a senha guardada (BLOQUEIO_CHAVE trocada?). Libere pelo SGP.`, contratoId);
        return voltar(new Recusa(500, 'senha_guardada_ilegivel', 'Nao consegui abrir a senha original guardada. O dono foi avisado.'));
    }

    // 1. Senha de agora no SGP.
    const lida = await lerSenha(contratoId, login);
    if (lida.erro) return voltar(recusaDoSgp(lida.erro));
    const servicoId = lida.servico?.id || doc.servico_id;
    let devolveu = false;
    if (doc.senha_nossa_hash && impressao(lida.senha, contratoId) === doc.senha_nossa_hash) {
        // 2. Devolve a original e confere.
        const resp = await sgpRede.alterarSenhaServico(servicoId, original);
        await passo(db, contratoId, 'senha_devolvida_enviado', { ...ctx, depois: { http: resp?.http ?? null } });
        const volta = await lerSenha(contratoId, login);
        if (volta.erro || !igual(volta.senha, original)) {
            await gravarSeDono(db, contratoId, op.id, { estado: 'falhou', op: null, ultimo_erro: 'nao_confirmado', alerta: 'Devolucao da senha nao confirmada no SGP. A original continua guardada.' });
            await passo(db, contratoId, 'desbloquear_incerto', { ...ctx, resultado: 'erro', motivo: 'nao_confirmado' });
            avisarDono('bloqueio_incerto', `⚠️ *Desbloqueio incerto*: contrato ${contratoId}, login ${login}. Mandei a senha original ao SGP mas a leitura de volta nao confirmou. A original continua guardada (cifrada): tente Desbloquear de novo ou confira no SGP.`, contratoId);
            throw new Recusa(502, 'nao_confirmado', 'O SGP nao confirmou a senha devolvida. Nada foi reenviado — confira antes de tentar de novo.');
        }
        devolveu = true;
    } else if (!igual(lida.senha, original)) {
        // Nem a nossa nem a original: alguem mudou no SGP (ou o SGP normalizou a
        // nossa). NAO sobrescreve e NAO apaga a unica copia da original.
        const alerta = 'A senha no SGP nao e a que o painel pos nem a original. Nada foi sobrescrito e a original continua guardada. Confira no SGP; depois tente Desbloquear de novo ou descarte a senha guardada.';
        await gravarSeDono(db, contratoId, op.id, { estado: 'conferir', op: null, ultimo_erro: 'senha_mudou_fora', alerta });
        await passo(db, contratoId, 'desbloquear_conferir', { ...ctx, resultado: 'erro', motivo: 'senha_mudou_fora' });
        avisarDono('bloqueio_senha_mudou', `⚠️ *Desbloqueio*: contrato ${contratoId}, login ${login} — ${alerta}`, contratoId);
        throw new Recusa(409, 'conferir', alerta);
    }
    // (senha ja e a original: retomada de uma op que caiu depois de devolver)

    // 3. Derruba para o roteador reconectar ja com a senha certa.
    if (devolveu) {
        const d = await sgpRede.derrubarSessao(login);
        await passo(db, contratoId, 'sessao_derrubada_enviado', { ...ctx, depois: { http: d?.http ?? null } });
    }
    const em = agoraIso();
    let cobranca = { mudou: false };
    try { cobranca = await espelharLiberacao(db, doc.cobranca_cliente_id, contratoId, { em, motivo }); }
    catch (e) { console.error('⚠️ BLOQUEIO: espelho na cobranca falhou:', e?.message || e); }
    // 4. Liberado; a cifrada e a impressao saem do banco (original confirmada no SGP).
    const final = await gravarSeDono(db, contratoId, op.id, (d) => {
        const ate = motivo === 'promessa' ? promessaAte : (d.promessa_pendente?.ate || null);
        return {
            estado: 'liberado', op: null, estado_antes: null,
            senha_original: null, senha_nossa_hash: null,
            liberado_em: em, liberado_por: por, liberado_motivo: ate && motivo !== 'promessa' ? 'promessa' : motivo,
            promessa_ate: ate, aguarda_promessa: Boolean(ate), ...pp(null), alerta: null,
        };
    });
    await passo(db, contratoId, 'liberado', { ...ctx, depois: { motivo, promessa_ate: final.promessa_ate, devolveu, cobranca: cobranca.status ?? null } });
    return { ok: true, estado: publico(final) };
}

/**
 * Descartar a senha guardada (acao explicita do dono, so em 'conferir'/'falhou'):
 * o painel para de tentar devolver a original. Auditado.
 */
async function descartarSenha(db, { contratoId, motivo = null, quem = {} }) {
    const por = quem.nome || quem.id || 'painel';
    const r = ref(db, contratoId);
    const final = await db.runTransaction(async (tx) => {
        const s = await tx.get(r);
        const d = s.exists ? s.data() || {} : null;
        if (!d || !['conferir', 'falhou'].includes(d.estado) || d.op) {
            throw new Recusa(409, 'nada_a_descartar', 'So da para descartar a senha guardada de um bloqueio em conferencia ou com falha.', { estado: publico(d) });
        }
        const em = agoraIso();
        const novo = {
            ...d, estado: 'liberado', senha_original: null, senha_nossa_hash: null, alerta: null, ultimo_erro: null,
            liberado_em: em, liberado_por: por, liberado_motivo: 'descartado', promessa_ate: null, aguarda_promessa: false,
            ...pp(null), seq: (Number(d.seq) || 0) + 1, atualizado_em: em,
        };
        tx.set(r, novo);
        return novo;
    });
    try { await espelharLiberacao(db, final.cobranca_cliente_id, contratoId, { em: final.atualizado_em, motivo: 'manual' }); }
    catch (e) { console.error('⚠️ BLOQUEIO: espelho na cobranca falhou:', e?.message || e); }
    await passo(db, contratoId, 'senha_descartada', { login: final.login, por, usuario_id: quem.id ?? null, motivo });
    return { ok: true, estado: publico(final) };
}

// ─────────────────────────────────────────────────────
// Pagou? (painel ou SGP) — so pagamento registrado DEPOIS do bloqueio
// ─────────────────────────────────────────────────────

async function cpfDoContrato(db, contratoId) {
    const copia = await sgpRede.contratoDaCopia(db, contratoId);
    if (!copia?.clienteId) return null;
    const c = await db.collection('sgp_clientes').doc(String(copia.clienteId)).get();
    return c.exists ? (c.data()?.cpfcnpj || null) : null;
}

const CICLO_FECHADO = ['pago', 'isento'];

/**
 * { pago: true|false|null, via }. null = alguma leitura falhou: quem chama PULA o
 * contrato (nunca conclui "nao pagou" nem "pagou" no escuro).
 *
 * Cliente da cobranca do painel (~70): o PAINEL e a verdade (decisao do dono).
 *   Pago = houve baixa com `pago_em` depois de `bloqueado_em` E nao sobra ciclo
 *   vencido em aberto ate o ciclo de STATUS atual (o do dia 30 so conta o mes ja
 *   vencido). O SGP nao veta; se ele mostrar titulo vencido, o dono e avisado UMA
 *   vez para conferir.
 * Fora da cobranca do painel: SGP sem titulo vencido E algum pagamento do contrato
 *   no dia do bloqueio ou depois.
 */
async function pagou(db, doc) {
    const desde = doc.bloqueado_em;
    if (!desde) return { pago: null };
    try {
        if (doc.cobranca_cliente_id) {
            const cliRef = db.collection('clientes').doc(doc.cobranca_cliente_id);
            const hist = cliRef.collection('historico_pagamentos');
            const depois = await hist.where('pago_em', '>', desde).limit(10).get();
            if (!depois.docs.some((h) => h.data()?.status === 'pago')) return { pago: false };
            const cob = (await cliRef.get()).data() || {};
            const atual = getCicloStatusParaCliente(cob, new Date(dep.agora()));
            const chaveAtual = atual.anoRef * 12 + atual.mesRef;
            const docAtual = await hist.doc(atual.docId).get();
            if (!docAtual.exists || !CICLO_FECHADO.includes(docAtual.data()?.status)) return { pago: false };
            const pend = await hist.where('status', '==', 'pendente').limit(24).get();
            const vencidoAberto = pend.docs.some((h) => {
                const m = /^(\d{2})-(\d{4})$/.exec(h.id);
                return m && (+m[2] * 12 + +m[1]) <= chaveAtual;
            });
            if (vencidoAberto) return { pago: false };
            // Painel diz pago. O SGP so serve para avisar o dono de divergencia.
            try {
                const cpf = await cpfDoContrato(db, doc.contrato_id);
                const t = cpf ? await sgpRede.titulosDoContrato(doc.contrato_id, cpf, hojeBrt()) : null;
                if (t && !t.erro && t.vencidos > 0) {
                    avisarDono('bloqueio_divergencia_sgp', `ℹ️ ${nomeDe(doc)}: o painel diz pago e foi liberado, mas o SGP ainda mostra ${t.vencidos} titulo(s) vencido(s). Confira.`, doc.contrato_id);
                }
            } catch (_) { /* so aviso */ }
            return { pago: true, via: 'painel' };
        }
        const cpf = await cpfDoContrato(db, doc.contrato_id);
        if (!cpf) return { pago: false };
        const t = await sgpRede.titulosDoContrato(doc.contrato_id, cpf, hojeBrt());
        if (t.erro) return { pago: null };   // leitura falhou (ou titulo sem contrato): pula a rodada
        if (t.vencidos > 0) return { pago: false };
        const diaBloqueio = diaBrt(Date.parse(desde));
        if (t.pagamentos.some((dia) => dia >= diaBloqueio)) return { pago: true, via: 'sgp' };
        return { pago: false };
    } catch (e) {
        console.error(`⚠️ BLOQUEIO: leitura de pagamento (${doc.contrato_id}) falhou:`, e?.message || e);
        return { pago: null };
    }
}

const nomeDe = (d) => d.nome || `contrato ${d.contrato_id}`;

/**
 * Rotina dos timers (15 min, e 09:00 BRT): libera quem pagou (so chave + SGP);
 * rebloqueia quem tinha promessa ate ONTEM (ou antes) e nao pagou — a partir das
 * 09h BRT, e so com o bloqueio ligado e o login na lista. Leitura que falha =
 * pula o contrato nesta rodada. Avisa o dono: um "pagou e foi liberado" por
 * cliente e UMA lista dos rebloqueados.
 */
async function rodarRotina(db) {
    if (!podeDesbloquear().ok) return { ligado: false };
    const res = { liberados: [], rebloqueados: [], promessasPagas: [], pulados: [], erros: [] };

    // Promessa que nao conseguiu liberar na hora (SGP fora, em andamento...): tenta de novo
    // enquanto estiver no prazo; vencida, sai do doc.
    const comPendente = await db.collection(COLECAO).where('promessa_pendente_ativa', '==', true).limit(200).get();
    const hojeP = hojeBrt();
    const limparPendente = (b) => db.runTransaction(async (tx) => {
        const s2 = await tx.get(ref(db, b.contrato_id));
        const x = s2.data() || {};
        if ((Number(x.seq) || 0) !== (Number(b.seq) || 0)) return;
        tx.set(ref(db, b.contrato_id), { ...x, ...pp(null), seq: (Number(x.seq) || 0) + 1, atualizado_em: agoraIso() });
    });
    for (const d of comPendente.docs) {
        const b = { ...d.data(), contrato_id: d.data()?.contrato_id ?? d.id };
        const ate = b.promessa_pendente?.ate;
        if (!['bloqueado', 'falhou', 'conferir'].includes(b.estado)) continue;
        try {
            if (!ate || ate < hojeP) { await limparPendente(b); continue; }
            // Em conferencia a promessa nao tem como liberar sem o dono: avisa UMA vez e larga.
            if (b.estado === 'conferir') {
                await limparPendente(b);
                avisarDono('bloqueio_promessa_falhou', `⚠️ *Promessa ate ${ate} nao liberou* ${nomeDe(b)}: a senha esta em conferencia. Resolva pela ficha.`, b.contrato_id);
                continue;
            }
            await desbloquear(db, { contratoId: b.contrato_id, motivo: 'promessa', promessaAte: ate, quem: SISTEMA, esperadoSeq: Number(b.seq) || 0 });
            res.liberados.push(nomeDe(b));
            avisarDono('bloqueio_promessa_liberou', `✅ ${nomeDe(b)} foi liberado pela promessa ate ${ate} (nova tentativa).`);
        } catch (e) {
            const codigo = e?.codigo || 'erro';
            res.erros.push({ contrato: b.contrato_id, codigo });
            if (TRANSITORIOS.includes(codigo)) continue;   // SGP fora, em andamento: tenta na proxima
            // Nao transitorio (conferir, cifra ilegivel, nao confirmado): larga a promessa e avisa UMA vez.
            const atual = await ler(db, b.contrato_id).catch(() => null);
            if (atual) await limparPendente(atual).catch(() => {});
            avisarDono('bloqueio_promessa_falhou', `⚠️ *Promessa ate ${ate} nao liberou* ${nomeDe(b)} (${codigo}). Resolva pela ficha.`, b.contrato_id);
        }
    }

    const bloqueados = await db.collection(COLECAO).where('estado', '==', 'bloqueado').limit(200).get();
    for (const d of bloqueados.docs) {
        const b = { ...d.data(), contrato_id: d.data()?.contrato_id ?? d.id };
        try {
            const p = await pagou(db, b);
            if (p.pago === null) { res.pulados.push(b.contrato_id); continue; }
            if (!p.pago) continue;
            await desbloquear(db, { contratoId: b.contrato_id, motivo: 'pagou', quem: SISTEMA, esperadoSeq: Number(b.seq) || 0 });
            res.liberados.push(nomeDe(b));
            avisarDono('bloqueio_pagou', `✅ ${nomeDe(b)} pagou e foi liberado (${p.via === 'sgp' ? 'pagamento no SGP' : 'baixa no painel'}).`);
        } catch (e) {
            res.erros.push({ contrato: b.contrato_id, codigo: e?.codigo || 'erro' });
            console.error(`⚠️ BLOQUEIO: liberar ${b.contrato_id} falhou:`, e?.codigo || e?.message || e);
        }
    }

    const hoje = hojeBrt();
    const comPromessa = await db.collection(COLECAO).where('aguarda_promessa', '==', true).limit(200).get();
    for (const d of comPromessa.docs) {
        const b = { ...d.data(), contrato_id: d.data()?.contrato_id ?? d.id };
        if (b.estado !== 'liberado' || !b.promessa_ate) continue;
        try {
            const p = await pagou(db, b);
            if (p.pago === null) { res.pulados.push(b.contrato_id); continue; }
            if (p.pago) {
                const seq = Number(b.seq) || 0;
                await db.runTransaction(async (tx) => {
                    const s = await tx.get(ref(db, b.contrato_id));
                    const x = s.data() || {};
                    if ((Number(x.seq) || 0) !== seq || x.estado !== 'liberado') return;
                    tx.set(ref(db, b.contrato_id), { ...x, aguarda_promessa: false, seq: seq + 1, atualizado_em: agoraIso() });
                });
                res.promessasPagas.push(nomeDe(b));
                continue;
            }
            // Prazo X: rebloqueia no dia X+1, a partir das 09h.
            if (!(b.promessa_ate < hoje) || horaBrt() < 9) continue;
            if (!situacao().ligado || !loginPermitido(b.login)) { res.pulados.push(b.contrato_id); continue; }
            await bloquear(db, {
                contratoId: b.contrato_id, login: b.login, nome: b.nome, motivo: `Promessa ate ${b.promessa_ate} nao paga`,
                origem: 'promessa_vencida', quem: SISTEMA, esperadoSeq: Number(b.seq) || 0,
            });
            res.rebloqueados.push(`${nomeDe(b)} (promessa ate ${b.promessa_ate})`);
        } catch (e) {
            res.erros.push({ contrato: b.contrato_id, codigo: e?.codigo || 'erro' });
            console.error(`⚠️ BLOQUEIO: rebloquear ${b.contrato_id} falhou:`, e?.codigo || e?.message || e);
        }
    }
    if (res.rebloqueados.length) {
        avisarDono('bloqueio_promessa_vencida', `🔒 *Rebloqueados (promessa vencida)* — ${hoje}\n\n${res.rebloqueados.map((n, i) => `${i + 1}. ${n}`).join('\n')}`);
    }
    return res;
}

/** ms ate a proxima 09:00:30 BRT. */
function msAteProximas9h() {
    const agoraBr = new Date(dep.agora() - 3 * 3600000);
    const alvo = new Date(agoraBr);
    alvo.setUTCHours(9, 0, 30, 0);
    if (alvo <= agoraBr) alvo.setUTCDate(alvo.getUTCDate() + 1);
    return alvo.getTime() - agoraBr.getTime();
}

// ─────────────────────────────────────────────────────
// Promessa registrada (POST /api/promessas, so com cliente_id explicito)
// ─────────────────────────────────────────────────────

/** 'AAAA-MM-DD' entre hoje e hoje + BLOQUEIO_PROMESSA_MAX_DIAS (padrao 30), ou null. */
function dataPromessaValida(valor) {
    const d = normalizarDataPromessa(valor);
    if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T12:00:00Z`))) return null;
    const hoje = hojeBrt();
    return d >= hoje && d <= somarDias(hoje, promessaMaxDias()) ? d : null;
}

/** Bloqueios ainda nao liberados ligados ao doc de cobranca. */
async function ativosDaCobranca(db, clienteId) {
    if (!clienteId) return [];
    const snap = await db.collection(COLECAO).where('cobranca_cliente_id', '==', String(clienteId)).limit(5).get();
    return snap.docs.map((d) => ({ ...d.data(), contrato_id: d.data()?.contrato_id ?? d.id }))
        .filter((b) => ESTADOS_ATIVOS.includes(b.estado) || (b.estado === 'liberado' && b.aguarda_promessa));
}

/**
 * Promessa nova (ou estendida) para o doc de cobranca `clienteId`:
 *   bloqueado/falhou/conferir -> desbloqueia com promessa_ate;
 *   liberado com promessa     -> atualiza promessa_ate (transacao);
 *   bloqueando/desbloqueando  -> grava `promessa_pendente`; a op em curso aplica no fim.
 * `dataPromessa` ja validada (dataPromessaValida). Nunca lanca: devolve o que aconteceu.
 */
async function aoRegistrarPromessa(db, { clienteId, dataPromessa, quem = {} }) {
    const ate = dataPromessaValida(dataPromessa);
    if (!clienteId || !ate) return [];
    let ativos;
    try { ativos = await ativosDaCobranca(db, clienteId); }
    catch (e) { console.error('⚠️ BLOQUEIO: busca por promessa falhou:', e?.message || e); return []; }
    const saida = [];
    for (const b of ativos) {
        const contratoId = String(b.contrato_id);
        await passo(db, contratoId, 'promessa_recebida', { login: b.login, por: quem.nome || quem.id || null, usuario_id: quem.id ?? null, depois: { promessa_ate: ate, cliente_id: String(clienteId) } });
        try {
            if (['bloqueado', 'falhou', 'conferir'].includes(b.estado)) {
                try {
                    const r = await desbloquear(db, { contratoId, motivo: 'promessa', promessaAte: ate, quem });
                    saida.push({ contrato_id: contratoId, ok: true, acao: 'desbloqueado', estado: r.estado });
                } catch (e) {
                    // Nao liberou agora: a promessa fica no doc e a rotina de 15 min tenta de novo.
                    await guardarPromessaPendente(db, contratoId, ate);
                    saida.push({ contrato_id: contratoId, ok: false, codigo: e?.codigo || 'erro', nome: b.nome || null, acao: 'tentar_de_novo' });
                }
                continue;
            }
            const feito = await db.runTransaction(async (tx) => {
                const s = await tx.get(ref(db, contratoId));
                const x = s.exists ? s.data() || {} : null;
                if (!x) return null;
                if (x.estado === 'liberado' && x.aguarda_promessa) {
                    tx.set(ref(db, contratoId), { ...x, promessa_ate: ate, seq: (Number(x.seq) || 0) + 1, atualizado_em: agoraIso() });
                    return 'promessa_atualizada';
                }
                if (ESTADOS_TRAVA.includes(x.estado)) {
                    tx.set(ref(db, contratoId), { ...x, ...pp({ ate, em: agoraIso() }), seq: (Number(x.seq) || 0) + 1, atualizado_em: agoraIso() });
                    return 'promessa_pendente';
                }
                return 'estado_mudou';
            });
            saida.push({ contrato_id: contratoId, ok: feito !== 'estado_mudou' && feito !== null, acao: feito, nome: b.nome || null });
        } catch (e) {
            saida.push({ contrato_id: contratoId, ok: false, codigo: e?.codigo || 'erro', nome: b.nome || null });
        }
    }
    return saida;
}

/** Grava a promessa que nao liberou (rotina tenta de novo enquanto no prazo). Nunca lanca. */
async function guardarPromessaPendente(db, contratoId, ate) {
    try {
        await db.runTransaction(async (tx) => {
            const s = await tx.get(ref(db, contratoId));
            const x = s.exists ? s.data() || {} : null;
            if (!x || x.estado === 'liberado') return;
            tx.set(ref(db, contratoId), { ...x, ...pp({ ate, em: agoraIso() }), seq: (Number(x.seq) || 0) + 1, atualizado_em: agoraIso() });
        });
    } catch (e) {
        console.error(`⚠️ BLOQUEIO: nao gravei a promessa pendente (${contratoId}):`, e?.message || e);
    }
}

/** Roda `aoRegistrarPromessa` em segundo plano (a rota responde na hora). Todo ok:false vira aviso ao dono. */
function promessaEmSegundoPlano(db, args) {
    const p = aoRegistrarPromessa(db, args)
        .then((saida) => {
            for (const x of saida.filter((y) => !y.ok)) {
                avisarDono('bloqueio_promessa_falhou', `⚠️ *Promessa registrada, conexao NAO liberada*: ${x.nome || `contrato ${x.contrato_id}`} (${x.codigo || x.acao || 'erro'}). Tento de novo a cada 15 min ate ${args.dataPromessa}; se nao der, libere pela ficha.`, x.contrato_id);
            }
            return saida;
        })
        .catch((e) => {
            console.error('⚠️ BLOQUEIO: promessa em segundo plano:', e?.message || e);
            avisarDono('bloqueio_promessa_falhou', `⚠️ *Promessa registrada, conexao NAO liberada* (cliente ${args.clienteId}): falha inesperada. Libere pela ficha.`, `cli:${args.clienteId}`);
            return [];
        });
    segundoPlano = segundoPlano.then(() => p);
    return p;
}

module.exports = {
    COLECAO, situacao, podeDesbloquear, soLogins, loginPermitido, ler, publico, ESTADOS_ATIVOS,
    bloquear, desbloquear, descartarSenha, rodarRotina, aoRegistrarPromessa, promessaEmSegundoPlano,
    dataPromessaValida, ativosDaCobranca, msAteProximas9h,
    cifrar, decifrar, impressao, senhaAleatoria, Recusa, _usar, _aguardarSegundoPlano,
};
