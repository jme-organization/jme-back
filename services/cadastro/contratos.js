// services/cadastro/contratos.js
// =====================================================
// Contrato no nosso cadastro (fatia A1): ficha, historico de status, mudanca de
// status com motivo e trava de `versao`, cancelamento (com as opcoes do dono:
// parcelas Efi futuras, remover ONU, recolhimento), e o efeito em cada camada:
//
//   1. NOSSO BANCO PRIMEIRO, numa transacao: contrato + `status_hist` + a
//      projecao na lista de cobranca (`clientes`), tudo junto ou nada.
//   2. Depois a REDE, pela autoridade de rede do contrato:
//        'nosso' -> RADIUS proprio (fatia B; hoje nenhum NAS migrou);
//        'sgp'   -> ponte minima (suspender/reativar/cancelar, `PONTE_SGP_STATUS`)
//                   ou item em "Aplicar no SGP" (tarefa manual).
//
// Projecao na cobranca: suspenso -> 'bloqueado'; inativo/inviavel/cancelado ->
// 'cancelado' (os dois ja sao `foraDoCiclo`); reativar RECALCULA pelo registro do
// ciclo (pago/isento so se o ciclo diz; promessa pendente; senao pendente) —
// nunca forca 'pago'. Status de pagamento ('pago') nao e escrito aqui, entao a
// regra "status + historico juntos" nao se aplica: so lemos o historico.
// =====================================================
'use strict';

const M = require('./modelo');
const aplicarSgp = require('./aplicarSgp');
const V = require('./valores');
const { foraDoCiclo, getCicloAtual } = require('../statusService');

class ErroCadastro extends Error {
    constructor(status, corpo) {
        super(corpo?.erro || 'erro');
        this.status = status;
        this.corpo = { ok: false, ...corpo };
    }
}

/** Status da lista de cobranca ao REATIVAR. Nunca 'pago' sem o ciclo dizer. */
// So vale o "antes" do estado em que o cliente ESTA (revisao do PR #74, item 1):
// um `status_antes_cancelamento` velho de um cancelamento antigo nao decide nada
// quando ele esta bloqueado. Cancelado a partir de bloqueado segue a corrente.
function statusAnterior(cob) {
    if (cob?.status === 'bloqueado') return cob.status_antes_bloqueio ?? null;
    if (cob?.status === 'cancelado') {
        const antes = cob.status_antes_cancelamento ?? null;
        return antes === 'bloqueado' ? (cob.status_antes_bloqueio ?? null) : antes;
    }
    return null;
}

function statusDeVolta(cob, regCiclo, promessaPendente) {
    if (statusAnterior(cob) === 'isento') return 'isento';
    if (regCiclo?.status === 'pago') return 'pago';
    if (regCiclo?.status === 'isento') return 'isento';
    if (promessaPendente) return 'promessa';
    return 'pendente';
}

/**
 * O bloqueio/cancelamento ATUAL da cobranca foi escrito pela projecao DESTE
 * contrato? (revisao 2 do PR #74, item 1). A marca `projecao_cadastro` guarda o
 * contrato, o efeito e o carimbo de hora que gravamos; bloqueio feito a mao
 * (`/api/bases/.../bloqueio`) ou um novo bloqueio depois do nosso tem outro
 * carimbo e NAO e desfeito pela reativacao do contrato.
 */
function bloqueioEhNosso(cob, contratoId) {
    const m = cob?.projecao_cadastro;
    if (!m || String(m.contrato_id) !== String(contratoId) || m.efeito !== cob.status) return false;
    if (cob.status === 'bloqueado') return cob.bloqueado_em === m.em;
    if (cob.status === 'cancelado') return cob.cancelado_em === m.em;
    return false;
}

/** Mudanca no doc de `clientes` para o efeito `efeito` (null = nada muda). */
function projecaoCobranca(efeito, cob, { agoraISO, motivo, contratoStatus, contratoId = null, regCiclo = null, promessaPendente = false, promessaIncerta = false }) {
    if (!cob || !efeito) return null;
    const marca = (ef) => ({ contrato_id: contratoId === null ? null : String(contratoId), efeito: ef, em: agoraISO });
    if (efeito === 'bloqueado') {
        if (cob.status === 'bloqueado' || cob.status === 'cancelado') return null;
        return { status: 'bloqueado', status_antes_bloqueio: cob.status || 'pendente', bloqueado_em: agoraISO, motivo_bloqueio: motivo || null, contrato_status: contratoStatus, projecao_cadastro: marca('bloqueado'), atualizado_em: agoraISO };
    }
    if (efeito === 'cancelado') {
        if (cob.status === 'cancelado') return null;
        return { status: 'cancelado', status_antes_cancelamento: cob.status || 'pendente', cancelado_em: agoraISO, contrato_status: contratoStatus, projecao_cadastro: marca('cancelado'), atualizado_em: agoraISO };
    }
    if (efeito === 'recalcular') {
        if (!foraDoCiclo(cob)) return null;
        // So desfaz o que NOS fizemos; e sem saber da promessa nao mexe (fica como esta).
        if (!bloqueioEhNosso(cob, contratoId) || promessaIncerta) return null;
        return {
            projecao_cadastro: null,
            status: statusDeVolta(cob, regCiclo, promessaPendente),
            // Saiu do fora-do-ciclo: limpa o rastro dos DOIS estados, para um
            // bloqueio/cancelamento futuro nao herdar o "antes" de hoje.
            status_antes_bloqueio: null, bloqueado_em: null, motivo_bloqueio: null,
            status_antes_cancelamento: null, cancelado_em: null,
            desbloqueado_em: agoraISO, contrato_status: contratoStatus, atualizado_em: agoraISO,
        };
    }
    return null;
}

const alertaPadrao = (evento, texto) => require('../alertaService').notificar(evento, texto);

/**
 * Concluir um recolhimento DENTRO de uma transacao (so LE aqui; devolve
 * `gravar(tx)`). Usado pela rota da A1 (concluirRecolhimento) e pela OS de
 * retirada da fase E4 (services/atendimento/os.js, concluir): a MESMA regra.
 *   - `devolver`: true = devolve os itens de comodato do recolhimento que ainda
 *     estao fora; lista de ids = so esses (cada um TEM que ser do recolhimento);
 *     false = o comodato nao muda (quem recolhe confirma o que voltou).
 *   - `extra`: campos a mais no recolhimento (ex.: a OS que fechou).
 */
async function prepararConclusaoRecolhimento(db, ler, ref, { nota = null, devolver = false, ator = null, quando, extra = {}, recusarSeOsAberta = false } = {}) {
    const d = await ler(ref);
    if (!d.exists) throw new ErroCadastro(404, { erro: 'Recolhimento nao encontrado' });
    const rec = d.data() || {};
    if (rec.estado !== 'aberto') throw new ErroCadastro(409, { erro: 'Recolhimento ja concluido', codigo: 'ja_concluido' });
    if (recusarSeOsAberta && typeof rec.os_id === 'string' && M.ID_SEGURO.test(rec.os_id)) {
        const o = await ler(db.collection('atd_os').doc(rec.os_id));
        if (o.exists && o.data()?.em_aberto) {
            throw new ErroCadastro(409, {
                erro: 'Este recolhimento tem OS de retirada em aberto: conclua pela OS (ou cancele a OS antes).',
                codigo: 'recolhimento_com_os',
                os_id: o.id,
                numero: o.data()?.numero ?? null,
            });
        }
    }
    let alvo = rec;
    if (Array.isArray(devolver)) {
        const doRec = new Set((Array.isArray(rec.comodato_ids) ? rec.comodato_ids : []).map(String));
        const fora = devolver.map(String).filter((x) => !doRec.has(x));
        if (fora.length) throw new ErroCadastro(400, { erro: 'Equipamento que nao e deste recolhimento', codigo: 'comodato_de_outro_recolhimento', itens: fora.slice(0, 10) });
        alvo = { ...rec, comodato_ids: [...new Set(devolver.map(String))] };
    }
    const querDevolver = devolver === true || (Array.isArray(devolver) && devolver.length > 0);
    const dev = querDevolver
        ? await require('./comodato').prepararDevolucaoDoRecolhimento(db, ler, alvo, String(ref.id), { ator, quando })
        : null;
    const mudanca = {
        estado: 'concluido', concluido_em: quando, concluido_por: ator?.nome || ator?.id || 'painel',
        nota: typeof nota === 'string' ? nota.trim().slice(0, 300) || null : null,
        ...(dev ? { comodato_devolvidos: dev.ids } : {}),
        ...extra,
    };
    return {
        mudanca,
        devolvidos: dev ? dev.ids : [],
        gravar: (tx) => {
            tx.set(ref, mudanca, { merge: true });
            if (dev) dev.gravar(tx);
        },
        dados: { id: String(ref.id), ...rec, ...mudanca },
    };
}

function criarCadastro({ db, ponte = null, subst = null, disjuntor = null, sse = null, agora = () => Date.now(), alertar = alertaPadrao } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const avisar = () => { try { sse?.notificar('clientes'); } catch (_) { /* aviso nunca derruba */ } };

    // ── leitura ──

    async function motivos() {
        const snap = await col(M.COLECOES.motivos).limit(100).get();
        if (snap.empty) return M.MOTIVOS_PADRAO.map((m) => ({ ...m, ativo: true, origem: 'padrao' }));
        return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.descricao).localeCompare(String(b.descricao)));
    }

    async function motivo(id) {
        if (typeof id !== 'string' || !M.ID_SEGURO.test(id)) return null;
        const d = await col(M.COLECOES.motivos).doc(id).get();
        if (d.exists) return { id, ...d.data() };
        const padrao = M.MOTIVOS_PADRAO.find((m) => m.id === id);
        return padrao ? { ...padrao, ativo: true } : null;
    }

    async function editarMotivo(id, corpo = {}) {
        if (typeof id !== 'string' || !M.ID_SEGURO.test(id)) throw new ErroCadastro(400, { erro: 'id do motivo invalido' });
        const mudanca = { atualizado_em: agoraISO() };
        if (corpo.descricao !== undefined) {
            if (typeof corpo.descricao !== 'string' || corpo.descricao.trim().length < 3 || corpo.descricao.length > 120) throw new ErroCadastro(400, { erro: 'descricao: 3 a 120 caracteres' });
            mudanca.descricao = corpo.descricao.trim();
        }
        if (corpo.para !== undefined) {
            if (!Array.isArray(corpo.para) || !corpo.para.every((s) => M.STATUS.includes(s))) throw new ErroCadastro(400, { erro: `para: lista de ${M.STATUS.join('|')}` });
            mudanca.para = [...new Set(corpo.para)];
        }
        if (corpo.ativo !== undefined) mudanca.ativo = corpo.ativo === true;
        const atual = await motivo(id);
        if (!atual && !mudanca.descricao) throw new ErroCadastro(400, { erro: 'motivo novo precisa de descricao' });
        await col(M.COLECOES.motivos).doc(id).set({ ...(atual ? {} : { origem: 'painel', ativo: true, para: [], criado_em: agoraISO() }), ...mudanca }, { merge: true });
        return { id, ...(atual || {}), ...mudanca };
    }

    async function servicosDo(contratoId) {
        const snap = await col(M.COLECOES.servicos).where('contrato_id', '==', String(contratoId)).limit(20).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    }

    /** Autoridade de rede calculada agora (NAS de cada servico). */
    async function autoridadeRede(servicos) {
        const ids = [...new Set(servicos.map((s) => s.nas_id).filter((x) => x && M.ID_SEGURO.test(String(x))).map(String))];
        const nas = new Map();
        if (ids.length) {
            const refs = ids.map((i) => col(M.COLECOES.nas).doc(i));
            const docs = typeof db.getAll === 'function' ? await db.getAll(...refs) : await Promise.all(refs.map((r) => r.get()));
            for (const d of docs) if (d.exists) nas.set(d.id, d.data());
        }
        const porServico = servicos.map((s) => M.autoridadeRedeServico(s, nas.get(String(s.nas_id)) || null));
        return { contrato: M.autoridadeRedeContrato(porServico), servicos: porServico };
    }

    // Revisao do PR #79, item 7: dia/plano esperando a substituicao do carne Efi
    // ha mais de 7 dias aparece na ficha (alguem esqueceu de substituir).
    function alertasDoContrato(c) {
        const saida = [];
        const limite = agora() - 7 * 86400000;
        for (const [campo, codigo] of [['vencimento_pendente_carne', 'dia_aguarda_carne'], ['plano_pendente_carne', 'plano_aguarda_carne'], ['valor_pendente_carne', 'valor_aguarda_carne']]) {
            const m = c?.[campo];
            const desde = m?.desde ? Date.parse(m.desde) : NaN;
            if (m && Number.isFinite(desde) && desde < limite) {
                saida.push({ codigo, desde: m.desde, mensagem: 'Mudanca esperando a substituicao do carne Efi ha mais de 7 dias: substitua o carne (ou desfaca a mudanca).' });
            }
        }
        return saida;
    }

    async function lerContrato(id) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) return null;
        const d = await col(M.COLECOES.contratos).doc(String(id)).get();
        if (!d.exists) return null;
        const servicos = await servicosDo(id);
        const aut = await autoridadeRede(servicos);
        // Nada de segredo sai daqui (o importador nem copia senha).
        return {
            ...d.data(), id: d.id,
            autoridade_rede: aut.contrato,
            servicos: servicos.map((s, i) => ({ ...s, autoridade_rede: aut.servicos[i] })),
            transicoes_possiveis: M.TRANSICOES[d.data()?.status] || [],
            alertas: alertasDoContrato(d.data()),
            // Fatia A4: o valor da competencia atual (tabela/diferenciado, ajustes, isencao).
            valores: V.valorDoContrato(d.data() || {}, V.competenciaAtual(d.data() || {}, agora())),
        };
    }

    async function ficha(clienteId) {
        if (!M.ID_SEGURO.test(String(clienteId ?? ''))) return null;
        const d = await col(M.COLECOES.clientes).doc(String(clienteId)).get();
        if (!d.exists) return null;
        const snap = await col(M.COLECOES.contratos).where('cliente_id', '==', String(clienteId)).limit(20).get();
        const contratos = [];
        for (const k of snap.docs) contratos.push(await lerContrato(k.id));
        const cli = d.data() || {};
        const cl = M.contatosLista(cli);
        return {
            cliente: {
                id: d.id, ...cli, contatos_lista: cl.lista, contatos_lista_derivada: cl.derivada,
                // Fatia A3: o bloco Dados so se edita em registro nosso (senao 409 registro_do_sgp).
                registro_editavel: cli.origem === 'nosso' || snap.docs.some((k) => k.data()?.autoridade_registro === 'nosso'),
            },
            contratos: contratos.filter(Boolean),
        };
    }

    async function historico(contratoId, limite = 50) {
        if (!M.ID_SEGURO.test(String(contratoId ?? ''))) return null;
        const lim = Math.min(Math.max(parseInt(limite, 10) || 50, 1), 200);
        const snap = await col(M.COLECOES.contratos).doc(String(contratoId)).collection(M.SUB_HISTORICO).orderBy('quando', 'desc').limit(lim).get();
        return snap.docs.map((x) => ({ id: x.id, ...x.data() })).sort((a, b) => String(b.quando).localeCompare(String(a.quando)));
    }

    // ── escrita: nucleo transacional ──

    /**
     * Promessa pendente do cliente da cobranca (revisao 2 do PR #74, item 2).
     * Novas tem `cliente_id`; antigas so `numero` ('<digitos>@c.us'). O casamento
     * por telefone e o da cobranca (`cobrancaService`): os ULTIMOS 8 digitos, de
     * TODOS os telefones do cliente. Devolve { pendente, incerto }: erro na leitura
     * ou lista de pendentes cheia sem achar = incerto (quem chama nao mexe).
     */
    async function temPromessaPendente(tx, clienteId, cob) {
        try {
            const porId = await tx.get(col('promessas').where('cliente_id', '==', clienteId).where('status', '==', 'pendente').limit(1));
            if (!porId.empty) return { pendente: true, incerto: false };
            const fones = [...(Array.isArray(cob?.telefones) ? cob.telefones : []), cob?.telefone];
            const sufixos = new Set(fones.filter((t) => typeof t === 'string' || typeof t === 'number')
                .map((t) => String(t).replace(/\D/g, '')).filter((d) => d.length >= 8).map((d) => d.slice(-8)));
            if (!sufixos.size) return { pendente: false, incerto: false };
            const TETO = 300;
            const snap = await tx.get(col('promessas').where('status', '==', 'pendente').limit(TETO));
            const achou = snap.docs.some((d) => {
                const num = String(d.data()?.numero || '').replace('@c.us', '').replace(/\D/g, '');
                return num.length >= 8 && sufixos.has(num.slice(-8));
            });
            if (achou) return { pendente: true, incerto: false };
            return { pendente: false, incerto: snap.docs.length >= TETO };
        } catch (e) {
            console.error('⚠️ CADASTRO: falhou lendo promessas (cobranca fica como esta):', e?.message || e);
            return { pendente: false, incerto: true };
        }
    }

    /**
     * Grava a mudanca de status. Os dois modos passam pela MAQUINA de estados
     * (revisao do PR #74, item 5: nada de atalho):
     *   'manual'     — o painel decide; motivo obrigatorio.
     *   'divergencia'— aceitar o status que o SGP mostra num contrato de registro
     *                  NOSSO; motivo opcional (padrao "aceito do SGP").
     */
    async function aplicarStatus(id, { para, motivo_id = null, observacao = null, versao, modo = 'manual', extraContrato = null }, ator) {
        if (!['manual', 'divergencia'].includes(modo)) throw new Error(`modo invalido: ${modo}`);
        if (!M.STATUS.includes(para)) throw new ErroCadastro(400, { erro: `para deve ser ${M.STATUS.join('|')}`, codigo: 'status_invalido' });
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        let mot = null;
        if (modo === 'manual' || motivo_id) {
            mot = await motivo(motivo_id);
            if (!mot || mot.ativo === false) throw new ErroCadastro(400, { erro: 'motivo_id obrigatorio (lista em /api/cadastro/motivos)', codigo: 'motivo_invalido' });
            if (Array.isArray(mot.para) && mot.para.length && !mot.para.includes(para)) throw new ErroCadastro(400, { erro: `O motivo "${mot.descricao}" nao serve para ${para}`, codigo: 'motivo_invalido' });
        } else {
            mot = { id: null, descricao: 'Aceito do SGP (divergencia)' };
        }
        const obs = typeof observacao === 'string' ? observacao.trim().slice(0, 500) || null : null;
        const quando = agoraISO();
        const ref = col(M.COLECOES.contratos).doc(String(id));

        return db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
            const c = snap.data();
            if (versao === undefined || versao === null || Number(versao) !== Number(c.versao)) {
                throw new ErroCadastro(409, { erro: 'Alguem mudou este contrato agora. Recarregue e confira.', codigo: 'versao', atual: { versao: c.versao ?? null, status: c.status ?? null } });
            }
            {
                if (c.status === para) throw new ErroCadastro(409, { erro: `O contrato ja esta ${para}`, codigo: 'sem_mudanca' });
                if (!M.podeTransitar(c.status, para)) {
                    throw new ErroCadastro(409, { erro: `De ${c.status ?? '(desconhecido)'} nao vai para ${para}`, codigo: 'transicao_invalida', possiveis: M.TRANSICOES[c.status] || [] });
                }
                // Decisao 1: POP de socio trabalha no SGP. So a ponte (que muda o SGP
                // de verdade) deixa mexer aqui; sem ela, a mudanca e feita la.
                // Aceitar divergencia so existe para registro nosso.
                // Aceitar divergencia: registro nosso, ou contrato do socio em que o
                // painel ficou na frente da copia (`divergencia_painel`, item 7 da revisao 2).
                if (modo === 'divergencia' && c.autoridade_registro !== 'nosso' && !c.divergencia_painel) {
                    throw new ErroCadastro(409, { erro: 'Divergencia so se aceita em contrato de registro nosso', codigo: 'registro_do_sgp' });
                }
                if (modo === 'manual' && c.autoridade_registro !== 'nosso' && !(M.ponteLigada() && M.PONTE_STATUS.includes(para))) {
                    throw new ErroCadastro(409, { erro: 'Este contrato e de um POP que ainda trabalha no SGP: mude o status la; o painel atualiza pela copia.', codigo: 'registro_do_sgp' });
                }
            }

            // Revisao do PR #76, item 12: contrato que sai de vez (cancelado/inviavel)
            // libera o login PPPoE nascido no painel (reserva `cad_logins` + servico
            // inativo). O `cad_documentos` fica: a pessoa continua existindo.
            const liberar = [];
            if (para === 'cancelado' || para === 'inviavel') {
                const ss = await tx.get(col(M.COLECOES.servicos).where('contrato_id', '==', String(id)).limit(20));
                for (const s of ss.docs) {
                    const sv = s.data() || {};
                    if (sv.origem !== 'nosso') continue;
                    const l = String(sv.login_min || sv.login || '').toLowerCase();
                    const rl = l && M.ID_SEGURO.test(l) ? col(M.COLECOES.logins).doc(l) : null;
                    const dl = rl ? await tx.get(rl) : null;
                    liberar.push({ servico: s.ref || col(M.COLECOES.servicos).doc(s.id), reserva: dl?.exists && String(dl.data()?.contrato_id) === String(id) ? rl : null, versao: sv.versao });
                }
            }
            // Revisao 2 do PR #76, item 4: o "Aplicar no SGP: criar login" deste contrato,
            // se ainda aberto, vira 'ignorada' na mesma transacao (nao criar no SGP quem saiu).
            let itemLogin = null;
            if (para === 'cancelado' || para === 'inviavel') {
                const ri = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(id, 'login'));
                const di = await tx.get(ri);
                if (di.exists && !aplicarSgp.ESTADOS_FIM.includes(di.data()?.estado)) itemLogin = ri;
            }

            const efeito = M.EFEITO_COBRANCA[para];
            let cobRef = null; let cob = null; let reg = null; let promessa = { pendente: false, incerto: false }; let outroContrato = null;
            if (c.cobranca_cliente_id && efeito && M.ID_SEGURO.test(String(c.cobranca_cliente_id))) {
                cobRef = col(M.COLECOES.cobranca).doc(String(c.cobranca_cliente_id));
                const cs = await tx.get(cobRef);
                cob = cs.exists ? cs.data() : null;
                // Revisao 2 do PR #76, item 10: registro que hoje segue OUTRO contrato
                // (reaproveitado por um contrato novo da mesma pessoa) nao e projetado aqui.
                if (cob && cob.contrato_id && String(cob.contrato_id) !== String(id)) { outroContrato = String(cob.contrato_id); cob = null; }
                if (cob && efeito === 'recalcular' && foraDoCiclo(cob) && bloqueioEhNosso(cob, id)) {
                    const ciclo = getCicloAtual(parseInt(cob.dia_vencimento, 10) || 10, new Date(agora()));
                    const rs = await tx.get(cobRef.collection('historico_pagamentos').doc(ciclo.docId));
                    reg = rs.exists ? rs.data() : null;
                    promessa = await temPromessaPendente(tx, String(c.cobranca_cliente_id), cob);
                }
            }

            const mudanca = {
                status: para, status_desde: quando, motivo_id: mot?.id ?? null, motivo_status: mot?.descricao ?? c.motivo_status_sgp ?? null,
                versao: (Number(c.versao) || 0) + 1, atualizado_em: quando, atualizado_por: quem(ator),
                // A importacao nao desfaz mudanca do painel mais nova que a copia (item 8).
                status_origem: 'painel',
                divergencia_painel: null,
                // Gravado NA MESMA transacao (revisao 2, item 5): ex. efeitos do cancelamento.
                ...(typeof extraContrato === 'function' ? extraContrato(c) : (extraContrato || {})),
            };
            tx.update(ref, mudanca);
            for (const x of liberar) {
                tx.set(x.servico, { ativo: false, login_liberado_em: quando, versao: (Number(x.versao) || 0) + 1, atualizado_em: quando }, { merge: true });
                if (x.reserva) tx.delete(x.reserva);
            }
            tx.set(ref.collection(M.SUB_HISTORICO).doc(), {
                de: c.status ?? null, para, motivo_id: mot?.id ?? null, motivo: mot?.descricao ?? null, modo,
                usuario_id: ator?.id ?? null, usuario_nome: quem(ator), quando, observacao: obs,
            });
            const proj = projecaoCobranca(efeito, cob, {
                agoraISO: quando, motivo: mot?.descricao, contratoStatus: para, contratoId: id, regCiclo: reg,
                promessaPendente: promessa.pendente, promessaIncerta: promessa.incerto,
            });
            if (proj) tx.update(cobRef, proj);
            if (itemLogin) {
                tx.set(itemLogin, { estado: 'ignorada', concluido_em: quando, concluido_por: quem(ator), nota: `Contrato ${para} antes de aplicar no SGP.` }, { merge: true });
            }
            let aviso = outroContrato ? `A cobranca deste contrato agora segue o contrato ${outroContrato}: nao foi mexida.` : null;
            if (cob && efeito === 'recalcular' && foraDoCiclo(cob)) {
                if (!bloqueioEhNosso(cob, id)) aviso = 'A cobranca foi bloqueada/cancelada fora deste contrato: nao foi desbloqueada. Confira na lista.';
                else if (promessa.incerto) aviso = 'Nao deu para conferir as promessas: a cobranca ficou como estava. Confira na lista.';
            }
            return {
                de: c.status ?? null,
                contrato: { ...c, ...mudanca, id: String(id) },
                cobranca: cobRef ? { cliente_id: String(c.cobranca_cliente_id), antes: cob?.status ?? null, depois: proj ? proj.status : (cob?.status ?? null), mudou: Boolean(proj), aviso } : null,
            };
        });
    }

    /** Efeito na rede, depois do commit. Nunca lanca: o cadastro ja mudou. */
    async function efeitoNaRede(contrato, de, para, ator, extra = {}) {
        let aut = 'sgp';
        try { aut = (await autoridadeRede(await servicosDo(contrato.id))).contrato; } catch (_) { /* conservador: sgp */ }
        if (aut === 'nosso') {
            return { estado: 'sem_efeito', mensagem: 'A rede deste contrato e nossa, mas o RADIUS proprio ainda nao existe (fatia B): nada foi aplicado na conexao.' };
        }
        // Nunca lanca (revisao 2, item 3): o cadastro ja mudou; falhar aqui vira
        // estado proprio na resposta + log + alerta ao dono.
        const abrirItem = async (descricao) => {
            try {
                const pendencia_id = await aplicarSgp.abrir(db, {
                    contrato_id: contrato.id, cliente_id: contrato.cliente_id ?? null, pop_id: contrato.pop_id ?? null,
                    tipo: 'status', campos: { status: para }, descricao, ator, agoraISO: agoraISO(),
                });
                return { estado: 'aplicar_no_sgp', pendencia_id, mensagem: `Mude no SGP: ${descricao}` };
            } catch (e) {
                const texto = `Cadastro: contrato ${contrato.id} mudou para ${para}, mas nao consegui abrir "Aplicar no SGP" (${e?.message || e}). Mude no SGP a mao.`;
                console.error(`⚠️ ${texto}`);
                try { Promise.resolve(alertar('cadastro_aplicar_sgp_falhou', texto)).catch(() => {}); } catch (_) { /* alerta nunca derruba */ }
                return { estado: 'falhou_abrir_item', erro: String(e?.message || e).slice(0, 200), mensagem: `Mude no SGP a mao: ${descricao}` };
            }
        };
        if (para === 'reduzido') return { estado: 'sgp_decide', mensagem: 'O SGP reduz a velocidade sozinho pela politica do plano: aqui mudou so o cadastro.' };
        if (!M.PONTE_STATUS.includes(para)) return abrirItem(`contrato ${contrato.id} para ${para}`);
        if (!M.ponteLigada() || !ponte) return abrirItem(`contrato ${contrato.id} para ${para} (ponte desligada)`);

        const reserva = disjuntor ? disjuntor.reservar({ acao: `status ${para}`, quem: quem(ator), pop: contrato.pop_id ?? null }, { acessoTotal: Boolean(extra.acessoTotal) }) : null;
        if (reserva?.negado) {
            const r = await abrirItem(`contrato ${contrato.id} para ${para} (escrita de rede pausada pelo disjuntor)`);
            return { ...r, estado: 'pausado', pausado_ate: reserva.negado.ate };
        }
        const r = await ponte.statusSgp({
            contratoId: contrato.id, de, para, pop: contrato.pop_id ?? null, motivo: contrato.motivo_status ?? null,
            chave: extra.chave ?? null, ip: extra.ip ?? null, usuario_id: ator?.id ?? null, usuario_nome: quem(ator),
        });
        if (r.erro) {
            if (reserva && disjuntor) disjuntor.desfazer(reserva.marca);
            // Revisao do PR #74, item 3: a mudanca NAO chegou ao SGP por este pedido
            // (qualquer recusa) -> vira tarefa manual, nunca fica so na resposta.
            const item = await abrirItem(`contrato ${contrato.id} para ${para} (ponte recusou: ${r.erro})`);
            return { ...item, estado: 'ponte_recusada', codigo: r.erro, job: r.job ?? null, mensagem: r.erro === 'ja_em_andamento' ? 'Ja existe uma mudanca de status indo para o SGP neste contrato; ficou tambem em "Aplicar no SGP".' : 'A ponte nao aceitou o pedido; nada foi enviado ao SGP. Ficou em "Aplicar no SGP".' };
        }
        return { estado: 'ponte', job: r.job, reaproveitado: Boolean(r.reaproveitado) };
    }

    async function mudarStatus(id, corpo = {}, ator = null, extra = {}) {
        if (corpo.para === 'cancelado') throw new ErroCadastro(400, { erro: 'Cancelar tem rota propria (/cancelar/simular e /cancelar)', codigo: 'use_cancelar' });
        const r = await aplicarStatus(id, { ...corpo, modo: 'manual' }, ator);
        avisar();
        const rede = await efeitoNaRede(r.contrato, r.de, corpo.para, ator, extra);
        return { ok: true, contrato_id: String(id), de: r.de, para: corpo.para, versao: r.contrato.versao, cobranca: r.cobranca, rede };
    }

    // ── cancelamento ──

    async function onusDo(servicos) {
        const saida = new Map();
        for (const s of servicos.slice(0, 5)) {
            if (!s.login) continue;
            const snap = await col('sgp_onus').where('login', '==', s.login).limit(3).get();
            for (const d of snap.docs) {
                const o = d.data() || {};
                saida.set(d.id, { onuId: d.id, serial: o.phy_addr ?? null, olt: o.olt_name ?? null, slot: o.slot ?? null, pon: o.pon ?? null, login: s.login });
            }
            if (!snap.docs.length && s.onu?.serial) saida.set(`serial:${s.onu.serial}`, { onuId: null, serial: s.onu.serial, login: s.login });
        }
        return [...saida.values()];
    }

    // Efeitos do cancelamento que ainda faltam (revisao do PR #74, item 4). Ficam
    // gravados no contrato (`efeitos_cancelamento`) e /cancelar num contrato ja
    // cancelado roda SO estes, de forma idempotente.
    const pendentesDe = (c) => {
        const e = c?.efeitos_cancelamento || {};
        return { efi: e.efi_pendente === true, onu: e.onu_pendente === true, recolhimento: e.recolhimento_pendente === true };
    };

    async function simularCancelamento(id) {
        const c = await lerContrato(id);
        if (!c) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        if (c.status === 'cancelado') {
            const p = pendentesDe(c);
            return {
                contrato_id: c.id, status_atual: c.status, ja_cancelado: true, confirmacao: c.id,
                pendentes: p, efeitos_cancelamento: c.efeitos_cancelamento || null,
                mensagem: (p.efi || p.onu || p.recolhimento) ? 'Cancelado; falta concluir os efeitos marcados em `pendentes` (chame /cancelar de novo).' : 'Cancelado, sem efeito pendente.',
            };
        }
        let efi = null;
        let donoCob = null;
        if (c.cobranca_cliente_id && M.ID_SEGURO.test(String(c.cobranca_cliente_id))) {
            const d = await col(M.COLECOES.cobranca).doc(String(c.cobranca_cliente_id)).get();
            const dono = d.exists ? d.data()?.contrato_id : null;
            if (dono && String(dono) !== String(c.id)) donoCob = String(dono);
        }
        if (donoCob) efi = { pulado: 'cobranca_de_outro_contrato', contrato_id: donoCob };
        else if (c.cobranca_cliente_id && subst && !c.cobranca_ligacao_em_revisao) {
            try { efi = await subst().simularCancelamento(String(c.cobranca_cliente_id)); } catch (e) { efi = { erro: e?.corpo?.erro || e?.message || 'falhou' }; }
        }
        if (c.cobranca_ligacao_em_revisao) efi = { erro: 'A ligacao deste contrato com a lista de cobranca esta em revisao: nao cancela parcela Efi.', codigo: 'ligacao_cobranca_em_revisao' };
        const onus = await onusDo(c.servicos || []);
        // Fatia A5: equipamento em comodato que ainda esta com o cliente (vai no recolhimento).
        let comodato = [];
        try {
            comodato = (await require('./comodato').itensFora(db, c.id)).map(({ ref: _r, historico: _h, ...i }) => i);
        } catch (_) { comodato = []; }
        const pelaPonte = c.autoridade_rede === 'sgp' && M.ponteLigada();
        return {
            contrato_id: c.id, status_atual: c.status, versao: c.versao ?? null,
            confirmacao: c.id,
            autoridade_registro: c.autoridade_registro, autoridade_rede: c.autoridade_rede,
            cobranca: c.cobranca_cliente_id ? { cliente_id: c.cobranca_cliente_id, ficara: 'cancelado', em_revisao: Boolean(c.cobranca_ligacao_em_revisao) } : null,
            efi,
            onus,
            comodato,
            opcoes: {
                remover_onu: onus.some((o) => o.onuId),
                abrir_recolhimento: true,
                cancelar_parcelas_efi: Boolean(efi && !efi.erro && efi.total_a_cancelar > 0),
            },
            rede: c.autoridade_rede === 'nosso'
                ? 'RADIUS proprio ainda nao existe (fatia B): a conexao nao muda.'
                : (pelaPonte ? 'A ponte vai cancelar o contrato no SGP e conferir.' : 'Vai para "Aplicar no SGP": cancele no SGP.'),
        };
    }

    /** Roda os efeitos marcados e grava o que ainda falta. Nunca lanca. */
    async function rodarEfeitos(id, c, pedidos, ator) {
        const saida = { efi: null, onu: null, recolhimento: null };
        const falta = { ...pedidos };

        // Decisao 3: so o nosso pagamento importa. Parcelas FUTURAS; vencida fica (divida).
        // Revisao 2, item 4: o cliente de cobranca e SO o gravado no cancelamento
        // (`efeitos_cancelamento.cobranca_cliente_id`), nunca o da ligacao de agora.
        const cobId = c.efeitos_cancelamento?.cobranca_cliente_id ?? null;
        // Revisao 2 do PR #76, item 5/10: registro que hoje segue OUTRO contrato (a
        // mesma pessoa mudou de endereco) nao tem parcela Efi cancelada por este.
        let deOutro = null;
        if (pedidos.efi && cobId && M.ID_SEGURO.test(String(cobId))) {
            try {
                const d = await col(M.COLECOES.cobranca).doc(String(cobId)).get();
                const dono = d.exists ? d.data()?.contrato_id : null;
                if (dono && String(dono) !== String(id)) deOutro = String(dono);
            } catch (_) { /* sem ler, segue a regra normal */ }
        }
        if (pedidos.efi) {
            if (!cobId) { saida.efi = { pulado: 'contrato_sem_cobranca_no_painel' }; falta.efi = false; }
            else if (deOutro) { saida.efi = { pulado: 'cobranca_de_outro_contrato', contrato_id: deOutro }; falta.efi = false; }
            else if (!subst) saida.efi = { erro: 'Efi indisponivel' };
            else {
                try {
                    saida.efi = await subst().cancelarParcelas(String(cobId), { confirmar: true });
                    const sobrou = (saida.efi?.carnes || []).some((k) => k.erro || (Array.isArray(k.falhas) && k.falhas.length));
                    falta.efi = sobrou;
                } catch (e) {
                    saida.efi = { erro: e?.corpo?.erro || e?.message || 'falhou', codigo: e?.corpo?.codigo ?? null };
                }
            }
        }

        // Decisao 2: ONU e recolhimento sao OFERECIDOS, nunca automaticos.
        const onus = (pedidos.onu || pedidos.recolhimento) ? await onusDo(await servicosDo(id)) : [];
        if (pedidos.onu) {
            // Executa pelo fluxo de ONU que ja existe (permissao e auditoria proprias,
            // serial conferido): o painel chama a rota com o que vai aqui. Pendente
            // ate a copia nao mostrar mais ONU nos logins do contrato.
            // Revisao do PR #76, item 16: so fica PENDENTE a ONU que tem serial na
            // copia (a rota de ONU confere o serial). Sem serial = aviso proprio,
            // nunca pendente para sempre.
            const comId = onus.filter((o) => o.onuId);
            const comSerial = comId.filter((o) => o.serial);
            const semSerial = comId.filter((o) => !o.serial);
            saida.onu = {
                pedido: true,
                executar: comSerial.map((o) => ({ rota: 'POST /api/fttx/operacao', corpo: { onuId: o.onuId, phyAddr: o.serial, comando: 'desautorizar' } })),
                sem_onu_na_copia: !comId.length,
                onu_sem_serial: semSerial.map((o) => ({ onuId: o.onuId, login: o.login ?? null, olt: o.olt ?? null, slot: o.slot ?? null, pon: o.pon ?? null })),
            };
            falta.onu = comSerial.length > 0;
        }
        if (pedidos.recolhimento) {
            // Id fixo por contrato: rodar de novo nao abre outro recolhimento.
            const rid = `cancel-${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}`;
            const ref = col(M.COLECOES.recolhimentos).doc(rid);
            // Fatia A5 (revisao do PR #83, item 1): o recolhimento e os itens de comodato
            // sao lidos e gravados NA MESMA transacao (o filtro com_cliente e feito la
            // dentro: item recolhido/devolvido agora nao entra nem e sobrescrito).
            const quando = agoraISO();
            const { itensFora } = require('./comodato');
            // Nunca lanca (rodarEfeitos): falhou = o recolhimento fica pendente.
            const r = await db.runTransaction(async (tx) => {
                const ler = (x) => tx.get(x);
                const ja = await ler(ref);
                if (ja.exists) return { ja: true, estado: ja.data()?.estado, comodato_ids: ja.data()?.comodato_ids || [] };
                const itens = (await itensFora(db, id, ler)).filter((i) => i.estado === 'com_cliente');
                const comodatoIds = itens.map((i) => i.id);
                tx.set(ref, {
                    contrato_id: String(id), cliente_id: c.cliente_id ?? null, pop_id: c.pop_id ?? null,
                    equipamentos: [
                        ...onus.map((o) => ({ serial: o.serial ?? null, login: o.login ?? null })),
                        ...itens.filter((i) => !onus.some((o) => o.serial && o.serial === i.serial))
                            .map((i) => ({ serial: i.serial ?? null, mac: i.mac ?? null, tipo: i.tipo ?? null, modelo: i.modelo ?? null })),
                    ],
                    comodato_ids: comodatoIds,
                    motivo: 'cancelamento', estado: 'aberto', criado_em: quando, criado_por: quem(ator),
                    concluido_em: null, concluido_por: null, nota: null,
                });
                for (const i of itens) {
                    tx.update(i.ref, {
                        estado: 'recolhimento_aberto', recolhimento_id: rid, versao: (Number(i.versao) || 0) + 1, atualizado_em: quando,
                        historico: [...(Array.isArray(i.historico) ? i.historico : []), { acao: 'recolhimento_aberto', em: quando, por: quem(ator), usuario_id: ator?.id ?? null, recolhimento_id: rid }].slice(-30),
                    });
                }
                return { ja: false, estado: 'aberto', comodato_ids: comodatoIds };
            }).catch((e) => ({ erro: e?.message || 'falhou' }));
            if (r.erro) saida.recolhimento = { id: rid, erro: r.erro };
            else {
                saida.recolhimento = { id: rid, estado: r.estado, ja_existia: r.ja, comodato_ids: r.comodato_ids };
                falta.recolhimento = false;
            }
        }
        const efeitos = {
            efi_pendente: Boolean(falta.efi), onu_pendente: Boolean(falta.onu), recolhimento_pendente: Boolean(falta.recolhimento),
            cobranca_cliente_id: cobId, atualizado_em: agoraISO(),
        };
        try {
            await col(M.COLECOES.contratos).doc(String(id)).set({ efeitos_cancelamento: efeitos }, { merge: true });
        } catch (e) { saida.erro_gravando_pendencias = e.message; }
        return { ...saida, pendentes: { efi: efeitos.efi_pendente, onu: efeitos.onu_pendente, recolhimento: efeitos.recolhimento_pendente } };
    }

    async function cancelar(id, corpo = {}, ator = null, extra = {}) {
        if (String(corpo.confirmacao ?? '').trim() !== String(id)) {
            throw new ErroCadastro(400, { erro: 'Digite o numero do contrato para confirmar', codigo: 'confirmacao' });
        }
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const atualSnap = await col(M.COLECOES.contratos).doc(String(id)).get();
        if (!atualSnap.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const atual = atualSnap.data();

        if (atual.status === 'cancelado') {
            // Ja cancelado: so os efeitos pendentes, nada novo.
            const p = pendentesDe(atual);
            if (!p.efi && !p.onu && !p.recolhimento) throw new ErroCadastro(409, { erro: 'O contrato ja esta cancelado e nao tem efeito pendente', codigo: 'sem_mudanca' });
            const ef = await rodarEfeitos(id, atual, p, ator);
            return { ok: true, contrato_id: String(id), ja_cancelado: true, para: 'cancelado', versao: atual.versao ?? null, rede: null, cobranca: null, ...ef };
        }

        // Item 12: ligacao com a cobranca em revisao + pedido de cancelar parcela = recusa antes de gravar.
        if (corpo.cancelar_parcelas_efi === true && atual.cobranca_ligacao_em_revisao) {
            throw new ErroCadastro(409, { erro: 'A ligacao deste contrato com a lista de cobranca esta em revisao (veja divergencias): nao cancelo parcela Efi. Resolva a ligacao ou cancele sem as parcelas.', codigo: 'ligacao_cobranca_em_revisao' });
        }
        const pedidos = { efi: corpo.cancelar_parcelas_efi === true, onu: corpo.remover_onu === true, recolhimento: corpo.abrir_recolhimento === true };
        const algum = pedidos.efi || pedidos.onu || pedidos.recolhimento;
        // Revisao 2, item 5: os efeitos pendentes nascem NA transacao do cancelamento
        // (cair no meio nao perde nada), com o cliente de cobranca daquele momento.
        const extraContrato = algum ? (c) => {
            // Conferido de novo dentro da transacao: a marca pode ter chegado agora.
            if (pedidos.efi && c.cobranca_ligacao_em_revisao) {
                throw new ErroCadastro(409, { erro: 'A ligacao deste contrato com a lista de cobranca esta em revisao: nao cancelo parcela Efi.', codigo: 'ligacao_cobranca_em_revisao' });
            }
            return ({
            efeitos_cancelamento: {
                efi_pendente: pedidos.efi, onu_pendente: pedidos.onu, recolhimento_pendente: pedidos.recolhimento,
                cobranca_cliente_id: c.cobranca_cliente_id ?? null, atualizado_em: agoraISO(),
            },
            ...(pedidos.onu ? { remover_onu_pedido: { em: agoraISO(), por: quem(ator) } } : {}),
            });
        } : null;
        const r = await aplicarStatus(id, { para: 'cancelado', motivo_id: corpo.motivo_id, observacao: corpo.observacao, versao: corpo.versao, modo: 'manual', extraContrato }, ator);
        avisar();
        const rede = await efeitoNaRede(r.contrato, r.de, 'cancelado', ator, extra);
        const ef = (pedidos.efi || pedidos.onu || pedidos.recolhimento)
            ? await rodarEfeitos(id, r.contrato, pedidos, ator)
            : { efi: null, onu: null, recolhimento: null, pendentes: { efi: false, onu: false, recolhimento: false } };
        return { ok: true, contrato_id: String(id), de: r.de, para: 'cancelado', versao: r.contrato.versao, cobranca: r.cobranca, rede, ...ef };
    }

    // ── recolhimentos (tarefa simples, decisao 2) ──

    async function recolhimentos({ estado = 'aberto', limite = 100 } = {}) {
        const lim = Math.min(Math.max(parseInt(limite, 10) || 100, 1), 200);
        const snap = await col(M.COLECOES.recolhimentos).where('estado', '==', estado).limit(lim).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
    }

    /**
     * Fatia A5: `comodato_devolvido: true` devolve, na MESMA transacao, os itens de
     * comodato que vieram neste recolhimento. Sem ele, o comodato nao muda (quem
     * recolhe confirma o que voltou).
     */
    async function concluirRecolhimento(id, { nota = null, comodato_devolvido: devolver = false } = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Recolhimento nao encontrado' });
        if (devolver !== undefined && devolver !== null && typeof devolver !== 'boolean') throw new ErroCadastro(400, { erro: 'comodato_devolvido deve ser true/false', codigo: 'dados_invalidos' });
        const ref = col(M.COLECOES.recolhimentos).doc(String(id));
        const quando = agoraISO();
        const recusarSeOsAberta = process.env.OS_ENABLED === 'true';
        return db.runTransaction(async (tx) => {
            const p = await prepararConclusaoRecolhimento(db, (x) => tx.get(x), ref, { nota, devolver: devolver === true, ator, quando, recusarSeOsAberta });
            p.gravar(tx);
            return p.dados;
        });
    }

    return {
        motivos, motivo, editarMotivo, lerContrato, ficha, historico, servicosDo, autoridadeRede,
        aplicarStatus, efeitoNaRede, mudarStatus, simularCancelamento, cancelar, recolhimentos, concluirRecolhimento,
    };
}

module.exports = { criarCadastro, ErroCadastro, prepararConclusaoRecolhimento, statusDeVolta, projecaoCobranca, bloqueioEhNosso };
