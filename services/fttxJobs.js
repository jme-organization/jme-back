// services/fttxJobs.js
// =====================================================
// A fila de operacao de ONU: desautorizar e resetar.
//
// Isto derruba cliente de verdade. Todo o desenho aqui existe por causa de uma
// coisa que o dono relatou e que muda tudo: **o SGP responde 404 depois de
// desautorizar, e so normaliza uns 5 minutos depois**. Ou seja, a resposta da
// chamada NAO diz se funcionou.
//
// Entao a regra central e: quem prova o resultado e a lista de ONU, nunca o
// codigo HTTP. E o comando NUNCA e reenviado — porque um erro pode ser um
// sucesso que o SGP ainda nao digeriu, e reenviar mexeria onde ja estava feito.
//
// Estados de um job:
//   aceito          -> entrou na fila
//   enviado         -> o comando foi mandado; ninguem sabe o resultado ainda
//   confirmado      -> a ONU sumiu da lista (deauth) / saiu e voltou na lista (reset)
//   nao_confirmado  -> 5 minutos e a ONU continua la
//   ja_ausente      -> a ONU nem estava la antes do comando (nao e sucesso)
//   erro            -> falha antes de mandar (validacao, SGP fora)
//   indeterminado   -> o processo morreu entre o envio e a confirmacao
//
// `indeterminado` existe porque deploy acontece, e um restart no meio de uma
// desautorizacao nao pode deixar o dono sem saber o que houve. Por isso o job
// e gravado no Firestore a cada transicao, e nao so na memoria.
//
// Plano: .specs/planos/fttx-onu-painel.md
// =====================================================
'use strict';

const crypto = require('node:crypto');
const fttx = require('./fttxService');
const sgpGate = require('./sgpGate');

const COLECAO = 'log_fttx';

// Quanto tempo insistir em confirmar, e de quanto em quanto. O "5 minutos" veio
// do relato do dono; a duracao real de cada job fica gravada pra ajustar depois
// com medicao em vez de memoria.
// Ajustaveis por ambiente: o "5 minutos" veio do relato do dono, e a primeira
// operacao real vai dizer o numero de verdade. Trocar isso nao deveria exigir
// deploy — e o teste precisa de tempos curtos pra nao ficar 5 minutos parado.
const CONFIRMAR_ATE_MS = Number(process.env.FTTX_CONFIRMAR_ATE_MS || 5 * 60 * 1000);
const CONFIRMAR_CADA_MS = Number(process.env.FTTX_CONFIRMAR_CADA_MS || 30 * 1000);

const COMANDOS = {
    // deauth: o SGP documenta GET e POST. Usamos POST — e o unico dos dois que
    // nao vira acidente se alguem colar a URL no navegador.
    desautorizar: { metodo: 'POST', caminho: id => `/api/fttx/onu/${id}/deauth/`, confirmaSumindo: true },
    resetar: { metodo: 'GET', caminho: id => `/api/fttx/onu/${id}/reset/`, confirmaSumindo: false },
    // Autorizar nao entra por `executar`: nao ha ONU existente pra validar antes
    // (ela ainda nao esta na OLT) e a confirmacao e o contrario — a ONU tem que
    // APARECER na lista. Ver `autorizar()`.
};

let db = null;
function usarDb(firebaseDb) { db = firebaseDb; }

// O SSE avisa que o job mudou de estado. E aviso, nao fonte da verdade: quem
// recarregou a pagina e perdeu o evento consulta `GET /api/fttx/job/:id`.
let sse = null;
function usarSse(sseService) { sse = sseService; }

// Jobs vivos nesta instancia. O Firestore e a verdade durável; isto e so pra
// responder rapido e pra saber o que ja esta em andamento.
const jobs = new Map();

// Chave de idempotencia -> id do job. Sem isso, duplo clique, retry do
// navegador ou reenvio de proxy viram DOIS comandos. "Nao reenviar" era regra
// so do nosso lado; o HTTP reenvia por conta.
const porChave = new Map();

// Chave de idempotencia por pessoa (revisao, rodada 2, item 9).
function chaveDaPessoa(usuarioId, chave) {
    if (chave === undefined || chave === null || chave === '') return null;
    return `${usuarioId ?? 'anonimo'}|${String(chave).slice(0, 200)}`;
}

function agoraIso() { return new Date().toISOString(); }

async function gravar(job) {
    if (!db) return;
    try {
        // Sem senha, sem token: o alvo e a ONU, nao o cliente.
        await db.collection(COLECAO).doc(job.id).set({
            id: job.id,
            comando: job.comando,
            estado: job.estado,
            oltId: fttx.OLT_ID,
            onuId: job.onuId,
            phyAddr: job.phyAddr,
            slot: job.slot ?? null,
            pon: job.pon ?? null,
            login: job.login ?? null,
            httpStatus: job.httpStatus ?? null,
            criadoEm: job.criadoEm,
            enviadoEm: job.enviadoEm ?? null,
            terminadoEm: job.terminadoEm ?? null,
            duracaoMs: job.duracaoMs ?? null,
            mensagem: job.mensagem ?? null,
            ip: job.ip ?? null,
            sessao: job.sessao ?? null,
            usuario_id: job.usuario_id ?? null,
            usuario_nome: job.usuario_nome ?? null,
            // Fase D: o motivo escrito (obrigatorio em desautorizar/autorizar) e
            // o POP do alvo, para o relatorio semanal por POP.
            motivo: job.motivo ?? null,
            pop: job.pop ?? null,
            // Revisao 2 do PR #69, item 7: chave de idempotencia (da pessoa) e a
            // impressao do pedido, para o retry depois de um restart achar o job.
            chave: job.chave ?? null,
            hash: job.hash ?? null,
            // Fatia E4: a OS de onde a acao saiu (so incluido quando ha OS).
            ...(job.os_id ? { os_id: job.os_id } : {}),
        }, { merge: true });
    } catch (e) {
        console.error('⚠️ FTTX: falhou gravando job no Firestore:', e?.message || e);
    }
}

async function transicao(job, estado, extra = {}) {
    Object.assign(job, extra, { estado });
    if (['confirmado', 'nao_confirmado', 'ja_ausente', 'erro', 'indeterminado'].includes(estado)) {
        job.terminadoEm = agoraIso();
        job.duracaoMs = Date.now() - new Date(job.criadoEm).getTime();
    }
    await gravar(job);
    try { sse?.notificar('fttx'); } catch (_) { /* aviso nunca derruba operacao */ }
    return job;
}

function publico(job) {
    if (!job) return null;
    const { id, comando, estado, onuId, phyAddr, login, criadoEm, terminadoEm, duracaoMs, mensagem, motivo, os_id: osId } = job;
    return {
        id, comando, estado, onuId, phyAddr, login, criadoEm, terminadoEm, duracaoMs, mensagem,
        motivo: motivo ?? null,
        ...(osId ? { os_id: osId } : {}),
    };
}

/** Job ativo pra esta ONU e este comando, se houver. */
function ativoPara(comando, onuId) {
    for (const job of jobs.values()) {
        if (job.comando === comando && String(job.onuId) === String(onuId)
            && ['aceito', 'enviado'].includes(job.estado)) return job;
    }
    return null;
}

/**
 * Job ativo pra este SERIAL, em qualquer comando.
 *
 * Autorizar nao pode usar `ativoPara`: a ONU ainda nao existe na OLT, entao
 * `onuId` e null e a comparacao casaria todos os jobs de autorizacao entre si.
 * O serial e o unico identificador que existe antes de a ONU subir — e sem esta
 * trava, dois cliques rapidos autorizam a MESMA ONU duas vezes na OLT.
 */
function ativoParaSerial(phyAddr) {
    const alvo = String(phyAddr || '').toUpperCase();
    for (const job of jobs.values()) {
        if (String(job.phyAddr || '').toUpperCase() === alvo
            && ['aceito', 'enviado'].includes(job.estado)) return job;
    }
    return null;
}

/**
 * Enfileira uma operacao.
 *
 * Devolve `{ job }` sempre — inclusive quando recusa, com o estado dizendo por
 * que. Quem chama nunca precisa adivinhar.
 */
/** Impressao digital do pedido: a mesma chave com outro alvo nao devolve o job antigo. */
function hashDoPedido(comando, c = {}) {
    const up = (v) => String(v ?? '').trim().toUpperCase();
    const base = comando === 'autorizar'
        ? { comando, serial: up(c.serial), slot: String(c.slot ?? ''), pon: String(c.pon ?? ''), contrato: String(c.contratoId ?? ''), login: String(c.pppoeLogin ?? '').trim().toLowerCase() }
        : { comando, onu: String(c.onuId ?? ''), serial: up(c.phyAddr) };
    return crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex').slice(0, 32);
}

/**
 * Job ja criado por esta pessoa com esta chave (o handler pergunta antes das
 * recargas). Memoria e, se nao achar, `log_fttx` (sobrevive a restart).
 * null | { job } | { erro: 'chave_reutilizada' | 'conferencia_indisponivel' }
 */
async function existentePorChave(usuarioId, chave, hash) {
    const k = chaveDaPessoa(usuarioId, chave);
    if (!k) return null;
    if (porChave.has(k)) {
        const anterior = jobs.get(porChave.get(k));
        if (anterior) return !hash || !anterior.hash || anterior.hash === hash ? { job: publico(anterior) } : { erro: 'chave_reutilizada' };
        porChave.delete(k);
    }
    if (!db) return null;
    try {
        // O painel de hoje usa chave FIXA por alvo (`resetar:<id>:<serial>`): uma
        // chave persistida so vale dentro da mesma janela da memoria (2 h), senao
        // o reset da semana que vem devolveria o job da semana passada.
        const snap = await db.collection(COLECAO).where('chave', '==', k).limit(50).get();
        const corte = Date.now() - GUARDAR_TERMINADO_MS;
        const d = snap.docs.map((x) => x.data() || {})
            .filter((x) => Date.parse(x.terminadoEm || x.criadoEm) > corte)
            .sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)))[0];
        if (!d) return null;
        if (hash && d.hash && d.hash !== hash) return { erro: 'chave_reutilizada' };
        return { job: { id: d.id, comando: d.comando, estado: d.estado, onuId: d.onuId, phyAddr: d.phyAddr, login: d.login, criadoEm: d.criadoEm, terminadoEm: d.terminadoEm ?? null, duracaoMs: d.duracaoMs ?? null, mensagem: d.mensagem ?? null, motivo: d.motivo ?? null, ...(d.os_id ? { os_id: d.os_id } : {}) } };
    } catch (e) {
        console.error('⚠️ FTTX: falhou procurando a chave no Firestore:', e?.message || e);
        return { erro: 'conferencia_indisponivel' };
    }
}

/**
 * Reset recente desta ONU (recarga que sobrevive a restart, revisao 2, item 7):
 * memoria + `log_fttx`. Devolve os segundos de espera (0 = pode). Lanca se o
 * Firestore falhar (o handler responde 503, nada enviado).
 */
async function esperaDoReset(onuId, janelaMs) {
    const corte = Date.now() - janelaMs;
    const recentes = [];
    for (const j of jobs.values()) {
        if (j.comando === 'resetar' && String(j.onuId) === String(onuId)) recentes.push(Date.parse(j.criadoEm));
    }
    if (db) {
        const s = String(onuId ?? '').trim();
        const variantes = /^\d+$/.test(s) ? [Number(s), s] : [s];
        const snap = await db.collection(COLECAO).where('onuId', 'in', variantes).limit(50).get();
        for (const d of snap.docs) {
            const x = d.data() || {};
            if (x.comando === 'resetar') recentes.push(Date.parse(x.criadoEm));
        }
    }
    const ultimo = Math.max(0, ...recentes.filter((t) => Number.isFinite(t) && t > corte));
    return ultimo ? Math.max(1, Math.ceil((ultimo + janelaMs - Date.now()) / 1000)) : 0;
}

async function enfileirar({ comando, onuId, phyAddr, chave, ip, sessao, usuario_id = null, usuario_nome = null, motivo = null, pop = null, hash = null, os_id = null }) {
    podar();      // um clique paga a limpeza do que ja terminou faz tempo

    // Object.hasOwn: 'constructor' ou 'toString' nao sao comando; array nao e texto.
    if (typeof comando !== 'string' || !Object.hasOwn(COMANDOS, comando)) return { erro: 'comando_invalido' };
    const spec = COMANDOS[comando];
    if (!fttx.escritaHabilitada()) return { erro: 'escrita_desligada' };

    // Idempotencia: mesma chave, mesmo job. Antes de qualquer validacao, senao
    // o segundo clique poderia ser recusado por causa do primeiro. A chave e da
    // PESSOA: a mesma chave de outro usuario nao devolve o job dele.
    chave = chaveDaPessoa(usuario_id, chave);
    if (chave && porChave.has(chave)) {
        const anterior = jobs.get(porChave.get(chave));
        // Se o job ja foi podado, a chave nao serve mais de escudo: cai adiante e
        // vira job novo. Duas horas depois, um retry de navegador nao existe.
        if (anterior) return { job: publico(anterior), reaproveitado: true };
        porChave.delete(chave);
    }

    const jaRodando = ativoPara(comando, onuId);
    if (jaRodando) return { erro: 'ja_em_andamento', job: publico(jaRodando) };

    // O alvo e revalidado AGORA, no servidor: a ONU existe e o serial e o mesmo
    // que a tela viu. Dado vindo do navegador nao e fonte confiavel.
    const achado = await fttx.acharOnu(onuId, phyAddr);
    if (achado.erro === 'sgp_indisponivel') return { erro: 'sgp_indisponivel' };
    if (achado.erro === 'nao_encontrada') {
        // Pro deauth isso ja e o desfecho: nao ha o que desautorizar.
        if (spec.confirmaSumindo) {
            const job = novoJob({ comando, onuId, phyAddr, ip, sessao, usuario_id, usuario_nome, motivo, pop, chave, hash, ...(os_id ? { os_id } : {}) });
            await transicao(job, 'ja_ausente', { mensagem: 'A ONU ja nao estava na OLT antes do comando' });
            return { job: publico(job) };
        }
        return { erro: 'nao_encontrada' };
    }
    if (achado.erro === 'serial_divergente') return { erro: 'serial_divergente' };

    const onu = achado.onu;
    const job = novoJob({
        comando, onuId, phyAddr, ip, sessao, usuario_id, usuario_nome, motivo, pop, chave, hash, ...(os_id ? { os_id } : {}),
        slot: onu.slot, pon: onu.pon, login: onu.login || null,
    });
    if (chave) porChave.set(chave, job.id);

    await transicao(job, 'aceito');
    executar(job, spec).catch(async e => {
        await transicao(job, 'erro', { mensagem: `Falha inesperada: ${e?.message || e}` });
    });

    return { job: publico(job) };
}

/**
 * Sobe uma ONU que esta esperando na OLT.
 *
 * E o inverso do desautorizar em tudo: o alvo ainda NAO existe na lista, entao
 * nao da pra revalidar por id+serial antes; e a confirmacao e a ONU aparecer,
 * nao sumir.
 *
 * O que o navegador manda: o serial, o slot e o pon (que vieram da propria linha
 * do `unauth`), o modo, a descricao e, se houver, o contrato. VLAN, tipo de ONU
 * e template NAO vem de la — sao decididos no servidor.
 */
async function autorizar({ serial, slot, pon, modo, descricao, contratoId, pppoeLogin, pppoeSenha, chave, ip, sessao, usuario_id = null, usuario_nome = null, motivo = null, pop = null, hash = null, os_id = null }) {
    podar();
    if (!fttx.escritaHabilitada()) return { erro: 'escrita_desligada' };
    if (!serial || slot === undefined || pon === undefined) return { erro: 'alvo_incompleto' };

    chave = chaveDaPessoa(usuario_id, chave);
    if (chave && porChave.has(chave)) {
        const anterior = jobs.get(porChave.get(chave));
        if (anterior) return { job: publico(anterior), reaproveitado: true };
        porChave.delete(chave);
    }

    // Duas autorizacoes do mesmo serial ao mesmo tempo sobem a ONU duas vezes na
    // OLT. A checagem de "ja existe na lista", logo abaixo, NAO cobre isso: o
    // segundo clique acontece antes de a primeira terminar.
    const alvoBruto = String(serial).trim().toUpperCase();
    const jaRodando = ativoParaSerial(alvoBruto);
    if (jaRodando) return { erro: 'ja_em_andamento', job: publico(jaRodando) };

    // Ja existe ONU com esse serial na OLT? Entao ela nao esta esperando: ou
    // alguem subiu antes, ou o serial esta errado. Autorizar de novo por cima e
    // o tipo de coisa que cria ONU duplicada.
    const lista = await fttx.listarOnus({ fresco: true });
    if (!lista) return { erro: 'sgp_indisponivel' };
    const alvo = alvoBruto;
    if (lista.onus.some(o => String(o.phy_addr || '').toUpperCase() === alvo)) {
        return { erro: 'ja_autorizada' };
    }

    const job = novoJob({ comando: 'autorizar', onuId: null, phyAddr: alvo, slot, pon, login: pppoeLogin || null, ip, sessao, usuario_id, usuario_nome, motivo, pop, chave, hash, ...(os_id ? { os_id } : {}) });
    if (chave) porChave.set(chave, job.id);
    await transicao(job, 'aceito');

    (async () => {
        const resposta = await sgpGate.entrar(`fttx autorizar ${alvo}`, () =>
            fttx.autorizarOnu({ serial: alvo, slot, pon, modo, descricao, contratoId, pppoeLogin, pppoeSenha })
        );

        await transicao(job, 'enviado', {
            enviadoEm: agoraIso(),
            httpStatus: resposta?._httpErro ?? resposta?._status ?? 200,
        });

        // O SGP devolve { onu_obj, msg } quando da certo. Mas quem prova e a
        // lista, igual ao desautorizar: a ONU tem que APARECER.
        const limite = Date.now() + CONFIRMAR_ATE_MS;
        while (Date.now() < limite) {
            await new Promise(r => setTimeout(r, CONFIRMAR_CADA_MS));
            const agora = await fttx.listarOnus({ fresco: true });
            if (!agora) continue;
            const criada = agora.onus.find(o => String(o.phy_addr || '').toUpperCase() === alvo);
            if (criada) {
                return transicao(job, 'confirmado', {
                    onuId: criada.id,
                    mensagem: `ONU autorizada na PON ${criada.slot}/${criada.pon}`,
                });
            }
        }

        return transicao(job, 'nao_confirmado', {
            mensagem: 'A ONU nao apareceu na lista depois de 5 minutos. O comando NAO foi '
                + 'reenviado — confira no SGP antes de tentar de novo.',
        });
    })().catch(async e => {
        await transicao(job, 'erro', { mensagem: `Falha inesperada: ${e?.message || e}` });
    });

    return { job: publico(job) };
}

function novoJob(campos) {
    const job = {
        id: crypto.randomUUID(),
        estado: 'aceito',
        criadoEm: agoraIso(),
        ...campos,
    };
    jobs.set(job.id, job);
    return job;
}

async function executar(job, spec) {
    const resposta = await sgpGate.entrar(`fttx ${job.comando} ${job.onuId}`, () =>
        fttx.chamarFttx(spec.caminho(job.onuId), { metodo: spec.metodo })
    );

    // A partir daqui o comando FOI mandado. Nenhum caminho abaixo reenvia.
    await transicao(job, 'enviado', {
        enviadoEm: agoraIso(),
        httpStatus: resposta?._httpErro ?? resposta?._status ?? 200,
    });

    if (!spec.confirmaSumindo) return confirmarReinicio(job);
    return confirmarSumico(job);
}

// ONU "de pe" na lista: presente e com Rx numerico. Reset derruba o sinal e ele
// volta; a lista fresca e quem prova (fase D2). Se o `info_rx` do SGP nao
// acompanhar o reinicio, o job termina `nao_confirmado` com essa frase — o
// primeiro uso real (protocolo do plano) diz se o campo serve.
const dePe = (o) => Boolean(o) && o.info_rx !== null && o.info_rx !== undefined && o.info_rx !== ''
    && Number.isFinite(Number(String(o.info_rx).replace(',', '.')));

/**
 * Reset confirmado de verdade: a ONU tem que SAIR e VOLTAR. Revisao 2 do PR
 * #69, item 1: "saiu" = DUAS leituras seguidas sem a ONU/sem Rx; so depois
 * disso uma leitura de pe confirma. Qualquer outra coisa (uma leitura falha
 * sozinha, Rx que oscila) termina `nao_confirmado`.
 */
async function confirmarReinicio(job) {
    const limite = Date.now() + CONFIRMAR_ATE_MS;
    let foraSeguidas = 0;
    let caiu = false;
    while (Date.now() < limite) {
        await new Promise(r => setTimeout(r, CONFIRMAR_CADA_MS));
        const lista = await fttx.listarOnus({ fresco: true });
        if (!lista) continue;
        const onu = lista.onus.find(o => String(o.id) === String(job.onuId));
        if (!dePe(onu)) {
            foraSeguidas++;
            if (foraSeguidas >= 2) caiu = true;
            continue;
        }
        if (caiu) return transicao(job, 'confirmado', { mensagem: 'A ONU reiniciou e voltou' });
        foraSeguidas = 0;
    }
    const min = Math.round(CONFIRMAR_ATE_MS / 60000);
    return transicao(job, 'nao_confirmado', {
        mensagem: caiu
            ? `A ONU reiniciou e nao voltou em ${min} min: ir ao local (fibra/energia). O comando NAO foi reenviado.`
            : 'O SGP aceitou o reset, mas a lista nao mostrou a ONU reiniciando. O comando NAO foi reenviado — '
                + 'confira a ONU antes de tentar de novo.',
    });
}

/**
 * Confere, com leitura FRESCA, se a ONU sumiu.
 *
 * Fresca de proposito: a copia de 60s pode ser anterior ao proprio comando, e
 * decidir sobre ela daria "confirmado" falso.
 */
async function confirmarSumico(job) {
    const limite = Date.now() + CONFIRMAR_ATE_MS;

    while (Date.now() < limite) {
        await new Promise(r => setTimeout(r, CONFIRMAR_CADA_MS));

        const lista = await fttx.listarOnus({ fresco: true });
        if (!lista) continue;                        // SGP mudo agora; tenta de novo

        const aindaLa = lista.onus.some(o => String(o.id) === String(job.onuId));
        if (!aindaLa) {
            return transicao(job, 'confirmado', { mensagem: 'A ONU saiu da OLT' });
        }
    }

    return transicao(job, 'nao_confirmado', {
        mensagem: 'A ONU continua na OLT depois de 5 minutos. O comando NAO foi reenviado — '
            + 'confira no SGP antes de tentar de novo.',
    });
}

// Job terminado sai da memoria depois disto. O Firestore continua com ele —
// `consultar` cai la quando nao acha aqui, entao podar nao perde informacao.
const GUARDAR_TERMINADO_MS = 2 * 60 * 60 * 1000;

/**
 * Tira da memoria os jobs terminados ha mais de duas horas, e as chaves de
 * idempotencia que apontavam pra eles.
 *
 * Sem isso os dois Map crescem pra sempre: o processo fica meses de pe, e cada
 * clique deixa um registro que nunca sai. Nao e vazamento rapido — e por isso
 * mesmo que passa despercebido ate o container comecar a inchar sem explicacao.
 */
function podar({ guardarMs = GUARDAR_TERMINADO_MS } = {}) {
    const corte = Date.now() - guardarMs;
    const removidos = new Set();

    for (const [id, job] of jobs) {
        if (!job.terminadoEm) continue;                         // ainda rodando
        if (new Date(job.terminadoEm).getTime() > corte) continue;
        jobs.delete(id);
        removidos.add(id);
    }
    if (!removidos.size) return 0;

    for (const [chave, id] of porChave) {
        if (removidos.has(id)) porChave.delete(chave);
    }
    return removidos.size;
}

/**
 * Um job. Procura na memoria e, se ja tiver sido podado, no Firestore — quem
 * abriu o painel horas depois ainda merece saber o que aconteceu.
 */
async function consultar(id, { usuario_id } = {}) {
    // `usuario_id`: usuario com POP restrito so ve o job que ele mesmo criou.
    const dele = (j) => usuario_id === undefined || (j && j.usuario_id === usuario_id);
    const naMemoria = jobs.get(id);
    if (naMemoria) return dele(naMemoria) ? publico(naMemoria) : null;
    if (!db) return null;

    try {
        const doc = await db.collection(COLECAO).doc(id).get();
        if (!doc.exists) return null;
        const d = doc.data();
        if (!dele(d)) return null;
        return {
            id: d.id, comando: d.comando, estado: d.estado, onuId: d.onuId,
            phyAddr: d.phyAddr, login: d.login, criadoEm: d.criadoEm,
            terminadoEm: d.terminadoEm, duracaoMs: d.duracaoMs, mensagem: d.mensagem,
            ...(d.os_id ? { os_id: d.os_id } : {}),
        };
    } catch (e) {
        console.error('⚠️ FTTX: falhou lendo job do Firestore:', e?.message || e);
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

/**
 * Fecha como `indeterminado` todo job que ficou `enviado` numa execucao anterior.
 * Roda no boot: o processo morreu no meio, e o dono precisa saber que o comando
 * saiu e ninguem confirmou. Nunca reenvia.
 */
async function fecharPendentesDoBootAnterior() {
    if (!db) return 0;
    try {
        const snap = await db.collection(COLECAO)
            .where('estado', 'in', ['aceito', 'enviado'])
            .limit(50).get();
        if (snap.empty) return 0;

        for (const doc of snap.docs) {
            await doc.ref.set({
                estado: 'indeterminado',
                terminadoEm: agoraIso(),
                mensagem: 'O sistema reiniciou antes de confirmar. O comando foi enviado e nao '
                    + 'foi reenviado — confira a ONU no SGP.',
            }, { merge: true });
        }
        console.log(`🧹 FTTX: ${snap.size} job(s) do boot anterior fechados como indeterminado`);
        return snap.size;
    } catch (e) {
        console.error('⚠️ FTTX: falhou fechando jobs pendentes:', e?.message || e);
        return 0;
    }
}

module.exports = {
    COLECAO,
    COMANDOS,
    usarDb,
    usarSse,
    enfileirar,
    autorizar,
    existentePorChave,
    esperaDoReset,
    hashDoPedido,
    dePe,
    podar,
    consultar,
    listar,
    fecharPendentesDoBootAnterior,
};
