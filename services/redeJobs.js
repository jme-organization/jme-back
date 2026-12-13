// services/redeJobs.js
// =====================================================
// Fila das acoes de rede do tecnico que NAO sao de ONU: derrubar a sessao PPPoE
// e trocar/limpar o MAC amarrado ao servico. Mesmas regras do `fttxJobs`:
//
//   - quem prova o resultado e a LEITURA DE VOLTA (sessao relida no RADIUS,
//     servico relido no SGP), nunca o codigo HTTP;
//   - o comando NUNCA e reenviado sozinho: timeout depois do envio vira
//     `enviado` e a confirmacao decide; se nada confirma, `nao_confirmado`;
//   - cada transicao e gravada em `log_rede` (sobrevive a restart); no boot, o
//     que ficou `aceito`/`enviado` vira `indeterminado`;
//   - idempotencia por PESSOA: `${usuario_id}|${chave}`.
//
// Estados: aceito -> enviado -> confirmado | confirmado_com_alerta | nao_confirmado | erro | indeterminado
// (`confirmado_com_alerta`: o MAC trocou, mas outro campo do servico mudou junto.)
//
// Job novo em vez de generalizar o fttxJobs (decisao do plano): nao mexe na
// maquina de ONU que esta no ar.
// Plano: .specs/planos/acoes-do-tecnico.md (D1, D3)
// =====================================================
'use strict';

const crypto = require('node:crypto');
const sgpRede = require('./sgpRede');
const guarda = require('./redeGuarda');
const disjuntor = require('./disjuntorRede');

const COLECAO = 'log_rede';
// 'recusado': a leitura ANTES mostrou o SGP diferente do que a tela via — nada foi enviado.
const TERMINAIS = ['confirmado', 'confirmado_com_alerta', 'nao_confirmado', 'erro', 'indeterminado', 'recusado'];
const num = (v, padrao) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : padrao);
// Lidos a cada job: o primeiro uso real ajusta pelo ambiente, sem deploy.
const confirmarAteMs = () => num(process.env.REDE_CONFIRMAR_ATE_MS, 3 * 60 * 1000);
const confirmarCadaMs = () => num(process.env.REDE_CONFIRMAR_CADA_MS, 15 * 1000);
const GUARDAR_TERMINADO_MS = 2 * 60 * 60 * 1000;

let db = null;
function usarDb(firebaseDb) { db = firebaseDb; }
let sse = null;
function usarSse(sseService) { sse = sseService; }
let avisar = (evento, texto) => require('./avisoDono').avisar(evento, texto);
function usarAvisar(fn) { avisar = fn || ((evento, texto) => require('./avisoDono').avisar(evento, texto)); }

const jobs = new Map();
const porChave = new Map();   // chave da pessoa -> { id, hash }

/**
 * Impressao digital do pedido (item 10 da revisao): a mesma chave com OUTRO
 * pedido (outro login, outro MAC) nao pode devolver o job antigo calado.
 */
function hashDoPedido(tipo, campos = {}) {
    const base = {
        tipo,
        contratoId: String(campos.contratoId ?? ''),
        login: String(campos.login ?? '').trim().toLowerCase(),
        mac: tipo === 'mac' ? (campos.macNovo || 'LIMPAR') : null,
        derrubarDepois: tipo === 'mac' ? campos.derrubarDepois !== false : null,
    };
    // So no tipo novo: o hash dos tipos antigos nao muda (chaves gravadas seguem valendo).
    if (tipo === 'status_sgp') Object.assign(base, { de: campos.de ?? null, para: campos.para ?? null });
    return crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex').slice(0, 32);
}

function chaveDaPessoa(usuarioId, chave) {
    if (chave === undefined || chave === null || chave === '') return null;
    return `${usuarioId ?? 'anonimo'}|${String(chave).slice(0, 200)}`;
}

const agoraIso = () => new Date().toISOString();
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
// O RADIUS do SGP devolve hora local sem fuso ('2026-12-06 14:32:00'): vale como
// esta. So ISO com fuso (Z/+hh:mm) e convertido para BRT.
const horaBrt = (valor) => {
    const s = String(valor || '');
    if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
        const t = Date.parse(s);
        return Number.isFinite(t) ? new Date(t - 3 * 3600000).toISOString().slice(11, 16) : null;
    }
    const m = s.match(/(\d{2}):(\d{2})/);
    return m ? `${m[1]}:${m[2]}` : null;
};

// Campos gravados: nenhum segredo (senha PPPoE nunca passa por aqui).
const CAMPOS = ['id', 'tipo', 'chave', 'hash', 'estado', 'contratoId', 'login', 'pop', 'servicoId', 'motivo', 'httpStatus', 'respostaSgp',
    'criadoEm', 'enviadoEm', 'terminadoEm', 'duracaoMs', 'mensagem', 'resultado', 'antes', 'depois',
    'ip', 'sessao', 'usuario_id', 'usuario_nome'];

async function gravar(job) {
    if (!db) return;
    try {
        const doc = {};
        for (const k of CAMPOS) doc[k] = job[k] ?? null;
        // Fatia E4: a OS de onde a acao saiu (so incluido quando ha OS).
        if (job.os_id) doc.os_id = job.os_id;
        await db.collection(COLECAO).doc(job.id).set(doc, { merge: true });
    } catch (e) {
        console.error('⚠️ REDE: falhou gravando job no Firestore:', e?.message || e);
    }
}

async function transicao(job, estado, extra = {}) {
    Object.assign(job, extra, { estado });
    if (TERMINAIS.includes(estado)) {
        job.terminadoEm = agoraIso();
        job.duracaoMs = Date.now() - new Date(job.criadoEm).getTime();
    }
    await gravar(job);
    try { sse?.notificar('rede'); } catch (_) { /* aviso nunca derruba operacao */ }
    return job;
}

function publico(job) {
    if (!job) return null;
    const { id, tipo, estado, contratoId, login, pop, motivo, criadoEm, terminadoEm, duracaoMs, mensagem, resultado, antes, depois, usuario_nome, os_id: osId } = job;
    return {
        id, tipo, estado, contratoId, login, pop, motivo, criadoEm, terminadoEm, duracaoMs, mensagem,
        resultado: resultado ?? null, antes: antes ?? null, depois: depois ?? null, usuario_nome: usuario_nome ?? null,
        ...(osId ? { os_id: osId } : {}),
    };
}

/**
 * Job ja criado por esta pessoa com esta chave (duplo clique, retry do
 * navegador, retry depois de um restart). Procura na memoria e, se nao achar,
 * no `log_rede` (a chave e gravada no job). Devolve:
 *   null                         -> chave nova
 *   { job }                      -> mesmo pedido: o job de antes
 *   { erro: 'chave_reutilizada' }-> mesma chave, pedido diferente (409)
 *   { erro: 'conferencia_indisponivel' } -> Firestore falhou: nada e enviado (503)
 */
async function existentePorChave(usuarioId, chave, hash) {
    const k = chaveDaPessoa(usuarioId, chave);
    if (!k) return null;
    const naMemoria = porChave.get(k);
    if (naMemoria) {
        const anterior = jobs.get(naMemoria.id);
        if (anterior) return naMemoria.hash === hash ? { job: publico(anterior) } : { erro: 'chave_reutilizada' };
        porChave.delete(k);
    }
    if (!db) return null;
    try {
        // Chave persistida vale na mesma janela da memoria (2 h depois de terminar).
        const snap = await db.collection(COLECAO).where('chave', '==', k).limit(50).get();
        const corte = Date.now() - GUARDAR_TERMINADO_MS;
        const d = snap.docs.map((x) => x.data() || {})
            .filter((x) => Date.parse(x.terminadoEm || x.criadoEm) > corte)
            .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))[0];
        if (!d) return null;
        return d.hash === hash ? { job: publico(d) } : { erro: 'chave_reutilizada' };
    } catch (e) {
        // Revisao 2, item 6: sem conseguir conferir, nao arrisca rodar em dobro.
        console.error('⚠️ REDE: falhou procurando a chave no Firestore:', e?.message || e);
        return { erro: 'conferencia_indisponivel' };
    }
}

/** Job ativo (aceito/enviado) deste tipo para este login (sem login: para este contrato). */
function ativoPara(tipo, login, contratoId = null) {
    const alvo = String(login || '').toLowerCase();
    for (const j of jobs.values()) {
        if (j.tipo !== tipo || !['aceito', 'enviado'].includes(j.estado)) continue;
        if (alvo ? String(j.login || '').toLowerCase() === alvo : String(j.contratoId) === String(contratoId)) return j;
    }
    return null;
}

function novoJob(campos) {
    const job = { id: crypto.randomUUID(), estado: 'aceito', criadoEm: agoraIso(), ...campos };
    jobs.set(job.id, job);
    return job;
}

async function criar(tipo, campos, executar) {
    podar();
    const anterior = await existentePorChave(campos.usuario_id, campos.chave, campos.hash);
    if (anterior?.erro) return { erro: anterior.erro };
    if (anterior) return { job: anterior.job, reaproveitado: true };
    const rodando = ativoPara(tipo, campos.login, campos.contratoId);
    if (rodando) return { erro: 'ja_em_andamento', job: publico(rodando) };

    const { chave, ...resto } = campos;
    const k = chaveDaPessoa(campos.usuario_id, chave);
    const job = novoJob({ tipo, ...resto, chave: k });
    if (k) porChave.set(k, { id: job.id, hash: campos.hash });
    await transicao(job, 'aceito');
    executar(job).catch(async (e) => {
        await transicao(job, 'erro', { mensagem: `Falha inesperada: ${e?.message || e}` });
    });
    return { job: publico(job) };
}

// ─────────────────────────────────────────────────────
// Derrubar sessao
// ─────────────────────────────────────────────────────

/**
 * `sessaoAntes` e a sessao lida na hora (o handler recusa login offline antes
 * de chegar aqui). Confirmado = a sessao antiga sumiu do RADIUS; se uma nova
 * aparece, "reconectou". A antiga ainda la no fim do prazo = nao_confirmado.
 */
function derrubar({ contratoId, login, pop = null, motivo = null, sessaoAntes, chave, ip = null, sessao = null, usuario_id = null, usuario_nome = null, os_id = null }) {
    return criar('derrubar', {
        contratoId, login, pop, motivo, chave, ip, sessao, usuario_id, usuario_nome,
        ...(os_id ? { os_id } : {}),
        hash: hashDoPedido('derrubar', { contratoId, login }),
        antes: sessaoAntes ? { sessao: sessaoAntes } : null,
    }, executarDerrubar);
}

async function executarDerrubar(job) {
    const resposta = await sgpRede.derrubarSessao(job.login);
    // A partir daqui o comando FOI mandado. Nenhum caminho abaixo reenvia.
    await transicao(job, 'enviado', { enviadoEm: agoraIso(), httpStatus: resposta?.http ?? null, respostaSgp: resposta?.texto ?? null });
    return confirmarQueda(job);
}

// Confirmacao NAO e pegajosa (item 5 da revisao): uma leitura isolada sem a
// sessao antiga nao basta se a leitura seguinte mostra ela de volta. Vale a
// ULTIMA leitura valida: sessao nova = confirmado na hora; sem a antiga no fim
// do prazo = caiu e nao voltou; antiga ainda la (ou nenhuma leitura) = nao_confirmado.
async function confirmarQueda(job) {
    const antiga = job.antes?.sessao || null;
    const limite = Date.now() + confirmarAteMs();
    let ultimaSemAntiga = null;                     // null = nenhuma leitura valida
    while (Date.now() < limite) {
        await espera(confirmarCadaMs());
        const s = await sgpRede.sessaoDoLogin(job.login);
        if (s.erro) continue;                       // RADIUS mudo agora; tenta de novo
        const aindaLa = s.sessoes.some((x) => sgpRede.mesmaSessao(x, antiga));
        if (aindaLa) { ultimaSemAntiga = false; continue; }
        ultimaSemAntiga = true;
        const nova = s.sessoes.find((x) => !sgpRede.mesmaSessao(x, antiga));
        if (nova) {
            const hora = horaBrt(nova.desde) || null;
            return transicao(job, 'confirmado', {
                depois: { sessao: nova },
                resultado: { caiu: true, reconectou: true, ip: nova.ip ?? null, desde: nova.desde ?? null },
                mensagem: `Reconectou${hora ? ` as ${hora}` : ''}${nova.ip ? `, IP ${nova.ip}` : ''}`,
            });
        }
    }
    if (ultimaSemAntiga === true) {
        const min = Math.round(confirmarAteMs() / 60000);
        return transicao(job, 'confirmado', {
            depois: { sessao: null },
            resultado: { caiu: true, reconectou: false },
            mensagem: `Derrubada, nao voltou em ${min} min: olhar ONU/roteador`,
        });
    }
    return transicao(job, 'nao_confirmado', {
        resultado: { caiu: false, reconectou: false },
        mensagem: ultimaSemAntiga === null
            ? 'O RADIUS nao respondeu depois do comando. O comando NAO foi reenviado — confira antes de tentar de novo.'
            : 'A sessao continua a mesma no RADIUS. O comando NAO foi reenviado — confira antes de tentar de novo.',
    });
}

// ─────────────────────────────────────────────────────
// Trocar / limpar MAC
// ─────────────────────────────────────────────────────

/**
 * `servicoAntes` = servico lido ao vivo no handler (sem senha). `macNovo` null =
 * limpar. Depois: relê o servico, compara o MAC e confere que NADA mais mudou;
 * com `derrubarDepois`, derruba a sessao uma vez (para o MAC novo valer).
 */
function trocarMac({ contratoId, login, pop = null, motivo, servicoAntes, macNovo, derrubarDepois = true, chave, ip = null, sessao = null, usuario_id = null, usuario_nome = null, os_id = null }) {
    return criar('mac', {
        contratoId, login, pop, motivo, chave, ip, sessao, usuario_id, usuario_nome,
        ...(os_id ? { os_id } : {}),
        hash: hashDoPedido('mac', { contratoId, login, macNovo, derrubarDepois }),
        servicoId: servicoAntes?.id ?? null,
        antes: { servico: servicoAntes || null },
        resultado: { macNovo: macNovo || null, limpar: !macNovo, derrubarDepois: Boolean(derrubarDepois) },
    }, executarMac);
}

async function executarMac(job) {
    const alvo = job.resultado.macNovo || '';
    const resposta = await sgpRede.alterarMac(job.servicoId, job.resultado.macNovo);
    await transicao(job, 'enviado', { enviadoEm: agoraIso(), httpStatus: resposta?.http ?? null, respostaSgp: resposta?.texto ?? null });

    const antes = job.antes?.servico || {};
    const limite = Date.now() + confirmarAteMs();
    let lido = null;
    while (Date.now() < limite) {
        await espera(confirmarCadaMs());
        const r = await sgpRede.servicoAoVivo(job.contratoId, job.login);
        if (r.erro) continue;
        lido = r.servico;
        if ((lido.mac || '') === alvo) break;
    }
    if (!lido || (lido.mac || '') !== alvo) {
        return transicao(job, 'nao_confirmado', {
            depois: lido ? { servico: lido } : null,
            mensagem: `O SGP ainda mostra o MAC ${lido?.mac || '(vazio)'}. O comando NAO foi reenviado — confira no SGP antes de tentar de novo.`,
        });
    }

    // Nada alem do MAC pode ter mudado (service/update incompleto sobrescrevendo campo).
    const mudaram = ['id', 'login', 'ip', 'grupo', 'plano', 'tipo'].filter((k) => String(antes[k] ?? '') !== String(lido[k] ?? ''));
    const { texto: quedaTexto, queda } = job.resultado.derrubarDepois ? await derrubarDepoisDoMac(job) : { texto: '', queda: null };
    const comAlerta = mudaram.length > 0;
    const final = await transicao(job, comAlerta ? 'confirmado_com_alerta' : 'confirmado', {
        depois: { servico: lido },
        resultado: { ...job.resultado, macAntes: antes.mac || null, macDepois: lido.mac || null, outrosCamposMudaram: mudaram, queda },
        mensagem: `${alvo ? `MAC trocado para ${alvo}` : 'MAC limpo'}.${quedaTexto}`
            + (comAlerta ? ` ATENCAO: no SGP tambem mudou ${mudaram.join(', ')} — confira.` : ''),
    });
    if (comAlerta) {
        // Item 8 da revisao: campo que nao devia mudar mudou -> o dono sabe na hora.
        const texto = `⚠️ *Troca de MAC mexeu em outro campo*: contrato ${job.contratoId}, login ${job.login}`
            + ` (${job.usuario_nome || 'sem nome'}${job.pop ? `, POP ${job.pop}` : ''}). Mudou tambem: ${mudaram.join(', ')}. Confira no SGP.`;
        Promise.resolve().then(() => avisar('rede_mac_alerta', texto)).catch((e) => console.error('⚠️ REDE (aviso MAC):', e.message));
    }
    return final;
}

/**
 * Derrubada depois do MAC: e uma escrita de rede como as outras (revisao do PR
 * #69, item 7) — respeita derrubada em andamento, a recarga do login e o
 * disjuntor, e conta nos dois. A recarga e o disjuntor sao RESERVADOS antes de
 * qualquer await (revisao 2, item 8) e desfeitos se nada foi enviado. Uma vez so.
 * Mensagem pelo resultado (revisao 2, item 9): "derrubada" so com 200 do SGP.
 */
async function derrubarDepoisDoMac(job) {
    const chaveLogin = `derrubar:login:${String(job.login).toLowerCase()}`;
    const { max, janelaMs } = guarda.RECARGAS.derrubarLogin;
    if (ativoPara('derrubar', job.login)) return { texto: ' Ja havia uma derrubada em andamento para este login: nao derrubei de novo.', queda: null };
    if (!guarda.cabe(chaveLogin, max, janelaMs).ok) return { texto: ' Este login foi derrubado ha pouco: nao derrubei de novo (o MAC vale na proxima conexao).', queda: null };
    const reserva = disjuntor.reservar({ acao: 'derrubar sessao (depois do MAC)', quem: job.usuario_nome || null, pop: job.pop || null });
    if (reserva.negado) return { texto: ' Escrita de rede pausada pelo disjuntor: derrube depois pela tela.', queda: null };
    const token = guarda.marcar(chaveLogin);
    const desfazer = () => { guarda.desmarcar(chaveLogin, token); disjuntor.desfazer(reserva.marca); };
    const s = await sgpRede.sessaoDoLogin(job.login);
    if (s.erro) { desfazer(); return { texto: ' Nao consegui ler a sessao para derrubar: derrube pela tela se precisar.', queda: null }; }
    if (!s.online) { desfazer(); return { texto: ' Cliente estava offline: o MAC novo vale na proxima conexao.', queda: null }; }
    const d = await sgpRede.derrubarSessao(job.login);
    const queda = { http: d?.http ?? null };
    if (d?.http === 200) return { texto: ' Sessao derrubada para o MAC novo valer.', queda };
    return { texto: ` Comando de derrubar a sessao enviado, nao conferido (SGP respondeu ${d?.http ?? 'sem resposta'}): confira a conexao.`, queda };
}

// ─────────────────────────────────────────────────────
// Status do contrato no SGP (ponte minima, plano cliente-e-contrato 2.4)
// ─────────────────────────────────────────────────────

const { CODIGO_SGP } = require('./cadastro/modelo');
const aplicarSgp = require('./cadastro/aplicarSgp');

// Terminais em que a mudanca NAO chegou (ou nao se sabe) ao SGP: viram tarefa manual.
const SEM_EFEITO_NO_SGP = ['erro', 'recusado', 'nao_confirmado', 'indeterminado'];

/**
 * Leva ao SGP uma mudanca de status ja gravada no nosso banco: suspender,
 * reativar ou cancelar. LE ANTES (se o SGP ja nao mostra `de`, para sem enviar:
 * `recusado`), envia UMA vez, LE DEPOIS ate ver `para`. Confirmado, atualiza a
 * copia `sgp_contratos` (sem esperar as 03:30) e marca `ponte_sgp` no contrato.
 */
function statusSgp({ contratoId, de, para, pop = null, motivo = null, chave, ip = null, sessao = null, usuario_id = null, usuario_nome = null }) {
    return criar('status_sgp', {
        contratoId: String(contratoId), login: null, pop, motivo, chave, ip, sessao, usuario_id, usuario_nome,
        hash: hashDoPedido('status_sgp', { contratoId, de, para }),
        resultado: { de, para },
    }, executarStatusSgp);
}

async function marcarNoContrato(job, extra = {}) {
    if (!db) return;
    try {
        await db.collection('cad_contratos').doc(String(job.contratoId)).set({
            ponte_sgp: { job_id: job.id, estado: job.estado, para: job.resultado?.para ?? null, mensagem: job.mensagem ?? null, em: agoraIso() },
        }, { merge: true });
        if (extra.copia) await db.collection('sgp_contratos').doc(String(job.contratoId)).set(extra.copia, { merge: true });
    } catch (e) {
        console.error('⚠️ REDE (ponte status): falhou marcando o contrato:', e?.message || e);
    }
    // Revisao do PR #74, item 3: a ponte nao levou a mudanca -> "Aplicar no SGP".
    // Revisao 2, item 9: so se o nosso cadastro AINDA quer esse status (alguem
    // pode ter mudado de novo depois; abrir item velho mandaria aplicar o errado).
    if (SEM_EFEITO_NO_SGP.includes(job.estado)) {
        try {
            const atual = await db.collection('cad_contratos').doc(String(job.contratoId)).get();
            if (!atual.exists || atual.data()?.status !== job.resultado?.para) return;
            await aplicarSgp.abrir(db, {
                contrato_id: job.contratoId, pop_id: job.pop ?? null, tipo: 'status',
                campos: { status: job.resultado?.para ?? null },
                descricao: `contrato ${job.contratoId} para ${job.resultado?.para} (ponte: ${job.estado} — ${job.mensagem || 'sem mensagem'})`.slice(0, 300),
                ator: { nome: job.usuario_nome || 'ponte' }, agoraISO: agoraIso(),
            });
        } catch (e) {
            console.error('⚠️ REDE (ponte status): falhou abrindo Aplicar no SGP:', e?.message || e);
        }
    }
}

async function executarStatusSgp(job) {
    const { de, para } = job.resultado;
    const antes = await sgpRede.statusContratoAoVivo(job.contratoId);
    if (antes.erro) {
        await transicao(job, 'erro', { mensagem: `Nao consegui ler o contrato no SGP antes de mudar (${antes.erro}). Nada foi enviado.` });
        return marcarNoContrato(job);
    }
    job.antes = { status: antes.status, texto: antes.texto };
    if (antes.status === para) {
        await transicao(job, 'confirmado', { depois: job.antes, mensagem: `O SGP ja estava ${antes.texto}: nada enviado.` });
        return marcarNoContrato(job);
    }
    if (antes.status !== de) {
        await transicao(job, 'recusado', {
            mensagem: `O SGP mostra "${antes.texto}", e a tela mostrava "${de}". Nada foi enviado — confira no SGP antes de repetir.`,
        });
        return marcarNoContrato(job);
    }
    const resposta = await sgpRede.editarStatusContrato(job.contratoId, CODIGO_SGP[para]);
    // A partir daqui o comando FOI mandado. Nenhum caminho abaixo reenvia.
    await transicao(job, 'enviado', { enviadoEm: agoraIso(), httpStatus: resposta?.http ?? null, respostaSgp: resposta?.texto ?? null });
    if (resposta?.http && resposta.http >= 400) {
        await transicao(job, 'erro', { mensagem: `O SGP recusou (HTTP ${resposta.http}). Nada mudou la; o nosso cadastro ja esta ${para} — resolva no SGP.` });
        return marcarNoContrato(job);
    }
    const limite = Date.now() + confirmarAteMs();
    let lido = null;
    while (Date.now() < limite) {
        await espera(confirmarCadaMs());
        const r = await sgpRede.statusContratoAoVivo(job.contratoId);
        if (r.erro) continue;
        lido = r;
        if (r.status === para) break;
    }
    if (!lido || lido.status !== para) {
        await transicao(job, 'nao_confirmado', {
            depois: lido ? { status: lido.status, texto: lido.texto } : null,
            mensagem: `O SGP ainda mostra ${lido?.texto || '(sem leitura)'}. O comando NAO foi reenviado — confira no SGP antes de tentar de novo.`,
        });
        return marcarNoContrato(job);
    }
    await transicao(job, 'confirmado', { depois: { status: lido.status, texto: lido.texto }, mensagem: `SGP confirmou: ${lido.texto}.` });
    // Mesmo formato do SGP ('AAAA-MM-DD HH:MM:SS', hora de Brasilia).
    const brt = new Date(Date.now() - 3 * 3600000).toISOString();
    return marcarNoContrato(job, { copia: { status: lido.texto, data_status: `${brt.slice(0, 10)} ${brt.slice(11, 19)}` } });
}

// ─────────────────────────────────────────────────────
// Consulta, poda, boot
// ─────────────────────────────────────────────────────

function podar({ guardarMs = GUARDAR_TERMINADO_MS } = {}) {
    const corte = Date.now() - guardarMs;
    const removidos = new Set();
    for (const [id, job] of jobs) {
        if (!job.terminadoEm) continue;
        if (new Date(job.terminadoEm).getTime() > corte) continue;
        jobs.delete(id);
        removidos.add(id);
    }
    if (!removidos.size) return 0;
    for (const [k, v] of porChave) if (removidos.has(v.id)) porChave.delete(k);
    return removidos.size;
}

async function consultar(id, { usuario_id } = {}) {
    const dele = (j) => usuario_id === undefined || (j && j.usuario_id === usuario_id);
    const naMemoria = jobs.get(id);
    if (naMemoria) return dele(naMemoria) ? publico(naMemoria) : null;
    if (!db || typeof id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(id)) return null;
    try {
        const doc = await db.collection(COLECAO).doc(id).get();
        if (!doc.exists) return null;
        const d = doc.data();
        return dele(d) ? publico(d) : null;
    } catch (e) {
        console.error('⚠️ REDE: falhou lendo job do Firestore:', e?.message || e);
        return null;
    }
}

function listar({ limite = 20, usuario_id } = {}) {
    return [...jobs.values()]
        .filter((j) => usuario_id === undefined || j.usuario_id === usuario_id)
        .sort((a, b) => b.criadoEm.localeCompare(a.criadoEm))
        .slice(0, limite)
        .map(publico);
}

/** Boot: o que ficou aceito/enviado numa execucao anterior vira indeterminado. Nunca reenvia. */
async function fecharPendentesDoBootAnterior() {
    if (!db) return 0;
    try {
        const snap = await db.collection(COLECAO).where('estado', 'in', ['aceito', 'enviado']).limit(50).get();
        if (snap.empty) return 0;
        for (const doc of snap.docs) {
            await doc.ref.set({
                estado: 'indeterminado',
                terminadoEm: agoraIso(),
                mensagem: 'O sistema reiniciou antes de confirmar. O comando pode ter saido e NAO foi reenviado — confira no SGP.',
            }, { merge: true });
            const d = doc.data() || {};
            if (d.tipo === 'status_sgp') {
                await marcarNoContrato({ ...d, id: doc.id, estado: 'indeterminado', mensagem: 'sistema reiniciou antes de confirmar' });
            }
        }
        console.log(`🧹 REDE: ${snap.size} job(s) do boot anterior fechados como indeterminado`);
        return snap.size;
    } catch (e) {
        console.error('⚠️ REDE: falhou fechando jobs pendentes:', e?.message || e);
        return 0;
    }
}

module.exports = {
    COLECAO, TERMINAIS, usarDb, usarSse, usarAvisar, hashDoPedido, derrubar, trocarMac, statusSgp, existentePorChave, ativoPara, consultar, listar, podar,
    fecharPendentesDoBootAnterior, chaveDaPessoa,
};
