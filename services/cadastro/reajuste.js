// services/cadastro/reajuste.js
// =====================================================
// Fatia A4 do plano .specs/planos/cliente-e-contrato.md: REAJUSTE EM LOTE do
// valor de tabela dos contratos (decisao 4 do dono: preco de plano muda so
// contrato novo; o existente e ajustado caso a caso ou em lote SELECIONADO).
//
//   simular  filtros (plano e/ou POP, status, cobrados) + regra -> a lista
//            contrato a contrato (versao, antes/depois, cobrado, carne ativo) e os
//            pulados com o motivo. Nao grava nada.
//   aplicar  so os contratos que a pessoa mandou (`itens`, com a versao e o valor
//            que ela viu). Cada um passa pela MESMA edicao do bloco de dinheiro
//            (services/cadastro/edicao.js): uma transacao por contrato, trava de
//            versao, `cad_edicoes`, lista de cobranca, carne Efi oferecido (nunca
//            substituido aqui) e "Aplicar no SGP". O relatorio fica em
//            `cad_reajustes/<id>`; a mesma chave devolve o mesmo relatorio e
//            termina o que faltou se o lote parou no meio.
//
// Nunca automatico, nunca rede, nunca SGP pela API.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const V = require('./valores');
const E = require('./edicao');
const { ErroCadastro } = require('./contratos');

const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;
const REGRAS = ['preco_do_plano', 'percentual', 'novo_valor'];
const STATUS_PADRAO = ['novo', 'ativo', 'reduzido', 'suspenso'];
const STATUS_LOTE = M.STATUS.filter((s) => s !== 'cancelado');
const MAX_ITENS = 300;
const LIMITE_CONSULTA = 1000;
const PARADO_MS = 2 * 60 * 1000;   // lote sem sinal ha 2 min = parou (processo caiu): a mesma chave retoma
// Lotes rodando neste processo (id -> promessa): um lote nunca roda duas vezes aqui.
const RODANDO = new Map();
const parado = (x, agoraMs) => x?.estado === 'em_andamento' && !(Date.parse(x.sinal_em || '') > agoraMs - PARADO_MS);

/**
 * No boot (revisao 2 do PR #81, item 10): lotes que ficaram "em_andamento" sem
 * sinal viram UM alerta ao dono. Nunca retoma sozinho.
 */
async function alertarParados(db, { agora = () => Date.now(), alertar = (ev, txt) => require('../alertaService').notificar(ev, txt) } = {}) {
    const snap = await db.collection(M.COLECOES.reajustes).where('estado', '==', 'em_andamento').limit(50).get();
    const parados = snap.docs.filter((d) => !RODANDO.has(d.id) && parado(d.data(), agora()))
        .map((d) => ({ lote_id: d.id, usuario: d.data()?.usuario_nome ?? null, progresso: d.data()?.progresso ?? null }));
    if (parados.length) {
        const linhas = parados.map((x) => `lote ${x.lote_id} (${x.usuario || '?'}): ${x.progresso ? `${x.progresso.feitos}/${x.progresso.total}` : '?'}`);
        await alertar('reajuste_parado', `Reajuste em lote parado no meio (o servidor reiniciou). Retome pelo painel (POST /api/cadastro/reajustes/<id>/retomar):\n${linhas.join('\n')}`);
    }
    return parados;
}

const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const hash = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

function invalido(erros) {
    if (erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros });
}

/** Regra do reajuste. Percentual: -50 a +100, ate 2 casas, diferente de zero. */
function lerRegra(r, erros) {
    if (!ehObj(r) || !REGRAS.includes(r.tipo)) { erros.push({ campo: 'regra.tipo', mensagem: `regra.tipo: ${REGRAS.join('|')}` }); return null; }
    for (const k of Object.keys(r)) if (!['tipo', 'percentual', 'valor_centavos'].includes(k)) erros.push({ campo: `regra.${k}`, mensagem: 'campo desconhecido' });
    if (r.tipo === 'percentual') {
        const p = r.percentual;
        if (typeof p !== 'number' || !Number.isFinite(p) || p === 0 || p < -50 || p > 100 || Math.round(p * 100) !== p * 100) {
            erros.push({ campo: 'regra.percentual', mensagem: 'percentual de -50 a 100 (ate 2 casas), diferente de zero' });
            return null;
        }
        return { tipo: 'percentual', percentual: p };
    }
    if (r.tipo === 'novo_valor') {
        if (!V.valorOk(r.valor_centavos)) { erros.push({ campo: 'regra.valor_centavos', mensagem: 'valor_centavos: inteiro > 0' }); return null; }
        return { tipo: 'novo_valor', valor_centavos: r.valor_centavos };
    }
    return { tipo: 'preco_do_plano' };
}

function lerFiltros(f, erros) {
    if (!ehObj(f)) { erros.push({ campo: 'filtros', mensagem: 'filtros: { plano_id?, pop_id?, status?, cobrados? }' }); return null; }
    for (const k of Object.keys(f)) if (!['plano_id', 'pop_id', 'status', 'cobrados'].includes(k)) erros.push({ campo: `filtros.${k}`, mensagem: 'campo desconhecido' });
    const id = (v, campo) => {
        if (v === undefined || v === null || v === '') return null;
        const s = String(v).trim();
        if (!M.ID_SEGURO.test(s)) { erros.push({ campo, mensagem: 'id invalido' }); return null; }
        return s;
    };
    const saida = { plano_id: id(f.plano_id, 'filtros.plano_id'), pop_id: id(f.pop_id, 'filtros.pop_id'), status: STATUS_PADRAO, cobrados: null };
    // Nunca a base inteira: plano ou POP (consulta com where + limit).
    if (!saida.plano_id && !saida.pop_id) erros.push({ campo: 'filtros', mensagem: 'filtre por plano_id e/ou pop_id', codigo: 'filtro_obrigatorio' });
    if (f.status !== undefined) {
        if (!Array.isArray(f.status) || !f.status.length || f.status.some((s) => !STATUS_LOTE.includes(s))) erros.push({ campo: 'filtros.status', mensagem: `status: lista de ${STATUS_LOTE.join('|')}` });
        else saida.status = [...new Set(f.status)];
    }
    if (f.cobrados !== undefined && f.cobrados !== null) {
        if (typeof f.cobrados !== 'boolean') erros.push({ campo: 'filtros.cobrados', mensagem: 'cobrados: true (so a lista do painel), false (so os outros) ou null' });
        else saida.cobrados = f.cobrados;
    }
    return saida;
}

const cobrado = (c) => c?.cobrado_pelo_painel === true || Boolean(c?.cobranca_cliente_id);

/**
 * Valor de tabela novo de um contrato pela regra. { novo } ou { pulado: codigo }.
 * Contrato com valor diferenciado fica fora (preco negociado nao sobe sem alguem
 * olhar — "Para o dono confirmar", item 2).
 */
function calcular(c, regra, planos) {
    if (c.autoridade_registro !== 'nosso') return { pulado: 'registro_do_sgp' };
    if (c.status === 'cancelado') return { pulado: 'contrato_cancelado' };
    if (Number.isInteger(c.valor_diferenciado_centavos)) return { pulado: 'valor_diferenciado' };
    const base = Number.isInteger(c.valor_centavos) && c.valor_centavos > 0 ? c.valor_centavos : null;
    let novo = null;
    if (regra.tipo === 'preco_do_plano') {
        const p = c.plano_id ? planos.get(String(c.plano_id)) : null;
        if (!p) return { pulado: 'sem_plano' };
        if (!Number.isInteger(p.valor_centavos) || p.valor_centavos <= 0) return { pulado: 'plano_sem_valor' };
        novo = p.valor_centavos;
    } else if (regra.tipo === 'percentual') {
        if (base === null) return { pulado: 'sem_valor' };
        // Centavo mais proximo ("Para o dono confirmar", item 6).
        novo = Math.round((base * (10000 + Math.round(regra.percentual * 100))) / 10000);
    } else novo = regra.valor_centavos;
    if (!V.valorOk(novo)) return { pulado: 'valor_invalido' };
    if (novo === base) return { pulado: 'sem_mudanca' };
    return { novo, base };
}

/** deps: { db, agora?, sse? }. */
function criarReajuste({ db, agora = () => Date.now(), sse = null } = {}) {
    const col = (n) => db.collection(n);
    const ed = E.criarEdicao({ db, agora, sse });
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const soTotal = (acessoTotal) => {
        if (!acessoTotal) throw new ErroCadastro(403, { erro: 'Reajuste em lote e so para dono/administrador.', codigo: 'lote_requer_acesso_total' });
    };

    async function planosDe(ids) {
        const mapa = new Map();
        for (const id of ids) {
            if (!id || !M.ID_SEGURO.test(String(id)) || mapa.has(String(id))) continue;
            const d = await col('planos').doc(String(id)).get();
            if (d.exists) mapa.set(String(id), { id: d.id, ...d.data() });
        }
        return mapa;
    }

    async function carneAtivo(c) {
        const id = c.cobranca_cliente_id;
        if (!id || !M.ID_SEGURO.test(String(id))) return false;
        const s = await col('efi_carnes').where('cliente_id', '==', String(id)).where('status', '==', 'ativo').limit(1).get();
        return !s.empty;
    }

    async function simular(corpo = {}, { acessoTotal = false } = {}) {
        soTotal(acessoTotal);
        const erros = [];
        if (!ehObj(corpo)) erros.push({ campo: 'corpo', mensagem: 'corpo deve ser um objeto' });
        const filtros = lerFiltros(corpo?.filtros, erros);
        const regra = lerRegra(corpo?.regra, erros);
        invalido(erros);
        const q = filtros.plano_id
            ? col(M.COLECOES.contratos).where('plano_id', '==', filtros.plano_id)
            : col(M.COLECOES.contratos).where('pop_id', '==', filtros.pop_id);
        const snap = await q.limit(LIMITE_CONSULTA).get();
        const contratos = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
            .filter((c) => (!filtros.pop_id || String(c.pop_id) === filtros.pop_id) && filtros.status.includes(c.status)
                && (filtros.cobrados === null || cobrado(c) === filtros.cobrados));
        const planos = regra.tipo === 'preco_do_plano' ? await planosDe(contratos.map((c) => c.plano_id)) : new Map();
        const itens = [];
        const pulados = [];
        for (const c of contratos.sort((a, b) => String(a.id).localeCompare(String(b.id), 'pt-BR', { numeric: true }))) {
            const r = calcular(c, regra, planos);
            if (r.pulado) { pulados.push({ contrato_id: c.id, cliente_id: c.cliente_id ?? null, motivo: r.pulado }); continue; }
            const comp = V.competenciaAtual(c, agora());
            const antes = V.valorDoContrato(c, comp).efetivo_centavos;
            const depois = V.valorDoContrato({ ...c, valor_centavos: r.novo }, comp).efetivo_centavos;
            itens.push({
                contrato_id: c.id, cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null, plano_id: c.plano_id ?? null, plano_nome: c.plano_nome ?? null,
                status: c.status, versao: Number(c.versao) || 0, cobrado: cobrado(c), carne_ativo: cobrado(c) ? await carneAtivo(c) : false,
                valor_antes: r.base, valor_depois: r.novo, efetivo_antes: antes, efetivo_depois: depois, competencia: comp,
            });
        }
        const soma = (k) => itens.reduce((s, i) => s + (Number.isInteger(i[k]) ? i[k] : 0), 0);
        return {
            ok: true, simulacao: true, filtros, regra, itens, pulados,
            totais: { contratos: itens.length, pulados: pulados.length, efetivo_antes: soma('efetivo_antes'), efetivo_depois: soma('efetivo_depois'), diferenca: soma('efetivo_depois') - soma('efetivo_antes'), com_carne_ativo: itens.filter((i) => i.carne_ativo).length },
            limite_atingido: snap.docs.length >= LIMITE_CONSULTA,
            aplicar: { rota: 'POST /api/cadastro/reajustes/aplicar', corpo: { chave: '<uuid novo>', motivo: '<por que>', regra, itens: '[{ contrato_id, versao, valor_depois }] so os selecionados' } },
        };
    }

    function lerAplicar(corpo) {
        const erros = [];
        if (!ehObj(corpo)) { invalido([{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }]); }
        for (const k of Object.keys(corpo)) if (!['chave', 'motivo', 'regra', 'itens'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
        if (typeof corpo.chave !== 'string' || !CHAVE_OK.test(corpo.chave)) erros.push({ campo: 'chave', mensagem: 'chave (8 a 100: letras, numeros, _.:-) obrigatoria', codigo: 'chave_obrigatoria' });
        const motivo = V.motivoOk(corpo.motivo, 'motivo', erros);
        const regra = lerRegra(corpo.regra, erros);
        const itens = [];
        if (!Array.isArray(corpo.itens) || !corpo.itens.length || corpo.itens.length > MAX_ITENS) {
            erros.push({ campo: 'itens', mensagem: `itens: 1 a ${MAX_ITENS} contratos selecionados`, codigo: 'itens_obrigatorios' });
        } else {
            const vistos = new Set();
            corpo.itens.forEach((it, i) => {
                const id = ehObj(it) ? String(it.contrato_id ?? '').trim() : '';
                if (!M.ID_SEGURO.test(id)) { erros.push({ campo: `itens.${i}.contrato_id`, mensagem: 'contrato invalido' }); return; }
                if (vistos.has(id)) { erros.push({ campo: `itens.${i}.contrato_id`, mensagem: 'contrato repetido' }); return; }
                vistos.add(id);
                if (!(Number.isInteger(it.versao) && it.versao >= 0)) erros.push({ campo: `itens.${i}.versao`, mensagem: 'versao (a da previa) obrigatoria' });
                if (!V.valorOk(it.valor_depois)) erros.push({ campo: `itens.${i}.valor_depois`, mensagem: 'valor_depois (o da previa) obrigatorio' });
                itens.push({ contrato_id: id, versao: it.versao, valor_depois: it.valor_depois });
            });
        }
        invalido(erros);
        return { chave: corpo.chave, motivo, regra, itens };
    }

    /** Chave de cada contrato do lote (a edicao do bloco e idempotente por ela). */
    const chaveDoContrato = (loteId, contratoId) => `r${hash(`${loteId}|${contratoId}`).slice(0, 30)}`;

    /**
     * Revisao do PR #81, item 7: reserva o lote (transacao com a chave) e devolve
     * logo; os contratos rodam em segundo plano, gravando o andamento no doc do
     * lote. Mesma chave: concluido = o mesmo relatorio; rodando = o andamento;
     * parado (sem sinal ha 2 min, ex.: o processo caiu) = retoma sem aplicar duas
     * vezes (cada contrato e idempotente pela chave derivada).
     */
    async function aplicar(corpo = {}, ator = null, { acessoTotal = false } = {}) {
        soTotal(acessoTotal);
        const p = lerAplicar(corpo);
        const loteId = `r${hash(`${ator?.id ?? 'anon'}|${p.chave}`).slice(0, 24)}`;
        const corpoHash = hash({ motivo: p.motivo, regra: p.regra, itens: [...p.itens].sort((a, b) => a.contrato_id.localeCompare(b.contrato_id)) }).slice(0, 32);
        const ref = col(M.COLECOES.reajustes).doc(loteId);
        const agoraMs = agora();
        const quando = new Date(agoraMs).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const d = await tx.get(ref);
            const x = d.exists ? d.data() || {} : null;
            if (x && x.corpo_hash !== corpoHash) throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outro reajuste: gere uma chave nova.', codigo: 'chave_reusada' });
            if (x?.estado === 'concluido') return { estado: 'concluido', relatorio: x.relatorio };
            const vivo = x && (RODANDO.has(loteId) || (Date.parse(x.sinal_em || '') > agoraMs - PARADO_MS));
            if (vivo) return { estado: 'em_andamento', progresso: x.progresso ?? null };
            const base = {
                estado: 'em_andamento', corpo_hash: corpoHash, regra: p.regra, motivo: p.motivo, itens_pedidos: p.itens.length,
                contratos: p.itens.map((i) => i.contrato_id), itens: p.itens, sinal_em: quando, progresso: { feitos: 0, total: p.itens.length, aplicados: 0, recusados: 0 },
            };
            tx.set(ref, x ? { ...base, retomado_em: quando } : { ...base, usuario_id: ator?.id ?? null, usuario_nome: quem(ator), criado_em: quando }, { merge: true });
            return { estado: 'iniciar', repetido: Boolean(x) };
        });
        const acompanhar = { rota: `GET /api/cadastro/reajustes/${loteId}` };
        if (r.estado === 'concluido') return { ...r.relatorio, estado: 'concluido', repetido: true };
        if (r.estado === 'em_andamento') return { ok: true, lote_id: loteId, estado: 'em_andamento', repetido: true, progresso: r.progresso, acompanhar };
        return disparar(loteId, ref, p, ator, { repetido: r.repetido, acompanhar });
    }

    function disparar(loteId, ref, p, ator, { repetido, acompanhar }) {
        const promessa = executar(loteId, ref, p, ator)
            .catch(async (e) => {
                console.error(`⚠️ reajuste ${loteId}: parou com erro —`, e.message);
                await ref.set({ estado: 'erro', erro: String(e.message).slice(0, 300), sinal_em: new Date(agora()).toISOString() }, { merge: true }).catch(() => {});
                return null;
            })
            .finally(() => RODANDO.delete(loteId));
        RODANDO.set(loteId, promessa);
        return { ok: true, lote_id: loteId, estado: 'em_andamento', repetido, progresso: { feitos: 0, total: p.itens.length }, acompanhar };
    }

    /**
     * Revisao 2 do PR #81, item 10: retomar um lote PARADO so pelo id (sem o corpo
     * original), por quem o criou ou por acesso total. Roda com o ator ORIGINAL (a
     * chave de cada contrato inclui o ator: assim nada e aplicado duas vezes).
     */
    async function retomar(loteId, ator = null, { acessoTotal = false } = {}) {
        if (!M.ID_SEGURO.test(String(loteId ?? ''))) throw new ErroCadastro(404, { erro: 'Reajuste nao encontrado' });
        const ref = col(M.COLECOES.reajustes).doc(String(loteId));
        const agoraMs = agora();
        const quando = new Date(agoraMs).toISOString();
        const r = await db.runTransaction(async (tx) => {
            const d = await tx.get(ref);
            if (!d.exists) throw new ErroCadastro(404, { erro: 'Reajuste nao encontrado' });
            const x = d.data() || {};
            if (!acessoTotal && String(x.usuario_id ?? '') !== String(ator?.id ?? '')) throw new ErroCadastro(403, { erro: 'So quem criou o lote (ou dono/administrador) retoma.', codigo: 'lote_de_outro_usuario' });
            if (x.estado === 'concluido') return { estado: 'concluido', relatorio: x.relatorio };
            if (RODANDO.has(String(loteId)) || !parado(x, agoraMs)) return { estado: 'em_andamento', progresso: x.progresso ?? null };
            if (!Array.isArray(x.itens) || !x.regra) throw new ErroCadastro(409, { erro: 'Este lote nao guardou os itens: reenvie o aplicar com a mesma chave.', codigo: 'lote_sem_itens' });
            tx.set(ref, { estado: 'em_andamento', sinal_em: quando, retomado_em: quando, retomado_por: quem(ator) }, { merge: true });
            return { estado: 'iniciar', x };
        });
        const acompanhar = { rota: `GET /api/cadastro/reajustes/${loteId}` };
        if (r.estado === 'concluido') return { ...r.relatorio, estado: 'concluido', repetido: true };
        if (r.estado === 'em_andamento') return { ok: true, lote_id: String(loteId), estado: 'em_andamento', repetido: true, progresso: r.progresso, acompanhar };
        const original = { id: r.x.usuario_id ?? null, nome: r.x.usuario_nome ?? null };
        return disparar(String(loteId), ref, { regra: r.x.regra, motivo: r.x.motivo, itens: r.x.itens }, original, { repetido: true, acompanhar });
    }

    async function executar(loteId, ref, p, ator) {
        const planos = p.regra.tipo === 'preco_do_plano' ? new Map() : null;
        const aplicados = [];
        const recusados = [];
        const carnes = [];
        let itensSgp = 0;
        for (const it of p.itens) {
            const id = it.contrato_id;
            const chave = chaveDoContrato(loteId, id);
            try {
                // Ja aplicado por este lote (rodada que parou no meio): a edicao devolve a mesma resposta.
                const feito = await col(M.COLECOES.edicoes).doc(E.idEdicao(ator, 'financeiro', id, chave)).get();
                let recusa = null;
                if (!feito.exists) {
                    const d = await col(M.COLECOES.contratos).doc(id).get();
                    if (!d.exists) recusa = { contrato_id: id, codigo: 'nao_encontrado' };
                    else {
                        const c = { id, ...d.data() };
                        if (planos && c.plano_id && !planos.has(String(c.plano_id))) for (const [k, v] of await planosDe([c.plano_id])) planos.set(k, v);
                        const calc = calcular(c, p.regra, planos || new Map());
                        if (calc.pulado) recusa = { contrato_id: id, codigo: calc.pulado };
                        else if (calc.novo !== it.valor_depois) recusa = { contrato_id: id, codigo: 'valor_mudou', mensagem: 'O valor calculado agora e outro (o contrato ou o plano mudou desde a previa): simule de novo.', atual: calc.novo };
                    }
                }
                if (recusa) recusados.push(recusa);
                else {
                    const res = await ed.editarFinanceiro(id, { chave, versao: it.versao, valor_centavos: it.valor_depois, motivo: `Reajuste em lote: ${p.motivo}`.slice(0, 200) }, ator);
                    const mudou = (res.mudou || []).find((m) => m.campo === 'valor_centavos');
                    aplicados.push({
                        contrato_id: id, de: mudou?.antes ?? null, para: it.valor_depois, versao: res.versao, repetido: Boolean(res.repetido),
                        cobranca: res.cobranca ?? null, avisos: res.avisos || [],
                    });
                    if (res.carne) carnes.push({ contrato_id: id, cliente_id: res.cobranca?.cliente_id ?? null, ...res.carne });
                    itensSgp += (res.aplicar_no_sgp || []).filter((x) => x.estado === 'aplicar_no_sgp' || x.estado === 'item_login_atualizado').length;
                }
            } catch (e) {
                if (!(e instanceof ErroCadastro)) throw e;
                recusados.push({ contrato_id: id, codigo: e.corpo?.codigo || 'erro', mensagem: e.corpo?.erro ?? null, ...(e.corpo?.atual ? { versao_atual: e.corpo.atual.versao ?? null } : {}) });
            }
            await ref.set({
                sinal_em: new Date(agora()).toISOString(),
                progresso: { feitos: aplicados.length + recusados.length, total: p.itens.length, aplicados: aplicados.length, recusados: recusados.length },
            }, { merge: true });
        }
        const relatorio = {
            ok: true, lote_id: loteId, regra: p.regra, motivo: p.motivo, aplicados, recusados,
            carnes_a_substituir: carnes, aplicar_no_sgp: itensSgp,
            totais: { pedidos: p.itens.length, aplicados: aplicados.length, recusados: recusados.length, carnes_a_substituir: carnes.length },
            mensagem: carnes.length
                ? 'Contratos com carne Efi ativo: o valor na lista de cobranca espera a substituicao do carne (oferecida em carnes_a_substituir). Nada foi substituido.'
                : null,
            concluido_em: new Date(agora()).toISOString(),
        };
        await ref.set({ estado: 'concluido', relatorio, concluido_em: relatorio.concluido_em }, { merge: true });
        return relatorio;
    }

    /** Espera o lote que roda neste processo (testes e uso interno). */
    const esperar = (loteId) => RODANDO.get(loteId) || Promise.resolve(null);

    async function ler(id, { acessoTotal = false } = {}) {
        soTotal(acessoTotal);
        if (!M.ID_SEGURO.test(String(id ?? ''))) return null;
        const d = await col(M.COLECOES.reajustes).doc(String(id)).get();
        if (!d.exists) return null;
        const { corpo_hash: _h, itens: _i, ...x } = d.data() || {};
        // Revisao 2 do PR #81, item 10: sem sinal ha 2 min e sem rodar aqui = parado.
        return { id: d.id, ...x, parado: !RODANDO.has(d.id) && parado(x, agora()) };
    }

    return { simular, aplicar, retomar, ler, esperar };
}

/** Corpo que a auditoria grava (normalizado, nunca o cru). */
function corpoParaAuditoria(corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    const erros = [];
    const regra = lerRegra(b.regra, erros);
    return {
        chave: typeof b.chave === 'string' ? b.chave.slice(0, 100) : null,
        motivo: typeof b.motivo === 'string' ? b.motivo.slice(0, 200) : null,
        regra,
        filtros: ehObj(b.filtros) ? lerFiltros(b.filtros, []) : null,
        itens: Array.isArray(b.itens) ? b.itens.slice(0, MAX_ITENS).map((i) => (ehObj(i) ? { contrato_id: String(i.contrato_id ?? '').slice(0, 100), versao: Number.isInteger(i.versao) ? i.versao : null, valor_depois: Number.isInteger(i.valor_depois) ? i.valor_depois : null } : null)) : null,
    };
}

module.exports = { criarReajuste, alertarParados, corpoParaAuditoria, calcular, lerRegra, lerFiltros, REGRAS, MAX_ITENS };
