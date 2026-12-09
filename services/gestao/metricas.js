// services/gestao/metricas.js
// =====================================================
// Metricas do Painel Cockpit por POP — SOMENTE LEITURA, em cima da copia diaria
// do SGP. Nada aqui chama o SGP, a OLT ou escreve no banco.
//
// De onde vem cada numero:
//   - online:        `sgp_espelho/sessoes.por_pop` (foto das sessoes PPPoE ativas
//                    tirada na rodada das 03:30). NAO e "agora": a resposta leva
//                    `sessoes_em` pra a tela dizer de quando e.
//   - ativos/suspensos/contratos: `sgp_contratos.status` (Ativo | Suspenso | Cancelado).
//   - inadimplentes: contratos NAO cancelados com ao menos um titulo `aberto`
//                    vencido ha MAIS de 5 dias (a mesma regua do alerta do painel).
//                    `valor_vencido` soma esses titulos.
//   - recebido_mes:  titulos `pago` com `dataPagamento` no mes corrente (BRT).
//                    So o que passou pelo SGP; baixa feita so no painel nao entra.
//
// Custo: le os contratos (~800) e os titulos abertos (~1000) e pagos do mes.
// Por isso o resultado fica em cache ate a copia rodar de novo ou o dia virar
// (a regua dos 5 dias depende de hoje). Chave: `ultima_rodada.concluida_em` + dia.
//
// Quedas hoje, ONUs com sinal critico e serie online 24h vem da coleta de rede
// (services/redeOnline.js, REDE_ONLINE_ENABLED): ficam em `sem_dado` enquanto ela
// estiver desligada ou sem dado. Com ela ligada e foto com menos de 15 min, o
// `online` passa a ser ao vivo (`online_origem:'ao_vivo'`). Ver services/gestao/rede.js.
// =====================================================
'use strict';

const LOTE = 500;
const TETO_LOTES = 20;            // 10 mil documentos: muito acima da base (~4 mil titulos)
const TETO_PAGOS_MES = 3000;
const LIMITE_POPS = 50;
const DIAS_TOLERANCIA = 5;
const SEM_DADO = ['quedas_hoje', 'onus_criticas', 'serie_online_24h'];

const normal = (v) => String(v ?? '').trim().toLowerCase();
const ehCancelado = (status) => normal(status) === 'cancelado';
const ehSuspenso = (status) => normal(status) === 'suspenso';
const ehAtivo = (status) => ['ativo', '1'].includes(normal(status));

function diaBRT(agoraMs) {
    return new Date(agoraMs - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
}

/** Dia (AAAA-MM-DD) `n` dias antes de `dia`, sem fuso no meio. */
function diasAntes(dia, n) {
    const d = new Date(`${dia}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().split('T')[0];
}

function inicioDoMes(dia) {
    return `${dia.slice(0, 7)}-01`;
}

function inicioDoProximoMes(dia) {
    const [a, m] = dia.split('-').map(Number);
    return m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
}

const numero = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const centavos = (v) => Math.round(v * 100) / 100;

/** Paginacao por documentId com teto: nunca scan sem limit. */
async function lerPaginado(montar, campos) {
    const docs = [];
    let cursor = null;
    for (let i = 0; i < TETO_LOTES; i++) {
        let q = montar().orderBy('__name__');
        if (campos) q = q.select(...campos);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(LOTE).get();
        docs.push(...snap.docs);
        if (snap.size < LOTE) return { docs, truncado: false };
        cursor = snap.docs[snap.docs.length - 1].id;
    }
    return { docs, truncado: true };
}

async function lerDoc(db, colecao, id) {
    const d = await db.collection(colecao).doc(id).get();
    return d.exists ? (d.data() || {}) : null;
}

function popVazio(id, nome) {
    return {
        id, nome,
        online: null, ativos: 0, suspensos: 0, contratos: 0,
        inadimplentes: 0, valor_vencido: 0, recebido_mes: 0, pagamentos_mes: 0,
    };
}

/**
 * Calcula as metricas sem cache. `agora` (ms) so pra teste.
 * Devolve { pops, totais, copia_em, sessoes_em, mes, sem_dado, truncado }.
 */
async function calcularMetricas(db, { agora = Date.now() } = {}) {
    const hoje = diaBRT(agora);
    const corte = diasAntes(hoje, DIAS_TOLERANCIA);   // venceu ANTES disto = mais de 5 dias
    const mesIni = inicioDoMes(hoje);
    const mesFim = inicioDoProximoMes(hoje);

    const [popsSnap, sessoes, rodada] = await Promise.all([
        db.collection('sgp_pops').limit(LIMITE_POPS).get(),
        lerDoc(db, 'sgp_espelho', 'sessoes'),
        lerDoc(db, 'sgp_espelho', 'ultima_rodada'),
    ]);

    const porId = new Map();
    const porNome = new Map();
    for (const d of popsSnap.docs) {
        const dados = d.data() || {};
        const id = String(dados.id ?? d.id);
        const nome = String(dados.pop ?? dados.nome ?? d.id);
        const p = popVazio(dados.id ?? d.id, nome);
        porId.set(id, p);
        porId.set(String(d.id), p);
        porNome.set(nome, p);
    }
    const semPop = popVazio(null, 'sem_pop');

    // Contratos: status e POP. Mapa contrato -> { pop, cancelado } pros titulos.
    const contratos = await lerPaginado(() => db.collection('sgp_contratos'), ['pop_id', 'status']);
    const doContrato = new Map();
    for (const d of contratos.docs) {
        const c = d.data() || {};
        const p = porId.get(String(c.pop_id)) || semPop;
        p.contratos++;
        if (ehAtivo(c.status)) p.ativos++;
        else if (ehSuspenso(c.status)) p.suspensos++;
        doContrato.set(String(d.id), { pop: p, cancelado: ehCancelado(c.status) });
    }

    // Titulos abertos vencidos ha mais de 5 dias, de contrato nao cancelado.
    const abertos = await lerPaginado(
        () => db.collection('sgp_titulos').where('status', '==', 'aberto'),
        ['clienteContrato', 'dataVencimento', 'valor', 'valorCorrigido'],
    );
    const devedores = new Map();   // pop -> Set de contratos
    for (const d of abertos.docs) {
        const t = d.data() || {};
        const venc = String(t.dataVencimento || '');
        if (!venc || venc >= corte) continue;
        const k = doContrato.get(String(t.clienteContrato ?? ''));
        if (!k || k.cancelado) continue;
        k.pop.valor_vencido += numero(t.valorCorrigido) || numero(t.valor);
        if (!devedores.has(k.pop)) devedores.set(k.pop, new Set());
        devedores.get(k.pop).add(String(t.clienteContrato));
    }
    for (const [p, set] of devedores) p.inadimplentes = set.size;

    // Pagos no mes corrente (BRT).
    const pagosSnap = await db.collection('sgp_titulos')
        .where('dataPagamento', '>=', mesIni)
        .where('dataPagamento', '<', mesFim)
        .select('status', 'clienteContrato', 'valorPago')
        .limit(TETO_PAGOS_MES)
        .get();
    for (const d of pagosSnap.docs) {
        const t = d.data() || {};
        if (normal(t.status) !== 'pago') continue;
        const k = doContrato.get(String(t.clienteContrato ?? ''));
        const p = k ? k.pop : semPop;
        p.recebido_mes += numero(t.valorPago);
        p.pagamentos_mes++;
    }

    // Online: a foto das sessoes vem por nome de POP.
    const online = sessoes?.por_pop || null;
    if (online) {
        for (const [nome, qtd] of Object.entries(online)) {
            const p = porNome.get(nome);
            if (p) p.online = numero(qtd);
        }
        for (const p of porNome.values()) if (p.online === null) p.online = 0;
    }

    const pops = [...porNome.values()].sort((a, b) => a.nome.localeCompare(b.nome));
    for (const p of [...pops, semPop]) {
        p.valor_vencido = centavos(p.valor_vencido);
        p.recebido_mes = centavos(p.recebido_mes);
    }

    const soma = (campo) => [...pops, semPop].reduce((s, p) => s + (p[campo] || 0), 0);
    const totais = {
        online: online ? numero(sessoes.total) : null,
        ativos: soma('ativos'),
        suspensos: soma('suspensos'),
        contratos: soma('contratos'),
        inadimplentes: soma('inadimplentes'),
        valor_vencido: centavos(soma('valor_vencido')),
        recebido_mes: centavos(soma('recebido_mes')),
        pagamentos_mes: soma('pagamentos_mes'),
    };

    const temSemPop = semPop.contratos || semPop.pagamentos_mes;
    return {
        pops,
        ...(temSemPop ? { sem_pop: semPop } : {}),
        totais,
        copia_em: rodada?.concluida_em ?? null,
        sessoes_em: sessoes?.atualizado_em ?? null,
        hoje,
        mes: hoje.slice(0, 7),
        tolerancia_dias: DIAS_TOLERANCIA,
        sem_dado: SEM_DADO,
        truncado: contratos.truncado || abertos.truncado || pagosSnap.size >= TETO_PAGOS_MES,
    };
}

// Cache em memoria: a copia muda 1x por dia; recalcular a cada F5 do painel
// custaria ~2 mil leituras no Firestore por chamada.
let cache = null;   // { chave, valor }

/**
 * Metricas com cache. A chave e a rodada da copia + o dia BRT: 1 leitura
 * (`ultima_rodada`) por chamada quando nada mudou.
 */
async function metricasPainel(db, { agora = Date.now() } = {}) {
    const rodada = await lerDoc(db, 'sgp_espelho', 'ultima_rodada');
    const chave = `${rodada?.concluida_em ?? 'sem_rodada'}|${diaBRT(agora)}`;
    let saida;
    if (cache && cache.chave === chave) saida = { ...cache.valor, cache: true };
    else {
        const valor = await calcularMetricas(db, { agora });
        cache = { chave, valor };
        saida = { ...valor, cache: false };
    }
    // Coleta de rede (Fase B): online ao vivo, quedas, serie 24h e ONUs criticas.
    // Fora do cache pesado (que segue amarrado a copia). Flag desligada: resposta
    // identica a de antes.
    if (!require('../redeOnline').habilitado()) return saida;
    return require('./rede').camposMetricas(db, saida, { agora });
}

function limparCache() { cache = null; }

module.exports = {
    metricasPainel,
    calcularMetricas,
    limparCache,
    DIAS_TOLERANCIA,
    SEM_DADO,
};
