// services/efi/carneFluxo.js
// =====================================================
// Fluxo de geracao do carne/boleto na Efi (plano .specs/planos/carne-efi.md, fluxos 1, 2, 8, 9).
// Regras de negocio aqui; a rota (routes/efi-carne.js) so traduz HTTP.
//
// - simular NUNCA chama a Efi.
// - A Efi nao tem idempotencia: a chave e reservada em `efi_reservas` numa transacao ANTES
//   de chamar. Resposta incerta vira reserva 'incerta' + alerta e NUNCA e repetida aqui.
// - competencia/ciclo_id de cada parcela saem do INDICE a partir da 1a parcela (nunca da
//   data de vencimento: fevereiro/dia 31). Ciclo no formato MM-AAAA = o mesmo mapeamento
//   que o sync do SGP usa (sgpService.cicloDoTitulo).
// - O cliente so e marcado (carne_origem:'efi') DEPOIS do sucesso.
// Deps injetadas: { db, efi, agora } (agora = () => epoch ms).
// =====================================================
'use strict';

const sgp = require('../sgpService');
const { valorDoPlano } = require('../carneService');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOTIVOS = ['novo', 'renovacao', 'avulso'];
// So a troca (services/efi/substituicao.js) pode usar estes; a rota publica de gerar nao.
const MOTIVOS_TROCA = ['troca_plano', 'troca_preco', 'troca_vencimento'];
const DIA_PADRAO = 10;
// Reserva 'reservada' mais velha que isto = o processo caiu entre reservar e gravar o
// resultado: trata como 'incerta' (a Efi pode ter criado). Chamada a Efi leva segundos.
const RESERVA_ORFA_MS = 5 * 60 * 1000;
// Parcela que nao cobre mais o mes (cancelada na Efi ou por nos).
const parcelaCancelada = (p) => p.status === 'canceled' || String(p.status || '').startsWith('cancelado');

class ErroFluxo extends Error {
    constructor(status, corpo) {
        super(corpo.erro || corpo.codigo || 'erro');
        this.name = 'ErroFluxo';
        this.status = status;
        this.corpo = corpo;
    }
}

// ---------- datas (BRT) ----------
const iso = (ms) => new Date(ms).toISOString();
function hojeBRT(agora) {
    return new Date(agora() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
const pad = (n) => String(n).padStart(2, '0');
function diasNoMes(ano, mes) { return new Date(Date.UTC(ano, mes, 0)).getUTCDate(); }
/** Soma meses a {ano, mes}. */
function somarMeses({ ano, mes }, n) {
    const total = ano * 12 + (mes - 1) + n;
    return { ano: Math.floor(total / 12), mes: (total % 12) + 1 };
}
/** Data do dia `dia` na competencia, cortada no ultimo dia do mes (dia 31 em fevereiro = 28/29). */
function dataNaCompetencia({ ano, mes }, dia) {
    return `${ano}-${pad(mes)}-${pad(Math.min(dia, diasNoMes(ano, mes)))}`;
}
/** Proxima ocorrencia do dia ESTRITAMENTE depois de hoje. Devolve {ano, mes}. */
function proximaCompetencia(hoje, dia) {
    const [ano, mes, diaHoje] = hoje.split('-').map(Number);
    const esteMes = { ano, mes };
    return Math.min(dia, diasNoMes(ano, mes)) > diaHoje ? esteMes : somarMeses(esteMes, 1);
}
// Reusa o mapeamento do sync do SGP: ciclo = MM-AAAA do mes do vencimento (sgpService.cicloDoTitulo).
const cicloId = ({ ano, mes }) => sgp.cicloDoTitulo({ dataVencimento: `${ano}-${pad(mes)}-01` });
const competenciaStr = ({ ano, mes }) => `${ano}-${pad(mes)}`;
const dataValida = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

// ---------- validacoes de cadastro ----------
const soDigitos = (v) => String(v === undefined || v === null ? '' : v).replace(/\D/g, '');

function cpfValido(cpf) {
    const d = soDigitos(cpf);
    if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
    const dv = (n) => {
        let soma = 0;
        for (let i = 0; i < n; i++) soma += Number(d[i]) * (n + 1 - i);
        const r = (soma * 10) % 11;
        return r === 10 ? 0 : r;
    };
    return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}

function telefoneDoCliente(c) {
    const lista = [].concat(Array.isArray(c.telefones) ? c.telefones : [], c.telefone ? [c.telefone] : []);
    for (const t of lista) {
        let d = soDigitos(t);
        if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
        if (d.length === 10 || d.length === 11) return d;
    }
    return null;
}

// Revisao do PR #79, item 13: a Efi ainda nao confirmou CNPJ alfanumerico
// (docs/EFI.md, CONFERIR). Documento com letra nao gera carne/boleto.
// Revisao 2 do PR #79, item 4: confere o documento NORMALIZADO (so CNPJ
// alfanumerico valido tem letra), nao o texto cru ("CPF 040..." nao e letra).
const temLetra = (v) => /[A-Z]/.test(require('../cadastro/modelo').normalizarDocumento(v));
const ERRO_DOC_ALFA = 'CNPJ com letra: a Efi ainda nao confirmou suporte. Carne/boleto bloqueado ate conferir na homologacao.';
function exigirDocumentoNumerico(c) {
    if (temLetra(c?.cpf)) {
        throw new ErroFluxo(400, { codigo: 'documento_alfanumerico_efi_nao_confirmado', erro: ERRO_DOC_ALFA });
    }
}

function pendenciasDoCliente(c) {
    const p = [];
    if (temLetra(c.cpf)) p.push({ campo: 'cpf', bloqueia: true, codigo: 'documento_alfanumerico_efi_nao_confirmado', mensagem: 'CNPJ com letra: a Efi ainda nao confirmou suporte.' });
    else if (!soDigitos(c.cpf)) p.push({ campo: 'cpf', bloqueia: true, mensagem: 'Cliente sem CPF.' });
    else if (!cpfValido(c.cpf)) p.push({ campo: 'cpf', bloqueia: true, mensagem: 'CPF invalido (digito verificador).' });
    if (String(c.nome || '').trim().split(/\s+/).filter(Boolean).length < 2) {
        p.push({ campo: 'nome', bloqueia: true, mensagem: 'Nome precisa ter sobrenome.' });
    }
    if (!telefoneDoCliente(c)) p.push({ campo: 'telefone', bloqueia: true, mensagem: 'Cliente sem telefone valido (sem telefone nao ha boas-vindas).' });
    if (!String(c.email || '').trim()) p.push({ campo: 'email', bloqueia: false, mensagem: 'Cliente sem e-mail (aviso: segue sem).' });
    return p;
}

// ---------- fluxo ----------
function criarFluxo({ db, efi, agora = () => Date.now() }) {
    const hoje = () => hojeBRT(agora);
    const ts = () => iso(agora());

    async function carregarCliente(id) {
        if (!id || typeof id !== 'string') throw new ErroFluxo(400, { erro: 'cliente_id obrigatorio' });
        const snap = await db.collection('clientes').doc(id).get();
        if (!snap.exists) throw new ErroFluxo(404, { erro: 'Cliente nao encontrado' });
        return { id, ...snap.data() };
    }

    /** Ultimo vencimento (AAAA-MM-DD) entre os titulos SGP abertos e futuros do contrato. */
    async function ultimoTituloSgp(cliente) {
        if (!cliente.sgp_contrato) return null;
        // A copia guarda `clienteContrato` como NUMERO (medido em 05/12/2026); o
        // cliente pode ter `sgp_contrato` como texto. Consulta pelas duas formas:
        // achar nada aqui faria o carne Efi cobrir meses que o SGP ja cobra.
        const k = String(cliente.sgp_contrato).trim();
        const variantes = /^\d+$/.test(k) ? [Number(k), k] : [k];
        const snap = await db.collection('sgp_titulos')
            .where('clienteContrato', 'in', variantes)
            .where('status', '==', 'aberto')
            .limit(50).get();
        const h = hoje();
        const datas = snap.docs.map((d) => String(d.data().dataVencimento || ''))
            .filter((v) => sgp.cicloDoTitulo({ dataVencimento: v }) && v > h)
            .sort();
        return datas.length ? datas[datas.length - 1] : null;
    }

    /**
     * Carnes Efi 'ativo' do cliente e a ultima competencia (AAAA-MM) que eles cobrem.
     * `ignorar` = carne que esta sendo substituido (troca): ele vai ser cancelado
     * dali pra frente, entao nao empurra o inicio do novo.
     */
    async function carnesEfiAtivos(cliente, ignorar = null) {
        const snap = await db.collection('efi_carnes').where('cliente_id', '==', cliente.id).limit(20).get();
        const ativos = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
            .filter((c) => (c.status || 'ativo') === 'ativo' && c.id !== ignorar);
        let ultima = null;
        for (const c of ativos) {
            for (const p of c.parcelas || []) {
                if (parcelaCancelada(p)) continue;
                const comp = p.competencia || (p.vencimento ? String(p.vencimento).slice(0, 7) : null);
                if (comp && /^\d{4}-\d{2}$/.test(comp) && (!ultima || comp > ultima)) ultima = comp;
            }
        }
        return { ativos, ultima };
    }

    /** Reserva de CARNE deste cliente em 'reservada' ou 'incerta' (ainda sem resultado). */
    async function reservaCarnePendente(clienteId) {
        const snap = await db.collection('efi_reservas').where('cliente_id', '==', clienteId).limit(10).get();
        return snap.docs.some((d) => {
            const r = d.data() || {};
            return r.tipo === 'carne' && (r.status === 'reservada' || r.status === 'incerta');
        });
    }

    async function resolverPlano(cliente, planoId) {
        const id = planoId || cliente.plano_id;
        if (!id) return null;
        const snap = await db.collection('planos').doc(String(id)).get();
        return snap.exists ? { id: String(id), ...snap.data() } : null;
    }

    /** Nunca chama a Efi. */
    async function simular(corpo) {
        const b = corpo || {};
        const cliente = await carregarCliente(b.cliente_id);
        const parcelasN = b.parcelas;
        if (!Number.isInteger(parcelasN) || parcelasN < 2 || parcelasN > 12) {
            throw new ErroFluxo(400, { erro: 'parcelas deve ser inteiro de 2 a 12' });
        }
        if (b.valor_centavos !== undefined && (!Number.isInteger(b.valor_centavos) || b.valor_centavos <= 0)) {
            throw new ErroFluxo(400, { erro: 'valor_centavos deve ser inteiro > 0' });
        }
        if (b.primeiro_vencimento !== undefined && !dataValida(b.primeiro_vencimento)) {
            throw new ErroFluxo(400, { erro: 'primeiro_vencimento deve ser AAAA-MM-DD valido' });
        }

        const plano = await resolverPlano(cliente, b.plano_id);
        if (b.plano_id && !plano) throw new ErroFluxo(404, { erro: 'Plano nao encontrado' });
        const pendencias = pendenciasDoCliente(cliente);

        let valor = b.valor_centavos;
        if (valor === undefined && plano) valor = plano.valor_centavos;
        if (valor === undefined && cliente.plano) {
            const reais = valorDoPlano(cliente.plano);
            if (reais) valor = Math.round(reais * 100);
        }
        if (!Number.isInteger(valor) || valor <= 0) {
            pendencias.push({ campo: 'valor', bloqueia: true, mensagem: 'Sem valor: informe valor_centavos ou um plano com valor.' });
        }

        const diaCliente = parseInt(cliente.dia_vencimento, 10) || DIA_PADRAO;
        const ultimoSgp = await ultimoTituloSgp(cliente);
        // Carne Efi ativo: o novo continua DEPOIS dele (como no SGP: sem mes duplicado).
        // Na troca, o carne substituido nao conta (as parcelas dele sao canceladas).
        const motivo = b.motivo === undefined ? 'novo' : b.motivo;
        const ignorar = MOTIVOS_TROCA.includes(motivo) && b.substitui ? String(b.substitui) : null;
        const efiAtivo = await carnesEfiAtivos(cliente, ignorar);
        if (motivo === 'novo' && efiAtivo.ativos.length) {
            pendencias.push({
                campo: 'carne_efi_ativo',
                bloqueia: true,
                mensagem: 'Cliente ja tem carne Efi ativo: use renovacao (continua depois dele) ou troca (substitui).',
            });
        }
        // Carne deste cliente ainda reservado ou incerto na Efi (#55): pode existir
        // la sem estar gravado aqui. Gerar outro agora duplicaria os meses. So o
        // conferir daquela chave libera, qualquer que seja a idade da reserva.
        if (await reservaCarnePendente(cliente.id)) {
            pendencias.push({
                campo: 'reserva_pendente',
                bloqueia: true,
                mensagem: 'Há um carnê em conferência: confira a reserva pendente antes de gerar outro.',
            });
        }
        const ultimaEfi = efiAtivo.ultima;   // 'AAAA-MM' ou null
        // Sem vinculo com contrato do SGP nao da pra saber se ja existe carne la (o
        // sync so grava `sgp_contrato` depois de um pagamento). O dono confirma.
        if (!cliente.sgp_contrato && b.sem_carne_sgp_confirmado !== true) {
            pendencias.push({
                campo: 'sgp_contrato',
                bloqueia: true,
                mensagem: 'Cliente sem vinculo com contrato do SGP: confirme que ele nao tem carne do SGP em aberto (sem_carne_sgp_confirmado).',
            });
        }
        let primeira;       // {ano, mes} da parcela 1
        let diaDesejado;
        if (b.primeiro_vencimento) {
            const [a, m, d] = b.primeiro_vencimento.split('-').map(Number);
            primeira = { ano: a, mes: m };
            diaDesejado = d;
        } else {
            diaDesejado = diaCliente;
            primeira = proximaCompetencia(hoje(), diaDesejado);
            if (ultimoSgp) {
                const [a, m] = ultimoSgp.split('-').map(Number);
                const seguinte = somarMeses({ ano: a, mes: m }, 1);
                if (seguinte.ano * 12 + seguinte.mes > primeira.ano * 12 + primeira.mes) primeira = seguinte;
            }
            if (ultimaEfi) {
                const [a, m] = ultimaEfi.split('-').map(Number);
                const seguinte = somarMeses({ ano: a, mes: m }, 1);
                if (seguinte.ano * 12 + seguinte.mes > primeira.ano * 12 + primeira.mes) primeira = seguinte;
            }
        }
        if (b.primeiro_vencimento && ultimoSgp) {
            const [a, m] = ultimoSgp.split('-').map(Number);
            if (primeira.ano * 12 + primeira.mes <= a * 12 + m) {
                pendencias.push({ campo: 'primeiro_vencimento', bloqueia: true, mensagem: `Mes ja coberto pelo carne do SGP (ate ${ultimoSgp}).` });
            }
        }
        if (b.primeiro_vencimento && ultimaEfi) {
            const [a, m] = ultimaEfi.split('-').map(Number);
            if (primeira.ano * 12 + primeira.mes <= a * 12 + m) {
                pendencias.push({ campo: 'primeiro_vencimento', bloqueia: true, mensagem: `Mes ja coberto por carne Efi ativo (ate ${ultimaEfi}).` });
            }
        }

        // Competencia e ciclo POR INDICE a partir da 1a parcela.
        const parcelas = [];
        for (let i = 0; i < parcelasN; i++) {
            const comp = somarMeses(primeira, i);
            parcelas.push({
                parcela: i + 1,
                competencia: competenciaStr(comp),
                ciclo_id: cicloId(comp),
                vencimento: dataNaCompetencia(comp, diaDesejado),
            });
        }
        // A 1a data e a que vai pra Efi; as demais ela calcula (mensal) — a nossa e estimativa.
        const primeiroVencimento = b.primeiro_vencimento || parcelas[0].vencimento;
        parcelas[0].vencimento = primeiroVencimento;

        return {
            cliente_id: cliente.id,
            plano_id: plano ? plano.id : null,
            plano_nome: plano ? plano.nome : (cliente.plano ? String(cliente.plano).replace(/R\$\s*[\d.,]+\s*-?\s*/i, '').trim() || null : null),
            valor_centavos: Number.isInteger(valor) && valor > 0 ? valor : null,
            primeiro_vencimento: primeiroVencimento,
            continua_depois_de: ultimoSgp,
            continua_depois_de_efi: ultimaEfi,
            parcelas,
            pendencias,
            bloqueado: pendencias.some((x) => x.bloqueia),
        };
    }

    // ---------- reserva ----------
    function erroChaveUsada(st) {
        if (st === 'criada') return new ErroFluxo(409, { codigo: 'ja_criada', erro: 'Esta chave ja gerou um documento.' });
        if (st === 'reservada' || st === 'incerta') return new ErroFluxo(409, { codigo: 'em_andamento', erro: 'Esta chave ja esta em andamento (ou incerta: use conferir). Reservada ha mais de 5 min conta como incerta no conferir.' });
        return new ErroFluxo(409, { codigo: 'chave_usada', erro: 'Chave ja usada e falhou: gere uma NOVA chave para tentar de novo.' });
    }
    /** Chave ja usada? Responde pela chave antes de validar o resto (clique repetido ve 'ja_criada'). */
    async function exigirChaveLivre(chave) {
        const snap = await db.collection('efi_reservas').doc(chave).get();
        if (snap.exists) throw erroChaveUsada(snap.data().status);
    }
    async function reservar(chave, dados) {
        const ref = db.collection('efi_reservas').doc(chave);
        await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) throw erroChaveUsada(snap.data().status);
            tx.set(ref, { chave, status: 'reservada', criado_em: ts(), ...dados });
        });
        return ref;
    }
    const mudarReserva = (chave, mudanca) => db.collection('efi_reservas').doc(chave).update({ ...mudanca, atualizado_em: ts() });
    const liberarReserva = (chave) => db.collection('efi_reservas').doc(chave).delete();

    async function alertarIncerto(clienteId, chave, extra = {}) {
        await db.collection('alertas_efi').add({
            tipo: 'resultado_incerto', cliente_id: clienteId, chave, criado_em: ts(), resolvido: false, ...extra,
        });
    }
    async function resolverAlerta(chave) {
        const snap = await db.collection('alertas_efi')
            .where('chave', '==', chave).where('resolvido', '==', false).limit(10).get();
        for (const d of snap.docs) await db.collection('alertas_efi').doc(d.id).update({ resolvido: true, resolvido_em: ts() });
    }

    function reservaOrfa(r) {
        if (!r || r.status !== 'reservada') return false;
        const desde = Date.parse(r.criado_em || '');
        return Number.isFinite(desde) && agora() - desde > RESERVA_ORFA_MS;
    }

    function exigirChave(chave) {
        if (typeof chave !== 'string' || !UUID.test(chave)) throw new ErroFluxo(400, { erro: 'chave deve ser um uuid' });
    }

    /** Traduz erro da Efi na criacao. Devolve ErroFluxo a lancar. */
    async function tratarErroCriacao(e, { chave, clienteId }) {
        const codigo = e && e.codigo;
        if (codigo === 'efi_desligada' || codigo === 'efi_sem_configuracao') {
            await liberarReserva(chave);               // nada foi enviado
            return new ErroFluxo(503, { codigo, erro: 'Efi desligada ou sem configuracao.' });
        }
        if (codigo === 'validacao' || codigo === 'rede' || codigo === 'auth_falhou') {
            await liberarReserva(chave);               // falhou antes de criar algo
            return new ErroFluxo(codigo === 'validacao' ? 422 : 502, { codigo, erro: e.message });
        }
        if (codigo === 'recusado') {
            await mudarReserva(chave, { status: 'falhou', detalhe: String(e.message).slice(0, 300) });
            return new ErroFluxo(422, { codigo: 'recusado', erro: e.message });
        }
        // 'incerto' e qualquer coisa desconhecida: a Efi pode ter criado.
        await mudarReserva(chave, { status: 'incerta', detalhe: String((e && e.message) || e).slice(0, 300) });
        await alertarIncerto(clienteId, chave);
        return new ErroFluxo(502, { codigo: 'incerto', erro: 'Sem resposta confiavel da Efi: o resultado e incerto. Use conferir antes de tentar de novo.' });
    }

    // ---------- finalizacao (sucesso e conferir) ----------
    function normalizarParcelas(carne, sim) {
        const ordenadas = [...(carne.parcelas || [])].sort((a, b) => (a.parcela || 0) - (b.parcela || 0));
        return ordenadas.map((p, i) => ({
            parcela: p.parcela || i + 1,
            charge_id: p.chargeId ?? null,
            status: p.status ?? null,
            valor_centavos: p.valorCentavos ?? null,
            vencimento: p.vencimento ?? null,
            competencia: (sim.parcelas[i] || {}).competencia || null,   // por INDICE
            ciclo_id: (sim.parcelas[i] || {}).ciclo_id || null,
            link: p.url ?? null,
            codigo_barras: p.codigoBarras ?? null,
            pix: p.pix ? { copia_e_cola: p.pix.copiaECola ?? null, qrcode_imagem: p.pix.qrcodeImagem ?? null } : null,
        }));
    }

    async function finalizarCarne({ chave, sim, carne, motivo, criadoPor, substitui = null }) {
        const doc = {
            cliente_id: sim.cliente_id,
            carnet_id: carne.carnetId ?? null,
            valor_centavos: sim.valor_centavos,
            // A conciliacao (#44) le todo carne; 'substituido'/'cancelado' vem depois.
            status: 'ativo',
            parcelas: normalizarParcelas(carne, sim),
            link: carne.link ?? null,
            pdf: carne.pdf ?? null,
            motivo,
            substitui,
            criado_por: criadoPor,
            criado_em: ts(),
            chave,
        };
        // Carne, reserva 'criada' e a marca no cliente num commit so: queda no meio
        // nunca deixa carne gravado com reserva 'reservada' nem cliente sem
        // carne_origem (que o poria de volta na renovacao do SGP).
        const mudanca = { valor_mensalidade: sim.valor_centavos / 100, carne_origem: 'efi' };
        if (sim.plano_id) mudanca.plano_id = sim.plano_id;
        try {
            await db.runTransaction(async (tx) => {
                tx.set(db.collection('efi_carnes').doc(chave), doc);
                tx.update(db.collection('efi_reservas').doc(chave), { status: 'criada', carnet_id: doc.carnet_id, atualizado_em: ts() });
                tx.update(db.collection('clientes').doc(sim.cliente_id), mudanca);
            });
        } catch (e) {
            await mudarReserva(chave, { status: 'incerta', carnet_id: doc.carnet_id, detalhe: 'carne criado na Efi mas nao gravado aqui' }).catch(() => {});
            await alertarIncerto(sim.cliente_id, chave, { carnet_id: doc.carnet_id }).catch(() => {});
            throw new ErroFluxo(500, { codigo: 'gravacao_falhou', erro: 'Carne criado na Efi, mas nao gravado aqui. Use conferir.', carnet_id: doc.carnet_id });
        }
        await db.collection('log_bot').add({
            numero: 'sistema', direcao: 'decisao', tipo: 'carne_efi_gerado',
            conteudo: JSON.stringify({ cliente_id: sim.cliente_id, carnet_id: doc.carnet_id, chave, parcelas: doc.parcelas.length }).slice(0, 500),
            criado_em: ts(),
        }).catch(() => {});
        return { id: chave, ...doc };
    }

    async function finalizarCobranca({ chave, dados, cobranca, criadoPor }) {
        const doc = {
            cliente_id: dados.cliente_id,
            charge_id: cobranca.chargeId ?? null,
            valor_centavos: cobranca.valorCentavos ?? dados.valor_centavos,
            vencimento: cobranca.vencimento ?? dados.vencimento,
            descricao: dados.descricao,
            status: cobranca.status ?? null,
            link: cobranca.link ?? null,
            chave,
            criado_por: criadoPor,
            criado_em: ts(),
        };
        try {
            await db.runTransaction(async (tx) => {
                tx.set(db.collection('efi_cobrancas').doc(chave), doc);
                tx.update(db.collection('efi_reservas').doc(chave), { status: 'criada', charge_id: doc.charge_id, atualizado_em: ts() });
            });
        } catch (e) {
            await mudarReserva(chave, { status: 'incerta', charge_id: doc.charge_id, detalhe: 'cobranca criada na Efi mas nao gravada aqui' }).catch(() => {});
            await alertarIncerto(dados.cliente_id, chave, { charge_id: doc.charge_id }).catch(() => {});
            throw new ErroFluxo(500, { codigo: 'gravacao_falhou', erro: 'Cobranca criada na Efi, mas nao gravada aqui. Use conferir.', charge_id: doc.charge_id });
        }
        await db.collection('log_bot').add({
            numero: 'sistema', direcao: 'decisao', tipo: 'cobranca_efi_gerada',
            conteudo: JSON.stringify({ cliente_id: dados.cliente_id, charge_id: doc.charge_id, chave }).slice(0, 500),
            criado_em: ts(),
        }).catch(() => {});
        return { id: chave, ...doc };
    }

    async function configCobranca() {
        try {
            const snap = await db.collection('config').doc('efi').get();
            return snap.exists ? snap.data() : {};
        } catch (_) { return {}; }
    }

    function clienteParaEfi(cliente) {
        const out = { nome: String(cliente.nome).trim(), cpf: soDigitos(cliente.cpf), telefone: telefoneDoCliente(cliente) };
        if (String(cliente.email || '').trim()) out.email = String(cliente.email).trim();
        return out;
    }

    // ---------- gerar carne ----------
    async function gerarCarne(corpo, { criadoPor = 'painel', substitui = null, motivosPermitidos = MOTIVOS } = {}) {
        const b = corpo || {};
        exigirChave(b.chave);
        const motivo = b.motivo === undefined ? 'novo' : b.motivo;
        if (!motivosPermitidos.includes(motivo)) throw new ErroFluxo(400, { erro: `motivo deve ser ${motivosPermitidos.join('|')}` });
        await exigirChaveLivre(b.chave);

        const sim = await simular(b);
        if ((sim.pendencias || []).some((x) => x.codigo === 'documento_alfanumerico_efi_nao_confirmado')) throw new ErroFluxo(400, { codigo: 'documento_alfanumerico_efi_nao_confirmado', erro: ERRO_DOC_ALFA });
        if (sim.bloqueado) throw new ErroFluxo(422, { codigo: 'bloqueado', erro: 'Cadastro com pendencias que impedem gerar.', pendencias: sim.pendencias });
        const cliente = await carregarCliente(b.cliente_id);

        await reservar(b.chave, {
            tipo: 'carne', cliente_id: sim.cliente_id,
            dados: { valor_centavos: sim.valor_centavos, plano_id: sim.plano_id, plano_nome: sim.plano_nome, parcelas: sim.parcelas, primeiro_vencimento: sim.primeiro_vencimento, motivo, substitui },
        });

        const cfg = await configCobranca();
        const params = {
            customId: b.chave,
            itens: [{ nome: `Mensalidade ${sim.plano_nome || ''}`.trim(), valorCentavos: sim.valor_centavos }],
            cliente: clienteParaEfi(cliente),
            parcelas: b.parcelas,
            primeiroVencimento: sim.primeiro_vencimento,
            pix: true,
        };
        if (Number.isInteger(cfg.multa)) params.multa = cfg.multa;
        if (Number.isInteger(cfg.juros)) params.juros = cfg.juros;

        let carne;
        try {
            carne = await efi.criarCarne(params);
        } catch (e) {
            throw await tratarErroCriacao(e, { chave: b.chave, clienteId: sim.cliente_id });
        }
        return finalizarCarne({ chave: b.chave, sim, carne, motivo, criadoPor, substitui });
    }

    // ---------- taxa de instalacao ----------
    async function gerarInstalacao(corpo, { criadoPor = 'painel' } = {}) {
        const b = corpo || {};
        exigirChave(b.chave);
        if (!Number.isInteger(b.valor_centavos) || b.valor_centavos <= 0) throw new ErroFluxo(400, { erro: 'valor_centavos deve ser inteiro > 0' });
        if (!dataValida(b.vencimento)) throw new ErroFluxo(400, { erro: 'vencimento deve ser AAAA-MM-DD valido' });
        const cliente = await carregarCliente(b.cliente_id);
        exigirDocumentoNumerico(cliente);
        const pend = pendenciasDoCliente(cliente).filter((x) => x.bloqueia);
        if (pend.length) throw new ErroFluxo(422, { codigo: 'bloqueado', erro: 'Cadastro com pendencias que impedem gerar.', pendencias: pend });

        const descricao = String(b.descricao || 'Taxa de instalacao').trim().slice(0, 200);
        const dados = { cliente_id: cliente.id, valor_centavos: b.valor_centavos, vencimento: b.vencimento, descricao };
        await reservar(b.chave, { tipo: 'instalacao', cliente_id: cliente.id, dados });

        let cobranca;
        try {
            cobranca = await efi.criarCobranca({
                customId: b.chave,
                item: { nome: descricao, valorCentavos: b.valor_centavos },
                cliente: clienteParaEfi(cliente),
                vencimento: b.vencimento,
            });
        } catch (e) {
            throw await tratarErroCriacao(e, { chave: b.chave, clienteId: cliente.id });
        }
        return finalizarCobranca({ chave: b.chave, dados, cobranca, criadoPor });
    }

    // ---------- conferir reserva incerta ----------
    async function conferir(chave, { criadoPor = 'painel' } = {}) {
        exigirChave(chave);
        const ref = db.collection('efi_reservas').doc(chave);
        const snap = await ref.get();
        if (!snap.exists) throw new ErroFluxo(404, { erro: 'Reserva nao encontrada' });
        const reserva = snap.data();
        if (reservaOrfa(reserva)) {
            // O processo caiu entre reservar e gravar o resultado: a Efi pode ter criado.
            await mudarReserva(chave, { status: 'incerta', detalhe: 'reservada ha mais de 5 min sem resultado (queda no meio)' });
            await alertarIncerto(reserva.cliente_id, chave).catch(() => {});
            reserva.status = 'incerta';
        }
        if (reserva.status !== 'incerta') throw new ErroFluxo(409, { codigo: 'nao_incerta', erro: `Reserva esta '${reserva.status}': so 'incerta' se confere.` });

        const ehCarne = reserva.tipo === 'carne';
        const h = hoje();
        const inicio = iso(Date.parse(`${reserva.criado_em ? String(reserva.criado_em).slice(0, 10) : h}T00:00:00Z`) - 86400000).slice(0, 10);
        const fim = iso(Date.parse(`${h}T00:00:00Z`) + 86400000).slice(0, 10);

        let achados;
        try {
            // CONFERIR NA HOMOLOGACAO: charge_type do boleto avulso ('billet'?).
            achados = await efi.buscarPorCustomId(chave, { tipo: ehCarne ? 'carnet' : 'billet', inicio, fim });
        } catch (e) {
            if (e && (e.codigo === 'efi_desligada' || e.codigo === 'efi_sem_configuracao')) {
                throw new ErroFluxo(503, { codigo: e.codigo, erro: 'Efi desligada ou sem configuracao.' });
            }
            throw new ErroFluxo(502, { codigo: (e && e.codigo) || 'efi_falhou', erro: 'Nao foi possivel conferir na Efi agora; tente de novo.' });
        }

        if (!achados || !achados.length) {
            await mudarReserva(chave, { status: 'falhou', detalhe: 'conferido: nao existe na Efi' });
            await resolverAlerta(chave);
            return { encontrado: false, mensagem: 'Nao existe na Efi. Pode gerar de novo com uma NOVA chave.' };
        }

        let criado;
        if (ehCarne) {
            const carnetId = (achados.find((a) => a.carnetId) || {}).carnetId;
            if (!carnetId) throw new ErroFluxo(502, { codigo: 'sem_carnet_id', erro: 'Efi achou a cobranca mas sem carnet_id; confira no painel da Efi.' });
            let carne;
            try { carne = await efi.consultarCarne(carnetId); } catch (e) {
                throw new ErroFluxo(502, { codigo: (e && e.codigo) || 'efi_falhou', erro: 'Achou o carne na Efi mas nao consegui ler os detalhes; tente de novo.' });
            }
            // O carne lido tem que ser DESTA chave (#55): custom_id diferente (ou
            // ausente) = nao e o nosso, trata como nao encontrado.
            if (!carne || carne.customId !== chave) {
                await mudarReserva(chave, { status: 'falhou', detalhe: 'conferido: carne achado na Efi e de outra chave' });
                await resolverAlerta(chave);
                return { encontrado: false, mensagem: 'Nao existe na Efi. Pode gerar de novo com uma NOVA chave.' };
            }
            const d = reserva.dados || {};
            const sim = {
                cliente_id: reserva.cliente_id, valor_centavos: d.valor_centavos, plano_id: d.plano_id || null,
                parcelas: d.parcelas || [],
            };
            criado = await finalizarCarne({ chave, sim, carne, motivo: d.motivo || 'novo', criadoPor, substitui: d.substitui || null });
        } else {
            const a = achados[0];
            const d = reserva.dados || {};
            criado = await finalizarCobranca({
                chave, dados: d, criadoPor,
                // buscarPorCustomId nao traz link/pdf: fica null ate haver consulta de cobranca avulsa.
                cobranca: { chargeId: a.chargeId, status: a.status, valorCentavos: a.valorCentavos, vencimento: a.vencimento, link: null },
            });
        }
        await resolverAlerta(chave);
        return { encontrado: true, [ehCarne ? 'carne' : 'cobranca']: criado };
    }

    // ---------- ficha ----------
    async function documentosDoCliente(clienteId) {
        const [carnes, cobrancas] = await Promise.all([
            db.collection('efi_carnes').where('cliente_id', '==', clienteId).limit(20).get(),
            db.collection('efi_cobrancas').where('cliente_id', '==', clienteId).limit(20).get(),
        ]);
        return {
            carnes: carnes.docs.map((d) => ({ id: d.id, ...d.data() })),
            cobrancas: cobrancas.docs.map((d) => ({ id: d.id, ...d.data() })),
        };
    }

    return { simular, gerarCarne, gerarInstalacao, conferir, documentosDoCliente };
}

module.exports = { criarFluxo, ErroFluxo, MOTIVOS_TROCA, RESERVA_ORFA_MS, cpfValido, proximaCompetencia, dataNaCompetencia, somarMeses, hojeBRT };
