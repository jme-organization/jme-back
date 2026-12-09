// services/efi/planos.js
// Tabela de planos NOSSA (colecao `planos`). Nasce copiando `sgp_planos` uma vez
// (scripts/seedPlanos.js) e depois e editada so no painel.
//
// Fatia A4 (plano .specs/planos/cliente-e-contrato.md): a mesma tabela ganha
// comercial + rede + politica de bloqueio. A politica e SO DADO (quem executa e
// a fase M/K, com o RADIUS nosso); velocidade nova nao muda conexao nenhuma.
// Decisao 4 do dono: preco novo vale SO para contrato novo — editar o preco
// nunca mexe em `cad_contratos`; a resposta conta quantos usam o plano e aponta
// o reajuste em lote (selecionado, nunca automatico).
'use strict';

const { valorDoPlano } = require('../carneService');

const TIPOS = ['fibra', 'cabo', 'radio'];
const LIMITE = 100;
const MBPS_MAX = 100000;
const KBPS_MAX = 10000000;
const DIAS_MAX = 120;
const ID_POP = /^[A-Za-z0-9_.-]{1,40}$/;
const CAMPOS_POLITICA = ['auto_bloqueio', 'dias_aviso', 'dias_reducao', 'velocidade_reduzida_kbps', 'dias_bloqueio'];

class ErroValidacao extends Error {
    constructor(erros) {
        super('Dados do plano invalidos.');
        this.name = 'ErroValidacao';
        this.erros = erros;
    }
}

/** Conflito (versao) ou outro erro com status proprio. */
class ErroPlano extends Error {
    constructor(status, corpo) {
        super(corpo?.erro || 'erro no plano');
        this.name = 'ErroPlano';
        this.status = status;
        this.corpo = corpo;
    }
}

const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const versaoObrigatoria = () => process.env.PLANOS_VERSAO_OBRIGATORIA === 'true';
const inteiroOuNull = (v, min, max) => v === null || (Number.isInteger(v) && v >= min && v <= max);

/** Politica de bloqueio por inadimplencia (SGP Plano > Rede). So dado. */
function validarPolitica(p, erros) {
    if (p === null) return null;
    if (!ehObj(p)) { erros.push('politica_bloqueio deve ser um objeto ou null'); return undefined; }
    for (const k of Object.keys(p)) if (!CAMPOS_POLITICA.includes(k)) erros.push(`politica_bloqueio.${k}: campo desconhecido`);
    const out = {
        auto_bloqueio: p.auto_bloqueio === undefined ? false : p.auto_bloqueio,
        dias_aviso: p.dias_aviso ?? null,
        dias_reducao: p.dias_reducao ?? null,
        velocidade_reduzida_kbps: p.velocidade_reduzida_kbps ?? null,
        dias_bloqueio: p.dias_bloqueio ?? null,
    };
    if (typeof out.auto_bloqueio !== 'boolean') erros.push('politica_bloqueio.auto_bloqueio deve ser true ou false');
    for (const k of ['dias_aviso', 'dias_reducao', 'dias_bloqueio']) {
        if (!inteiroOuNull(out[k], 0, DIAS_MAX)) erros.push(`politica_bloqueio.${k}: inteiro de 0 a ${DIAS_MAX} (dias depois do vencimento) ou null`);
    }
    if (!inteiroOuNull(out.velocidade_reduzida_kbps, 64, KBPS_MAX)) erros.push('politica_bloqueio.velocidade_reduzida_kbps: inteiro >= 64 ou null');
    // Ordem do SGP: avisar, depois reduzir, depois bloquear (medido: cabo reduz dia 4 e bloqueia dia 5).
    const ordem = ['dias_aviso', 'dias_reducao', 'dias_bloqueio'].map((k) => [k, out[k]]).filter(([, v]) => Number.isInteger(v));
    for (let i = 1; i < ordem.length; i++) {
        if (ordem[i][1] < ordem[i - 1][1]) erros.push(`politica_bloqueio: ${ordem[i][0]} (${ordem[i][1]}) antes de ${ordem[i - 1][0]} (${ordem[i - 1][1]})`);
    }
    if (Number.isInteger(out.dias_reducao) && !Number.isInteger(out.velocidade_reduzida_kbps)) erros.push('politica_bloqueio: dias_reducao pede velocidade_reduzida_kbps');
    if (out.auto_bloqueio && !Number.isInteger(out.dias_bloqueio)) erros.push('politica_bloqueio: auto_bloqueio pede dias_bloqueio');
    return out;
}

/** Valida o corpo de POST/PUT. `parcial` (PUT) so confere o que veio. */
function validarPlano(corpo, { parcial = false } = {}) {
    const b = corpo || {};
    const erros = [];
    const tem = (k) => b[k] !== undefined;
    if (!parcial || tem('nome')) {
        if (typeof b.nome !== 'string' || !b.nome.trim()) erros.push('nome obrigatorio');
        else if (b.nome.trim().length > 80) erros.push('nome: ate 80 caracteres');
    }
    if (!parcial || tem('valor_centavos')) {
        if (!Number.isInteger(b.valor_centavos) || b.valor_centavos <= 0) erros.push('valor_centavos deve ser inteiro > 0');
    }
    if (!parcial || tem('tipo')) {
        if (!TIPOS.includes(b.tipo)) erros.push(`tipo deve ser ${TIPOS.join(', ')}`);
    }
    for (const k of ['velocidade_mb', 'download_mbps', 'upload_mbps']) {
        if (tem(k) && b[k] !== null && (!Number.isInteger(b[k]) || b[k] <= 0 || b[k] > MBPS_MAX)) erros.push(`${k} deve ser inteiro > 0`);
    }
    if (tem('ativo') && typeof b.ativo !== 'boolean') erros.push('ativo deve ser true ou false');
    let pops;
    if (tem('pops')) {
        if (!Array.isArray(b.pops) || b.pops.length > 20 || b.pops.some((p) => !ID_POP.test(String(p ?? '')))) erros.push('pops: lista de ids de POP (vazia = todos)');
        else pops = [...new Set(b.pops.map(String))];
    }
    const politica = tem('politica_bloqueio') ? validarPolitica(b.politica_bloqueio, erros) : undefined;
    if (tem('radius_perfil') && b.radius_perfil !== null && (typeof b.radius_perfil !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(b.radius_perfil))) {
        erros.push('radius_perfil: ate 64 letras, numeros e _.:- (ou null)');
    }
    if (tem('versao') && !(Number.isInteger(b.versao) && b.versao >= 0)) erros.push('versao deve ser inteiro');
    if (erros.length) throw new ErroValidacao(erros);

    const out = {};
    if (tem('nome')) out.nome = b.nome.trim();
    if (tem('valor_centavos')) out.valor_centavos = b.valor_centavos;
    if (tem('tipo')) out.tipo = b.tipo;
    if (tem('download_mbps')) out.download_mbps = b.download_mbps;
    if (tem('upload_mbps')) out.upload_mbps = b.upload_mbps;
    // `velocidade_mb` (antigo) = download: os dois andam juntos.
    if (tem('velocidade_mb')) out.velocidade_mb = b.velocidade_mb;
    if (tem('download_mbps') && !tem('velocidade_mb')) out.velocidade_mb = b.download_mbps;
    if (tem('velocidade_mb') && !tem('download_mbps')) out.download_mbps = b.velocidade_mb;
    if (tem('ativo')) out.ativo = b.ativo;
    if (pops !== undefined) out.pops = pops;
    if (politica !== undefined) out.politica_bloqueio = politica;
    if (tem('radius_perfil')) out.radius_perfil = b.radius_perfil;
    return out;
}

/** POPs pedidos existem em `sgp_pops`? (4 POPs: leitura por id). */
async function conferirPops(db, pops) {
    if (!pops || !pops.length) return;
    const faltam = [];
    for (const id of pops) if (!(await db.collection('sgp_pops').doc(id).get()).exists) faltam.push(id);
    if (faltam.length) throw new ErroValidacao([`pops: POP inexistente (${faltam.join(', ')})`]);
}

/** Quantos contratos do nosso cadastro usam o plano (count, sem ler os docs). */
async function contratosNoPlano(db, id) {
    const s = await db.collection('cad_contratos').where('plano_id', '==', String(id)).count().get();
    return s.data().count;
}

async function listarPlanos(db, { contagem = false } = {}) {
    const snap = await db.collection('planos').where('ativo', 'in', [true, false]).limit(LIMITE).get();
    const planos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (contagem) for (const p of planos) p.contratos_no_plano = await contratosNoPlano(db, p.id);
    return planos;
}

async function criarPlano(db, corpo, agora = () => Date.now()) {
    const dados = validarPlano(corpo);
    await conferirPops(db, dados.pops);
    const doc = {
        nome: dados.nome,
        tipo: dados.tipo,
        velocidade_mb: dados.velocidade_mb ?? null,
        download_mbps: dados.download_mbps ?? null,
        upload_mbps: dados.upload_mbps ?? null,
        valor_centavos: dados.valor_centavos,
        ativo: dados.ativo === undefined ? true : dados.ativo,
        pops: dados.pops || [],
        politica_bloqueio: dados.politica_bloqueio ?? null,
        radius_perfil: dados.radius_perfil ?? null,
        versao: 1,
        atualizado_em: new Date(agora()).toISOString(),
    };
    const ref = await db.collection('planos').add(doc);
    return { id: ref.id, ...doc };
}

/**
 * Devolve null quando o plano nao existe. `versao` no corpo = trava (409 se
 * mudou). Preco novo NUNCA muda contrato: a resposta so conta e aponta o lote.
 */
async function atualizarPlano(db, id, corpo, agora = () => Date.now()) {
    const dados = validarPlano(corpo, { parcial: true });
    if (!Object.keys(dados).length) throw new ErroValidacao(['nada para mudar']);
    // Revisao do PR #81, item 11: `versao` obrigatoria no PUT. A tela de planos que
    // esta em producao (jme-pwa src/pages/planos.jsx) ainda manda o PUT sem ela: ate
    // a tela da A4 subir, a flag fica desligada (padrao) e a versao so trava quando vem.
    // Virar PLANOS_VERSAO_OBRIGATORIA=true depois do deploy da tela nova.
    if (versaoObrigatoria() && !Number.isInteger(corpo?.versao)) {
        throw new ErroPlano(409, { erro: 'Mande a versao do plano que a tela leu (recarregue a tela).', codigo: 'versao_obrigatoria' });
    }
    await conferirPops(db, dados.pops);
    const ref = db.collection('planos').doc(String(id));
    const r = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        const atual = snap.data() || {};
        if (corpo && Number.isInteger(corpo.versao) && corpo.versao !== Number(atual.versao ?? 0)) {
            throw new ErroPlano(409, { erro: 'Alguem mudou este plano agora. Confira e salve de novo.', codigo: 'versao', atual: { id: ref.id, ...atual } });
        }
        const mudanca = { ...dados, versao: (Number(atual.versao) || 0) + 1, atualizado_em: new Date(agora()).toISOString() };
        tx.update(ref, mudanca);
        return { atual, mudanca };
    });
    if (!r) return null;
    const { atual, mudanca } = r;
    const plano = { id: ref.id, ...atual, ...mudanca };
    const contratos = await contratosNoPlano(db, ref.id);
    const avisos = [];
    const saida = { ...plano, contratos_no_plano: contratos };
    if (dados.valor_centavos !== undefined && dados.valor_centavos !== atual.valor_centavos) {
        saida.preco_mudou = { de: atual.valor_centavos ?? null, para: dados.valor_centavos };
        avisos.push(`preco_so_contrato_novo: o preco novo vale so para contrato novo; os ${contratos} contrato(s) neste plano continuam com o valor de hoje. Reajuste caso a caso ou em lote (selecionado).`);
        saida.reajuste = {
            simular: { rota: 'POST /api/cadastro/reajustes/simular', corpo: { filtros: { plano_id: ref.id }, regra: { tipo: 'preco_do_plano' } } },
            caso_a_caso: { rota: 'PATCH /api/cadastro/contratos/:id/financeiro', campo: 'valor_centavos' },
        };
    }
    const velocidade = ['download_mbps', 'upload_mbps', 'velocidade_mb'].some((k) => dados[k] !== undefined && dados[k] !== atual[k]);
    if (velocidade && contratos > 0) avisos.push('velocidade_sem_efeito: nenhuma conexao muda agora (RADIUS proprio e a fatia B); mude a velocidade do plano tambem no SGP.');
    if (dados.politica_bloqueio !== undefined) avisos.push('politica_so_dado: a politica fica guardada; quem bloqueia hoje e o SGP, pela politica dele.');
    if (avisos.length) saida.avisos = avisos;
    return saida;
}

// ---------- seed a partir do sgp_planos ----------
function textoDoPlano(p) {
    return [p.nome, p.descricao, p.plano].filter((x) => typeof x === 'string').join(' ');
}
function tipoDoTexto(txt) {
    if (/fibra|ftth|gpon|fttx/i.test(txt)) return 'fibra';
    if (/cabo|cabeado|coaxial|hfc/i.test(txt)) return 'cabo';
    if (/r[aá]dio|wireless|\bwifi\b/i.test(txt)) return 'radio';
    return null;
}
function velocidadeDoTexto(txt) {
    const m = String(txt).match(/(\d{1,4})\s*(?:mb|mega)/i);
    return m ? Number(m[1]) : null;
}

/**
 * Le sgp_planos (limit 200) e devolve o que seria criado/pulado. NAO grava.
 * Nunca sobrescreve plano nosso que ja tenha o mesmo origem_sgp_id.
 */
async function planejarSeed(db) {
    const [origem, existentes] = await Promise.all([
        db.collection('sgp_planos').limit(200).get(),
        db.collection('planos').orderBy('origem_sgp_id').limit(500).get(),
    ]);
    const jaTem = new Set(existentes.docs.map((d) => String(d.data().origem_sgp_id)).filter((x) => x !== 'undefined'));
    const criar = [];
    const pular = [];
    for (const d of origem.docs) {
        const p = d.data() || {};
        const txt = textoDoPlano(p);
        const motivo = (m) => pular.push({ origem_sgp_id: d.id, nome: p.nome || null, motivo: m });
        if (jaTem.has(d.id)) { motivo('ja_existe'); continue; }
        const reais = valorDoPlano(txt);
        if (!reais || reais <= 0) { motivo('sem_valor'); continue; }
        const tipo = tipoDoTexto(txt);
        if (!tipo) { motivo('sem_tipo'); continue; }
        criar.push({
            origem_sgp_id: d.id,
            nome: String(p.nome || txt).trim(),
            tipo,
            velocidade_mb: velocidadeDoTexto(txt),
            valor_centavos: Math.round(reais * 100),
            ativo: true,
        });
    }
    return { criar, pular };
}

/** Grava o plano do seed com id fixo (sgp-<id>): rodar de novo nao duplica nem sobrescreve. */
async function gravarSeed(db, criar, agora = () => Date.now()) {
    let gravados = 0;
    for (const p of criar) {
        const ref = db.collection('planos').doc(`sgp-${p.origem_sgp_id}`);
        const snap = await ref.get();
        if (snap.exists) continue;
        await ref.set({ ...p, atualizado_em: new Date(agora()).toISOString() });
        gravados += 1;
    }
    return gravados;
}

module.exports = { ErroValidacao, ErroPlano, TIPOS, validarPlano, validarPolitica, listarPlanos, criarPlano, atualizarPlano, contratosNoPlano, planejarSeed, gravarSeed };
