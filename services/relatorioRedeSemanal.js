// services/relatorioRedeSemanal.js
// =====================================================
// Relatorio semanal das acoes de rede (fase D5, plano acoes-do-tecnico).
// Segunda, 08:00 BRT (timer em middleware/timers.js), sobre os 7 dias antes.
//
// Fonte: a AUDITORIA (fase 'resultado', acao 'rede.*' e 'senha_pppoe.ver') —
// quem fez o que, em qual POP — mais os jobs `log_rede`/`log_fttx` que
// terminaram `nao_confirmado`, `indeterminado` ou `erro`.
//
// Quem recebe (resposta 1 do dono, 06/12/2026; flag em 08/12/2026):
//   - o dono (ADMIN_PHONE): todos os POPs;
//   - cada socio de POP (papel socio_pop, ativo, com `telefone`): SO o POP dele
//     (`pop_relatorio` do cadastro; sem ele, os `pops` especificos), e SO com
//     RELATORIO_SOCIOS_ZAP=true (padrao false: zap do bot para gente da casa vai
//     so para o ADMIN_PHONE). Sem telefone ou sem POP definido = nao recebe (e o
//     dono ve isso no dele).
//
// A semana so e MARCADA como feita depois que o envio ao dono deu certo
// (revisao do PR #69, item 13); envio que falhou tenta de novo (de hora em hora,
// e no boot, se a segunda 08:00 ja passou e a semana nao foi marcada).
// POP por id ou por nome vira sempre o NOME do sgp_pops antes de comparar (item 14).
// Semana sem nenhuma acao de rede: nada e enviado (so log) e a semana e marcada.
// =====================================================
'use strict';

const auditoria = require('./auditoria');

const COLECAO_RESERVA = 'relatorio_rede_semanal';
const PROBLEMAS = ['nao_confirmado', 'indeterminado', 'erro', 'confirmado_com_alerta'];
const SEM_POP = 'sem POP';

const ROTULO = {
    'rede.derrubar_sessao': 'derrubar sessao',
    'rede.reset_onu': 'reiniciar ONU',
    'rede.desautorizar_onu': 'desautorizar ONU',
    'rede.autorizar_onu': 'autorizar ONU',
    'rede.trocar_mac': 'trocar MAC',
    'senha_pppoe.ver': 'ver senha PPPoE',
};
const ehDeRede = (acao) => typeof acao === 'string' && (acao.startsWith('rede.') || acao === 'senha_pppoe.ver');
const diaIso = (ms) => new Date(ms).toISOString().slice(0, 10);
const brt = (iso) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? new Date(t - 3 * 3600000).toISOString().slice(0, 16).replace('T', ' ') : '?';
};

/** [inicio, fim) da semana que termina em `agora` (7 dias). */
function periodo(agora = Date.now()) {
    return { inicio: new Date(agora - 7 * 86400000).toISOString(), fim: new Date(agora).toISOString() };
}

async function registrosDaAuditoria(db, { inicio, fim }) {
    const saida = [];
    const ini = Date.parse(inicio);
    const ate = Date.parse(fim);
    for (let t = Date.parse(`${diaIso(ini)}T00:00:00Z`); t < ate; t += 86400000) {
        for (const r of await auditoria.registrosDoDia(db, diaIso(t))) {
            if (r.fase !== 'resultado' || !ehDeRede(r.acao)) continue;
            if (String(r.quando) < inicio || String(r.quando) >= fim) continue;
            saida.push(r);
        }
    }
    return saida;
}

// Revisao 2 do PR #69, item 11: falha de LEITURA nunca vira "nenhuma acao" —
// lanca, e a semana fica pendente para nova tentativa.
async function jobsComProblema(db, colecao, { inicio, fim }) {
    const snap = await db.collection(colecao).where('criadoEm', '>=', inicio).where('criadoEm', '<', fim).limit(1000).get();
    return snap.docs.map((d) => d.data() || {}).filter((j) => PROBLEMAS.includes(j.estado));
}

/** id do POP -> nome (sgp_pops). Lanca se a leitura falhar (item 11). */
async function nomesDePop(db) {
    const mapa = new Map();
    const snap = await db.collection('sgp_pops').orderBy('__name__').limit(200).get();
    for (const d of snap.docs) {
        const x = d.data() || {};
        const nome = x.pop ?? x.nome;
        if (!nome) continue;
        mapa.set(String(d.id), String(nome));
        if (x.id !== undefined && x.id !== null) mapa.set(String(x.id), String(nome));
    }
    return mapa;
}
const canonPop = (mapa, pop) => (pop === undefined || pop === null || pop === '' ? null : (mapa.get(String(pop).trim()) || String(pop).trim()));

/** { [pop]: { acoes, ok, erro, porAcao, porPessoa, problemas } } */
async function montar(db, agora = Date.now(), nomes = null) {
    const p = periodo(agora);
    const mapa = nomes || await nomesDePop(db);
    const porPop = {};
    const doPop = (bruto) => {
        const pop = canonPop(mapa, bruto);
        const k = pop ? String(pop) : SEM_POP;
        porPop[k] = porPop[k] || { acoes: 0, ok: 0, erro: 0, porAcao: {}, porPessoa: {}, problemas: [] };
        return porPop[k];
    };
    for (const r of await registrosDaAuditoria(db, p)) {
        const g = doPop(r.pop);
        g.acoes++;
        if (r.resultado === 'ok') g.ok++; else g.erro++;
        const acao = ROTULO[r.acao] || r.acao;
        g.porAcao[acao] = (g.porAcao[acao] || 0) + 1;
        const quem = r.nome || r.usuario_id || '?';
        g.porPessoa[quem] = (g.porPessoa[quem] || 0) + 1;
    }
    for (const [colecao, rotulo] of [['log_rede', 'rede'], ['log_fttx', 'ONU']]) {
        for (const j of await jobsComProblema(db, colecao, p)) {
            doPop(j.pop).problemas.push({
                quando: j.criadoEm, estado: j.estado, tipo: `${rotulo} ${j.tipo || j.comando || ''}`.trim(),
                login: j.login || null, quem: j.usuario_nome || null, mensagem: j.mensagem ? String(j.mensagem).slice(0, 120) : null,
            });
        }
    }
    return { periodo: p, porPop };
}

function textoDoPop(pop, g) {
    const linhas = [`*${pop}* — ${g.acoes} acao(oes) de rede${g.erro ? ` (${g.erro} recusada/erro)` : ''}`];
    const acoes = Object.entries(g.porAcao).sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a}: ${n}`);
    if (acoes.length) linhas.push(`  ${acoes.join(' · ')}`);
    const pessoas = Object.entries(g.porPessoa).sort((a, b) => b[1] - a[1]).map(([q, n]) => `${q} (${n})`);
    if (pessoas.length) linhas.push(`  Quem: ${pessoas.join(', ')}`);
    if (g.problemas.length) {
        linhas.push(`  ⚠️ ${g.problemas.length} sem confirmacao:`);
        for (const x of g.problemas.slice(0, 10)) {
            linhas.push(`   - ${brt(x.quando)} ${x.tipo}${x.login ? ` ${x.login}` : ''}: ${x.estado}${x.quem ? ` (${x.quem})` : ''}`);
        }
    }
    return linhas.join('\n');
}

function cabecalho({ inicio, fim }) {
    return `📡 *Acoes de rede da semana* (${brt(inicio).slice(0, 10)} a ${brt(fim).slice(0, 10)})`;
}

/** Socios ativos com telefone e o(s) POP(s) de cada um, ja como nome (sem POP definido = lista vazia). */
async function socios(db, mapa = new Map()) {
    const snap = await db.collection('usuarios').orderBy('login').limit(200).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((u) => u.ativo !== false && Array.isArray(u.papeis) && u.papeis.includes('socio_pop'))
        .map((u) => {
            const especificos = Array.isArray(u.pops) ? u.pops.filter((x) => x && x !== '*') : [];
            const pops = (u.pop_relatorio ? [String(u.pop_relatorio)] : especificos).map((x) => canonPop(mapa, x)).filter(Boolean);
            return { id: u.id, nome: u.nome || u.id, telefone: u.telefone || null, pops };
        });
}

/** Envio aos socios de POP pelo WhatsApp: desligado por padrao (08/12/2026). */
const sociosLigados = () => process.env.RELATORIO_SOCIOS_ZAP === 'true';

const mesmoPop = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** Tudo que o relatorio precisa ler. Qualquer leitura que falhe LANCA (item 11). */
async function prepararSemana(db, agora) {
    const mapa = await nomesDePop(db);
    const { periodo: p, porPop } = await montar(db, agora, mapa);
    const pops = Object.keys(porPop).sort();
    const total = pops.reduce((s, k) => s + porPop[k].acoes + porPop[k].problemas.length, 0);
    const lista = total && sociosLigados() ? await socios(db, mapa) : [];
    return { p, porPop, pops, total, lista };
}

function textoParaDono(prep) {
    const { p, porPop, pops, lista } = prep;
    const semEnvio = lista.filter((s) => !s.telefone || !s.pops.length).map((s) => `${s.nome} (${!s.telefone ? 'sem telefone' : 'sem POP definido'})`);
    let texto = `${cabecalho(p)}\n\n${pops.map((k) => textoDoPop(k, porPop[k])).join('\n\n')}`;
    if (semEnvio.length) texto += `\n\nSocio(s) que nao receberam: ${semEnvio.join(', ')}.`;
    return texto;
}

function textoParaSocio(prep, s) {
    const dele = prep.pops.filter((k) => s.pops.some((x) => mesmoPop(x, k)));
    const corpo = dele.length
        ? dele.map((k) => textoDoPop(k, prep.porPop[k])).join('\n\n')
        : `Nenhuma acao de rede no(s) POP(s) ${s.pops.join(', ')} nesta semana.`;
    return { texto: `${cabecalho(prep.p)}\n\n${corpo}`, pops: dele };
}

/**
 * Resultado de um envio: 'ok' (entregue), 'talvez' (timeout: pode ter saido —
 * marca e NAO reenvia, revisao 2 item 10), 'falhou' (certeza de que nao saiu).
 */
function resultadoDoEnvio(r) {
    if ((r?.whatsapp ?? 0) > 0) return 'ok';
    if ((r?.talvez ?? 0) > 0) return 'talvez';
    if (r?.destinos === 0 && !r?.sem_cliente) return 'ok';   // ninguem configurado: nada a mandar
    return 'falhou';
}

// Marca que nao conseguiu ser gravada fica aqui e e regravada na proxima rodada
// SEM reenviar a mensagem (revisao 2, item 10).
const marcasPendentes = new Map();   // semana -> campos

async function gravarMarca(db, semana, campos) {
    const tudo = { ...(marcasPendentes.get(semana) || {}), ...campos };
    for (let tentativa = 0; tentativa < 3; tentativa++) {
        try {
            await db.collection(COLECAO_RESERVA).doc(semana).set(tudo, { merge: true });
            marcasPendentes.delete(semana);
            return true;
        } catch (e) {
            console.error('⚠️ relatorio de rede: falhou gravando a marca da semana:', e.message);
        }
    }
    marcasPendentes.set(semana, tudo);
    return false;
}

async function lerSemana(db, semana) {
    const d = await db.collection(COLECAO_RESERVA).doc(semana).get();
    return { ...(d.exists ? d.data() || {} : {}), ...(marcasPendentes.get(semana) || {}) };
}

const campoSocio = (id) => `socio_enviado__${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}`;

/** Segunda-feira (AAAA-MM-DD, BRT) da semana de `agora`. */
function chaveDaSemana(agora = Date.now()) {
    const d = new Date(agora - 3 * 3600000);
    const dow = (d.getUTCDay() + 6) % 7;            // 0 = segunda
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

/** Segunda 08:00 BRT (ms) da semana de `agora`. */
function segunda8hDaSemana(agora = Date.now()) {
    return Date.parse(`${chaveDaSemana(agora)}T11:00:00.000Z`);
}


/** Proxima segunda 08:00 BRT, em ms a partir de `agora`. */
function msAteProximaSegunda8h(agora = Date.now()) {
    const br = new Date(agora - 3 * 3600000);
    const alvo = new Date(br);
    alvo.setUTCHours(8, 0, 0, 0);
    const dow = (br.getUTCDay() + 6) % 7;
    let dias = (7 - dow) % 7;
    if (dias === 0 && alvo <= br) dias = 7;
    alvo.setUTCDate(alvo.getUTCDate() + dias);
    return alvo.getTime() - br.getTime();
}

let rodando = false;

/**
 * Roda o relatorio da semana de `agora` se a segunda 08:00 ja passou e a semana
 * nao esta feita. Marcas por etapa (revisao 2, item 10):
 *   dono_enviado_em        logo depois do envio ao dono (antes dos socios);
 *   socio_enviado__<id>    por socio, logo depois de cada envio;
 *   feito_em               quando dono e todos os socios estao marcados.
 * Timeout = "talvez enviado": marca e nao reenvia. Falha certa ou leitura que
 * falhou = `pendente: true` (tentar de novo mais tarde), sem repetir quem ja recebeu.
 */
async function rodar(db, { enviar, agora = Date.now() } = {}) {
    const semana = chaveDaSemana(agora);
    const horaDoRelatorio = segunda8hDaSemana(agora);
    if (agora < horaDoRelatorio) return { enviado: false, motivo: 'antes_da_hora' };
    if (rodando) return { enviado: false, motivo: 'em_andamento' };
    rodando = true;
    try {
        let estado;
        let prep;
        try {
            estado = await lerSemana(db, semana);
            if (estado.feito_em) {
                if (marcasPendentes.has(semana)) await gravarMarca(db, semana, {});
                return { enviado: false, motivo: 'ja_feito' };
            }
            // O periodo e sempre os 7 dias antes da segunda 08:00, mesmo rodando atrasado.
            prep = await prepararSemana(db, horaDoRelatorio);
        } catch (e) {
            console.error('⚠️ Relatorio semanal de rede: leitura falhou — semana fica pendente:', e.message);
            return { enviado: false, motivo: 'leitura_falhou', pendente: true };
        }

        if (!prep.total) {
            console.log('📡 Relatorio semanal de rede: nenhuma acao de rede na semana — nada enviado');
            await gravarMarca(db, semana, { feito_em: new Date().toISOString(), motivo: 'sem_acoes' });
            return { enviado: false, motivo: 'sem_acoes', pops: [] };
        }

        const envios = [];
        if (!estado.dono_enviado_em) {
            const r = await enviar(textoParaDono(prep), { paraDono: true });
            const res = resultadoDoEnvio(r);
            if (res === 'falhou') {
                console.error('⚠️ Relatorio semanal de rede: o dono nao recebeu — tenta de novo depois');
                return { enviado: false, motivo: 'dono_nao_recebeu', pendente: true, pops: prep.pops };
            }
            await gravarMarca(db, semana, { dono_enviado_em: new Date().toISOString(), dono_talvez: res === 'talvez' });
            envios.push({ para: 'dono', pops: prep.pops, resultado: res });
        }

        let faltam = 0;
        for (const s of prep.lista) {
            if (!s.telefone || !s.pops.length) continue;
            const campo = campoSocio(s.id);
            if (estado[campo]) continue;
            const { texto, pops } = textoParaSocio(prep, s);
            const res = resultadoDoEnvio(await enviar(texto, { numeros: [s.telefone] }));
            if (res === 'falhou') { faltam++; continue; }
            await gravarMarca(db, semana, { [campo]: new Date().toISOString() });
            envios.push({ para: s.id, pops, resultado: res });
        }
        if (faltam) {
            console.error(`⚠️ Relatorio semanal de rede: ${faltam} socio(s) nao receberam — tenta de novo so para eles`);
            return { enviado: true, pendente: true, pops: prep.pops, envios };
        }
        await gravarMarca(db, semana, { feito_em: new Date().toISOString(), motivo: 'enviado', pops: prep.pops });
        console.log(`📡 Relatorio semanal de rede: ${envios.length} envio(s), ${prep.pops.length} POP(s)`);
        return { enviado: true, pops: prep.pops, envios };
    } finally {
        rodando = false;
    }
}

module.exports = {
    montar, rodar, prepararSemana, periodo, chaveDaSemana, segunda8hDaSemana, msAteProximaSegunda8h, textoDoPop, socios,
    nomesDePop, sociosLigados, COLECAO_RESERVA, PROBLEMAS, _limparMarcasPendentes: () => marcasPendentes.clear(),
};
