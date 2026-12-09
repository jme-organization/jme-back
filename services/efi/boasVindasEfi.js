// services/efi/boasVindasEfi.js — boas-vindas com o carne Efi (#49) e a parcela Efi na cobranca.
// Sem chatbot: so ENVIA. Todo envio passa por enviarMensagemSegura / comTimeout.
'use strict';

const { enviarMensagemSegura, comTimeout } = require('../whatsappService');

const PDF_MAX_BYTES = 5 * 1024 * 1024;
const PDF_TIMEOUT_MS = 20000;
const LOCK_MS = 5 * 60 * 1000;
const STATUS_FECHADO = new Set(['paid', 'settled', 'canceled', 'refunded']);

const brl = (centavos) => `R$ ${(Number(centavos) / 100).toFixed(2).replace('.', ',')}`;
const dataBR = (iso) => String(iso || '').split('-').reverse().join('/');
const hojeBRT = (agora = Date.now()) => new Date(agora - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

function telefoneDe(cli) {
    return (Array.isArray(cli.telefones) ? cli.telefones[0] : null) || cli.telefone || null;
}
function normalizarTelefone(tel) {
    const d = String(tel).replace(/\D/g, '');
    return d.startsWith('55') ? d : '55' + d;
}
const maisRecente = (lista) => [...lista].sort((a, b) => String(b.criado_em || '').localeCompare(String(a.criado_em || '')))[0] || null;

/** Parcela ainda em aberto (nao paga, nao baixada, nao cancelada). */
function parcelaAberta(p) {
    // cancelado_* = cancelada por nos (troca/cancelamento), fechada mesmo antes da Efi refletir.
    return Boolean(p) && !p.aplicada_em && !STATUS_FECHADO.has(p.status) && !String(p.status || '').startsWith('cancelado');
}

async function carneAtivoDoCliente(db, clienteId) {
    const snap = await db.collection('efi_carnes').where('cliente_id', '==', clienteId).limit(20).get();
    const ativos = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => (c.status || 'ativo') === 'ativo');
    return maisRecente(ativos);
}

/** 'MM-AAAA' -> numero comparavel (AAAA*12 + MM); null se invalido. */
function ordemCiclo(c) {
    const m = /^(0[1-9]|1[0-2])-(\d{4})$/.exec(String(c || ''));
    return m ? Number(m[2]) * 12 + Number(m[1]) : null;
}
/** Ciclo da parcela: ciclo_id gravado, senao da competencia 'AAAA-MM'. */
function cicloDaParcela(p) {
    if (ordemCiclo(p.ciclo_id) !== null) return p.ciclo_id;
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(p.competencia || ''));
    return m ? `${m[2]}-${m[1]}` : null;
}

/**
 * Parcela Efi aberta pro ciclo cobrado (ciclo_id 'MM-AAAA'); sem ela, a aberta mais antiga
 * com vencimento ate hoje+5d — MAS so de ciclo igual ou anterior ao cobrado (comparado
 * por data, MM-AAAA). Boleto de um mes que ainda nao esta sendo cobrado nunca vai na
 * mensagem: nesse caso a cobranca segue sem boleto (e o desencontro vai pro log).
 * Devolve o `titulo` no formato que o mensagemService ja entende.
 */
async function tituloEfiParaCobranca(db, clienteId, cicloId, agora = Date.now()) {
    try {
        const carne = await carneAtivoDoCliente(db, clienteId);
        if (!carne) return null;
        const abertas = (carne.parcelas || []).filter(parcelaAberta)
            .sort((a, b) => String(a.vencimento || '').localeCompare(String(b.vencimento || '')));
        const hoje = hojeBRT(agora);
        const limite = hojeBRT(agora + 5 * 86400000);
        const cobrado = ordemCiclo(cicloId);
        let escolhida = abertas.find((p) => cicloDaParcela(p) === cicloId);
        if (!escolhida) {
            const candidata = abertas.find((p) => p.vencimento && String(p.vencimento) <= limite);
            if (candidata) {
                const ord = ordemCiclo(cicloDaParcela(candidata));
                if (cobrado !== null && ord !== null && ord <= cobrado) escolhida = candidata;
                else console.log(`   ⚠️ efi: parcela ${candidata.parcela} (ciclo ${cicloDaParcela(candidata) || '?'}) nao serve pra cobranca do ciclo ${cicloId}: segue sem boleto`);
            }
        }
        if (!escolhida) return null;
        const vencidas = abertas.filter((p) => p.vencimento && String(p.vencimento) < hoje);
        return {
            maisAntigo: {
                id: escolhida.charge_id ?? null,
                valor: escolhida.valor_centavos != null ? escolhida.valor_centavos / 100 : null,
                vencimento: escolhida.vencimento || null,
                link: escolhida.link || null,
            },
            vencidos: vencidas.length,
            quantidade: vencidas.length,
            total: vencidas.reduce((s, p) => s + (p.valor_centavos || 0), 0) / 100,
            origem: 'efi',
        };
    } catch (_) {
        return null;
    }
}

async function montar(db, clienteId) {
    const cliDoc = await db.collection('clientes').doc(clienteId).get();
    if (!cliDoc.exists) return { naoEncontrado: true };
    const cli = cliDoc.data();
    const bloqueios = [];
    const tel = telefoneDe(cli);
    if (!tel) bloqueios.push('sem_telefone');
    const carne = await carneAtivoDoCliente(db, clienteId);
    if (!carne) bloqueios.push('sem_carne');

    const cobSnap = await db.collection('efi_cobrancas').where('cliente_id', '==', clienteId).limit(20).get();
    const inst = maisRecente(cobSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((c) => c.link && !STATUS_FECHADO.has(c.status)));

    const bruto = String(cli.nome || 'Cliente').trim().split(/\s+/)[0];
    const primeiro = bruto.charAt(0).toUpperCase() + bruto.slice(1).toLowerCase();
    const plano = (cli.plano && typeof cli.plano === 'object' ? cli.plano.nome : cli.plano) || 'Não informado';
    const texto = `Olá, ${primeiro}! Seja bem-vindo(a) à JME.NET.\n\n`
        + `Plano: ${plano}\nVencimento: todo dia ${cli.dia_vencimento || '10'}\n\n`
        + 'Já vou te mandar o seu carnê com os boletos das próximas mensalidades. Qualquer dúvida é só chamar!';

    const mensagens = [{ tipo: 'texto', conteudo: texto }];
    if (carne) {
        if (carne.pdf) mensagens.push({ tipo: 'pdf', nome_arquivo: `carne-jme-${primeiro.toLowerCase()}.pdf` });
        if (carne.link) mensagens.push({ tipo: 'link', conteudo: `Seu carnê completo, com código de barras e PIX de cada parcela:\n${carne.link}` });
    }
    if (inst) {
        mensagens.push({
            tipo: 'instalacao',
            conteudo: `Boleto da instalação: ${brl(inst.valor_centavos)}, vencimento em ${dataBR(inst.vencimento)}.\n${inst.link}`,
        });
    }
    return { cli, tel, carne, mensagens: bloqueios.length ? [] : mensagens, bloqueios };
}

async function baixarPdf(fetchFn, url) {
    const resp = await fetchFn(url, { signal: AbortSignal.timeout(PDF_TIMEOUT_MS) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const declarado = Number(resp.headers && resp.headers.get && resp.headers.get('content-length'));
    if (declarado > PDF_MAX_BYTES) throw new Error('pdf_grande');
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > PDF_MAX_BYTES) throw new Error('pdf_grande');
    return buf;
}

/** Pega o lock do cliente. Devolve null se pegou, ou o codigo do 409. */
async function pegarLock(db, clienteId, reenviar, agora) {
    const ref = db.collection('clientes').doc(clienteId);
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.data() || {};
        const lockEm = d.boas_vindas_efi_lock ? Date.parse(d.boas_vindas_efi_lock) : 0;
        if (lockEm && agora - lockEm < LOCK_MS) return 'em_andamento';
        if (d.boas_vindas_efi_em && !reenviar) return 'ja_enviada';
        tx.update(ref, { boas_vindas_efi_lock: new Date(agora).toISOString() });
        return null;
    });
}

async function enviar({ db, client, fetchFn = globalThis.fetch, clienteId, reenviar = false, agora = Date.now }) {
    const m = await montar(db, clienteId);
    if (m.naoEncontrado) return { status: 404, corpo: { erro: 'Cliente não encontrado' } };
    if (m.bloqueios.length) return { status: 422, corpo: { erro: 'Envio bloqueado', bloqueios: m.bloqueios } };

    const negado = await pegarLock(db, clienteId, reenviar, agora());
    if (negado) return { status: 409, corpo: { erro: negado, codigo: negado } };

    const ref = db.collection('clientes').doc(clienteId);
    const resultado = { texto: false, pdf: null, link: null, instalacao: null };
    try {
        const tel = normalizarTelefone(m.tel);
        const [msgTexto, msgPdf, msgLink, msgInst] = ['texto', 'pdf', 'link', 'instalacao']
            .map((t) => m.mensagens.find((x) => x.tipo === t));

        const env1 = await enviarMensagemSegura(client, tel, msgTexto.conteudo, { digitar: false });
        if (!env1.sucesso) {
            await ref.update({ boas_vindas_efi_lock: null });
            return { status: 502, corpo: { erro: env1.erro || 'Falha ao enviar boas-vindas' } };
        }
        resultado.texto = true;
        const jid = env1.numero;

        if (msgPdf) {
            try {
                const buf = await baixarPdf(fetchFn, m.carne.pdf);
                const media = { mimetype: 'application/pdf', data: buf.toString('base64'), filename: msgPdf.nome_arquivo };
                await comTimeout(client.sendMessage(jid, media), 60000, 'boas-vindas-efi-pdf');
                resultado.pdf = { ok: true };
            } catch (e) {
                resultado.pdf = { ok: false, erro: e.message === 'pdf_grande' ? 'pdf_maior_que_5mb' : String(e.message).slice(0, 120) };
            }
        }
        if (msgLink) {
            const r = await enviarMensagemSegura(client, tel, msgLink.conteudo, { digitar: false });
            resultado.link = r.sucesso ? { ok: true } : { ok: false, erro: r.erro };
        }
        if (msgInst) {
            const r = await enviarMensagemSegura(client, tel, msgInst.conteudo, { digitar: false });
            resultado.instalacao = r.sucesso ? { ok: true } : { ok: false, erro: r.erro };
        }
        await ref.update({ boas_vindas_efi_em: new Date(agora()).toISOString(), boas_vindas_efi_lock: null });
    } catch (e) {
        await ref.update({ boas_vindas_efi_lock: null }).catch(() => {});
        throw e;
    }
    await db.collection('log_bot').add({
        numero: normalizarTelefone(m.tel), direcao: 'saida', tipo: 'boas_vindas_efi',
        conteudo: JSON.stringify({ cliente_id: clienteId, ...resultado, reenviar: Boolean(reenviar) }).slice(0, 500),
        criado_em: new Date(agora()).toISOString(),
    }).catch(() => {});
    return { status: 200, corpo: { ok: true, ...resultado } };
}

module.exports = { montar, enviar, tituloEfiParaCobranca, parcelaAberta, PDF_MAX_BYTES };
