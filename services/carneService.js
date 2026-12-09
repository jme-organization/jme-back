// services/carneService.js
'use strict';

// =====================================================
// CARNE QUE NAO PODE ACABAR
//
// O SGP emite o carne inteiro de uma vez: um cliente em dia aparece com varios
// titulos "abertos" com vencimento la na frente. Quando esses titulos ACABAM, o
// cliente fica sem boleto — e sem boleto nao ha cobranca, nem PIX, nem baixa
// automatica do GerenciaNet. Nas palavras do dono: "as vezes nem crio carne de
// clientes quando eles acabam".
//
// A geracao usa o endpoint oficial de mensalidade:
//   POST /api/ura/cliente/mensalidade/avulsa/add/  { contrato, ano, mes }
// O VALOR nao e informado: quem manda e o contrato no SGP. Por construcao, a
// mensalidade nova sai com o mesmo valor das que ja foram pagas — que e o
// "mantendo o padrao dos carnes que ja foram pagos" do pedido.
//
// DUAS TRAVAS, de proposito:
//   1. `simular: true` devolve exatamente o que seria criado, sem criar nada.
//   2. a geracao automatica nasce DESLIGADA (config/carne_auto). Chamada de
//      escrita cria documento financeiro de verdade, e a licao de 05/09/2026
//      esta no STATE: "chamada de escrita nao se usa pra investigar".
//
// Plano: .specs/planos/atendimento-e-carne.md
// =====================================================

const sgp = require('./sgpService');

const LIMIAR_PADRAO = 2;      // <= 2 meses futuros em aberto = carne acabando
const QUANTIDADE_PADRAO = 10; // quantos meses gerar de uma vez
const TETO_QUANTIDADE = 12;   // ninguem gera dois anos por engano

const hojeBRT = () => new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];

/** 'AAAA-MM-DD' -> { ano, mes } */
function competenciaDe(dataISO) {
    const m = String(dataISO || '').match(/^(\d{4})-(\d{2})/);
    return m ? { ano: Number(m[1]), mes: Number(m[2]) } : null;
}

const chaveComp = (ano, mes) => `${ano}-${String(mes).padStart(2, '0')}`;

/** Soma meses a uma competencia, virando o ano quando passa de dezembro. */
function somarMeses(ano, mes, n) {
    const total = (ano * 12) + (mes - 1) + n;
    return { ano: Math.floor(total / 12), mes: (total % 12) + 1 };
}

/**
 * Retrato do carne de um cliente a partir dos titulos que o SGP devolveu.
 *
 * Conta so o que ainda NAO venceu: titulo vencido e divida, nao carne. Um
 * inadimplente com 5 boletos atrasados e zero futuros tem, sim, o carne
 * acabando — e some da lista quem esta em dia com 10 meses pela frente.
 */
function diagnosticar(titulos, hojeISO = null) {
    const hoje = hojeISO || hojeBRT();
    const lista = Array.isArray(titulos) ? titulos : [];

    const abertos = lista.filter(t => t.status === sgp.TITULO_ABERTO);
    const futuros = abertos
        .filter(t => String(t.dataVencimento) > hoje)
        .sort((a, b) => String(a.dataVencimento).localeCompare(String(b.dataVencimento)));

    // Competencias que JA existem (aberto, pago ou o que for): nao se gera duas
    // vezes o mesmo mes. Idempotencia e o que permite apertar o botao de novo
    // sem medo depois de um erro no meio do caminho.
    const existentes = new Set();
    lista.forEach(t => {
        const c = competenciaDe(t.dataVencimento);
        if (c) existentes.add(chaveComp(c.ano, c.mes));
    });

    // O valor que interessa e o do ULTIMO carne que teve baixa — nao a media,
    // nem a moda. O dono explicou por que: o valor que vale e o que ELE colocou
    // quando gerou o carne, e o cliente segue pagando aquilo. Um titulo
    // proporcional antigo (o Venicius tinha R$ 38,33 de primeiro mes) nao pode
    // virar a referencia de um carne novo que sempre foi R$ 50 ou R$ 60.
    const pagos = lista
        .filter(t => t.status === sgp.TITULO_PAGO && Number(t.valor))
        .sort((a, b) => String(b.dataPagamento || b.dataVencimento || '')
            .localeCompare(String(a.dataPagamento || a.dataVencimento || '')));

    const valorUltimoPago = pagos.length ? Number(pagos[0].valor) : null;
    const ultimoPagoEm = pagos.length ? (pagos[0].dataPagamento || pagos[0].dataVencimento || null) : null;

    // A REFERENCIA do carne e o titulo em ABERTO mais recente, nao o ultimo
    // pago. O caso do Venicius (06/09/2026) mostrou a diferenca: ele pagou um
    // proporcional de R$ 38,33 no primeiro mes, mas o carne dele e R$ 50 — e e
    // 50 que o SGP ja esta cobrando nos titulos seguintes. Sem titulo aberto,
    // cai pro ultimo pago; sem nenhum dos dois, nao ha referencia.
    const abertosOrdenados = [...abertos]
        .filter(t => Number(t.valor))
        .sort((a, b) => String(b.dataVencimento || '').localeCompare(String(a.dataVencimento || '')));
    const valorReferencia = abertosOrdenados.length
        ? Number(abertosOrdenados[0].valor)
        : valorUltimoPago;

    // A moda continua junto, mas so como conferencia: quando ela concorda com o
    // ultimo pago, o valor e o de sempre; quando discorda, o painel avisa.
    let valorPadrao = valorUltimoPago;
    if (pagos.length > 1) {
        const contagem = new Map();
        pagos.forEach(t => { const v = Number(t.valor); contagem.set(v, (contagem.get(v) || 0) + 1); });
        valorPadrao = [...contagem.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    }

    return {
        futuros: futuros.length,
        ultimoVencimento: futuros.length ? futuros[futuros.length - 1].dataVencimento : null,
        vencidosEmAberto: abertos.length - futuros.length,
        valorPadrao,
        valorUltimoPago,
        valorReferencia,
        ultimoPagoEm,
        pagosContados: pagos.length,
        existentes,
    };
}

/**
 * Quais competencias gerar: continua de onde o carne parou, pulando o que ja
 * existe. Se nao ha nenhum titulo futuro, comeca no proximo mes.
 */
function competenciasAGerar(diag, quantidade = QUANTIDADE_PADRAO, hojeISO = null) {
    const hoje = hojeISO || hojeBRT();
    // Quantidade ausente vira o padrao; quantidade ZERO gera zero. A diferenca
    // importa: um `0` vindo da tela por engano nao pode virar dez cobrancas.
    const pedido = Number(quantidade);
    const qtd = Math.min(Number.isFinite(pedido) ? Math.max(0, pedido) : QUANTIDADE_PADRAO, TETO_QUANTIDADE);
    if (qtd === 0) return [];

    const base = diag.ultimoVencimento ? competenciaDe(diag.ultimoVencimento) : competenciaDe(hoje);
    if (!base) return [];

    const saida = [];
    // Anda no maximo o dobro pra frente: sem esse teto, um carne com buracos
    // faria o laco procurar competencia livre pra sempre.
    for (let passo = 1; saida.length < qtd && passo <= qtd * 2 + 1; passo++) {
        const c = somarMeses(base.ano, base.mes, passo);
        const chave = chaveComp(c.ano, c.mes);
        if (diag.existentes.has(chave)) continue;
        saida.push({ ...c, competencia: chave });
    }
    return saida;
}

/**
 * Gera as proximas mensalidades de UM contrato.
 * `simular: true` (o padrao) nao chama o SGP: so devolve o que faria.
 */
async function gerarProximas(contratoId, { quantidade = QUANTIDADE_PADRAO, simular = true, titulos = null, gerarPix = true } = {}) {
    if (!contratoId) return { ok: false, erro: 'contrato não informado' };
    if (!sgp.sgpAtivo()) return { ok: false, erro: 'integração com o SGP desligada no servidor' };

    const lista = titulos || [];
    const diag = diagnosticar(lista);
    const alvos = competenciasAGerar(diag, quantidade);
    if (!alvos.length) return { ok: true, simulado: simular, criadas: [], erros: [], diagnostico: resumoPublico(diag) };

    if (simular) {
        return { ok: true, simulado: true, criadas: alvos.map(a => ({ ...a, status: 'seria criada' })), erros: [], diagnostico: resumoPublico(diag) };
    }

    const criadas = [];
    const erros = [];
    for (const alvo of alvos) {
        // Em serie de proposito: sao documentos financeiros, e um erro no meio
        // tem que parar de fazer estrago, nao continuar em paralelo.
        const r = await sgp.gerarMensalidade(contratoId, alvo.ano, alvo.mes, { gerarPix });
        if (r?.ok) criadas.push({ ...alvo, status: 'criada', tituloId: r.tituloId || null });
        else {
            erros.push({ ...alvo, erro: r?.erro || 'falha desconhecida' });
            break;
        }
    }
    return { ok: erros.length === 0, simulado: false, criadas, erros, diagnostico: resumoPublico(diag) };
}

/** O diagnostico sem o Set (que nao vira JSON). */
function resumoPublico(diag) {
    return {
        futuros: diag.futuros,
        ultimoVencimento: diag.ultimoVencimento,
        vencidosEmAberto: diag.vencidosEmAberto,
        valorPadrao: diag.valorPadrao,
        valorUltimoPago: diag.valorUltimoPago,
        valorReferencia: diag.valorReferencia,
        ultimoPagoEm: diag.ultimoPagoEm,
    };
}

/**
 * O valor que o SGP vai usar de fato: o do CONTRATO.
 *
 * `mensalidade/avulsa/add` nao aceita valor — quem manda e o plano do contrato.
 * O plano vem como texto ("R$ 50,00 - Cabeado"), entao o numero sai dali.
 * Serve pra tela avisar ANTES de gerar quando o contrato e o ultimo pago nao
 * batem: o dono ajusta o contrato no SGP, ou gera sabendo o que vai sair.
 */
function valorDoPlano(planoTexto) {
    const m = String(planoTexto || '').match(/R\$\s*([\d.]+),(\d{2})/);
    if (m) return Number(`${m[1].replace(/\./g, '')}.${m[2]}`);
    const simples = String(planoTexto || '').match(/R\$\s*(\d+)/);
    return simples ? Number(simples[1]) : null;
}

/** Lê o interruptor da geração automática (nasce desligado). */
async function autoLigado(db) {
    try {
        const doc = await db.collection('config').doc('carne_auto').get();
        return doc.exists ? Boolean(doc.data().valor) : false;
    } catch (_) {
        return false;
    }
}

/**
 * Reserva a rodada automatica do dia. Devolve `true` so pra quem reservou.
 *
 * Existe porque o timer da renovacao e um `setTimeout` de 10 minutos no BOOT:
 * em 07/09/2026 um redeploy disparou a geracao 10 minutos depois de subir, e
 * nao no horario previsto. Isso escreve documento financeiro DE VERDADE no SGP,
 * entao um dia de deploys repetidos era um dia de rodadas repetidas. Nao
 * duplicava boleto (gerarProximas pula competencia que ja existe), mas
 * dependia dessa checagem la na ponta pra nao duplicar — proteger aqui e mais
 * barato e mais claro.
 *
 * A reserva vem ANTES da rodada. Se a rodada falhar no meio, o dia esta gasto e
 * a proxima tentativa e amanha: carne acaba em escala de mes, e repetir escrita
 * financeira e pior que atrasar um dia.
 */
async function reservarRodadaDoDia(db) {
    const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0]; // BRT
    const ref = db.collection('config').doc('carne_auto_rodada');
    try {
        return await db.runTransaction(async (t) => {
            const doc = await t.get(ref);
            if (doc.exists && doc.data().dia === hoje) return false;
            t.set(ref, { dia: hoje, reservado_em: new Date().toISOString() }, { merge: true });
            return true;
        });
    } catch (e) {
        // Sem conseguir reservar, NAO roda. Falha de leitura nao pode virar
        // permissao pra escrever no financeiro.
        console.error('⚠️ carne auto: nao consegui reservar a rodada do dia —', e.message);
        return false;
    }
}

async function definirAuto(db, ligado) {
    await db.collection('config').doc('carne_auto').set({
        valor: Boolean(ligado),
        atualizado_em: new Date().toISOString(),
    }, { merge: true });
}

/** O que o painel lê: a lista de quem está acabando, montada pelo sync. */
async function lerRenovacao(db) {
    try {
        const doc = await db.collection('config').doc('carne_renovacao').get();
        if (!doc.exists) return { clientes: [], lido_em: null };
        return doc.data();
    } catch (_) {
        return { clientes: [], lido_em: null };
    }
}

async function gravarRenovacao(db, clientes) {
    await db.collection('config').doc('carne_renovacao').set({
        clientes: clientes.slice(0, 200),
        total: clientes.length,
        lido_em: new Date().toISOString(),
    });
}


/**
 * Marca (ou desmarca) um cliente como LIBERADO do carne.
 *
 * Nem todo carne vazio e esquecimento: tem cliente que e cortesia, isento,
 * funcionario, ou combinou pagar de outro jeito. Antes disso existir, esse
 * cliente aparecia todo dia na lista de "carne acabando" e a lista virava
 * ruido — e lista que sempre tem gente que nao e problema para de ser lida.
 *
 * Fica no proprio cliente (nao na lista, que e regenerada a cada sincronizacao)
 * para sobreviver a qualquer rodada e valer tambem para a geracao automatica.
 */
async function liberar(db, clienteId, { liberado = true, motivo = null } = {}) {
    if (!clienteId) return { ok: false, erro: 'cliente nao informado' };
    const agoraISO = new Date().toISOString();
    await db.collection('clientes').doc(String(clienteId)).set({
        carne_liberado: Boolean(liberado),
        carne_liberado_em: liberado ? agoraISO : null,
        carne_liberado_motivo: liberado ? (motivo || null) : null,
    }, { merge: true });
    return { ok: true, liberado: Boolean(liberado) };
}

// Cliente cujo carne e emitido direto na Efi (`carne_origem: 'efi'`). O fluxo
// legado do SGP nunca pode gerar boleto pra ele: o cliente receberia dois por mes.
function carneEmitidoPelaEfi(cliente) {
    return cliente?.carne_origem === 'efi';
}

// Tira da lista quem tem carne na Efi. Le o estado ATUAL do cliente (doc por id,
// sem varredura): a lista guardada pode ser de antes da migracao.
async function removerCarneEfi(db, clientes) {
    const lista = Array.isArray(clientes) ? clientes : [];
    const comId = lista.filter(c => c.id);
    if (!comId.length) return lista;
    try {
        const docs = await db.getAll(...comId.map(c => db.collection('clientes').doc(String(c.id))));
        const efi = new Set(docs.filter(d => d.exists && carneEmitidoPelaEfi(d.data())).map(d => d.id));
        return lista.filter(c => !efi.has(String(c.id)));
    } catch (e) {
        // Na duvida, ninguem: gerar boleto no SGP pra quem ja tem carne na Efi e
        // pior que pular uma rodada (a proxima roda amanha).
        console.error(`⚠️ carne: nao consegui ler a origem do carne, rodada pulada: ${e.message}`);
        return [];
    }
}

// O alvo (cliente_id ou contrato) tem carne na Efi? Doc por id, ou where+limit(1).
async function alvoComCarneEfi(db, { cliente_id, contrato, cpf } = {}) {
    if (cliente_id) {
        const doc = await db.collection('clientes').doc(String(cliente_id)).get();
        if (doc.exists && carneEmitidoPelaEfi(doc.data())) return true;
    }
    if (contrato) {
        // O contrato pode estar gravado como numero ou texto.
        const s = String(contrato);
        const variantes = /^\d+$/.test(s) ? [s, Number(s)] : [s];
        const snap = await db.collection('clientes')
            .where('sgp_contrato', 'in', variantes).limit(5).get();
        if (snap.docs.some(d => carneEmitidoPelaEfi(d.data()))) return true;
    }
    if (cpf) {
        // CPF so, sem contrato nem id, tambem tem que cair aqui. O campo pode
        // estar gravado com ou sem pontuacao.
        const digitos = String(cpf).replace(/\D/g, '');
        const variantes = new Set([String(cpf), digitos]);
        if (digitos.length === 11) variantes.add(digitos.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4'));
        if (digitos.length === 14) variantes.add(digitos.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5'));
        const snap = await db.collection('clientes')
            .where('cpf', 'in', [...variantes].filter(Boolean)).limit(5).get();
        if (snap.docs.some(d => carneEmitidoPelaEfi(d.data()))) return true;
    }
    return false;
}

/**
 * Separa a lista entre quem precisa de carne e quem foi liberado.
 *
 * Le o estado ATUAL dos clientes em vez de confiar no que a lista guardou: assim
 * liberar tem efeito na hora, sem esperar a proxima rodada de 30 minutos.
 * Uma leitura em lote (getAll) de no maximo 200 documentos.
 */
async function separarLiberados(db, clientes) {
    const lista = Array.isArray(clientes) ? clientes : [];
    if (!lista.length) return { ativos: [], liberados: [] };

    const refs = lista.filter(c => c.id).map(c => db.collection('clientes').doc(String(c.id)));
    let porId = new Map();
    try {
        const docs = await db.getAll(...refs);
        porId = new Map(docs.map(d => [d.id, d.exists ? d.data() : null]));
    } catch (e) {
        // Falhar aqui nao pode esconder a lista inteira: sem o estado, mostra
        // todo mundo como ativo (o pior caso e um cliente liberado reaparecer).
        console.error(`⚠️ carne: nao consegui ler o estado de liberado: ${e.message}`);
        return { ativos: lista, liberados: [] };
    }

    const ativos = [];
    const liberados = [];
    for (const c of lista) {
        const dados = porId.get(String(c.id));
        if (dados?.carne_liberado) {
            liberados.push({ ...c, liberado_em: dados.carne_liberado_em || null, motivo: dados.carne_liberado_motivo || null });
        } else {
            ativos.push(c);
        }
    }
    return { ativos, liberados };
}


/**
 * Depois de gerar, a lista tem que mudar NA HORA.
 *
 * O dono gerou o carne do Jeferson, o SGP criou os titulos, e o painel continuou
 * dizendo "sem boleto futuro" — porque a lista so era reescrita na rodada
 * completa, de 30 em 30 minutos. Ver o proprio trabalho nao refletir e o tipo de
 * coisa que faz duvidar se funcionou e gerar de novo.
 *
 * `dados` null tira o cliente da lista (o carne dele encheu); com dados, so
 * atualiza os numeros dele.
 */
async function atualizarNaLista(db, clienteId, dados = null) {
    const ref = db.collection('config').doc('carne_renovacao');
    try {
        const doc = await ref.get();
        if (!doc.exists) return;
        const atual = doc.data();
        const lista = Array.isArray(atual.clientes) ? atual.clientes : [];

        const nova = dados
            ? lista.map(c => (String(c.id) === String(clienteId) ? { ...c, ...dados } : c))
            : lista.filter(c => String(c.id) !== String(clienteId));

        await ref.set({ ...atual, clientes: nova, total: nova.length }, { merge: true });
    } catch (e) {
        console.error(`⚠️ carne: nao consegui atualizar a lista: ${e.message}`);
    }
}

module.exports = {
    diagnosticar,
    atualizarNaLista,
    valorDoPlano,
    liberar,
    separarLiberados,
    carneEmitidoPelaEfi,
    removerCarneEfi,
    alvoComCarneEfi,
    competenciasAGerar,
    competenciaDe,
    somarMeses,
    gerarProximas,
    autoLigado,
    reservarRodadaDoDia,
    definirAuto,
    lerRenovacao,
    gravarRenovacao,
    resumoPublico,
    LIMIAR_PADRAO,
    QUANTIDADE_PADRAO,
    TETO_QUANTIDADE,
};
