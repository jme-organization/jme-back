// routes/fttx.js
// =====================================================
// Operacao de ONU pelo painel: leitura, e a fila de desautorizar/resetar.
//
// A escrita so funciona com FTTX_ESCRITA_HABILITADA=true, que nasce desligada.
// Pelo plano, a primeira operacao real acontece numa sessao combinada, com o
// dono olhando, pra provar o protocolo de cada rota contra producao.
// Autorizar (fase 2) nao esta aqui: depende do `onutype`, que responde 403.
//
// Todas estas rotas ja nascem atras do requireAuth global (index.js:172).
//
// Plano: .specs/planos/fttx-onu-painel.md
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const fttx = require('../services/fttxService');
const fttxClientes = require('../services/fttxClientes');
const fttxLista = require('../services/fttxLista');
const redeOnline = require('../services/redeOnline');
const fttxJobs = require('../services/fttxJobs');
const fttxDiag = require('../services/fttxDiagnostico');
const sgpGate = require('../services/sgpGate');
const escopo = require('../middleware/permissao');
const popRede = require('../services/popRede');
const guarda = require('../services/redeGuarda');
const disjuntor = require('../services/disjuntorRede');
const { criarRedeOs } = require('../services/redeOs');

// Recusa de operacao -> resposta HTTP. Cada uma diz o que fazer, porque "erro"
// numa tela de onde se derruba cliente nao ajuda ninguem.
const RECUSAS = {
    comando_invalido:  [400, 'Comando desconhecido'],
    escrita_desligada: [503, 'A operacao de ONU esta desligada (FTTX_ESCRITA_HABILITADA)'],
    sgp_indisponivel:  [502, 'O SGP nao respondeu — nada foi enviado'],
    nao_encontrada:    [404, 'ONU nao encontrada na OLT'],
    serial_divergente: [409, 'O serial desta ONU mudou desde que a tela carregou — recarregue antes de agir'],
    ja_em_andamento:   [409, 'Ja existe uma operacao em andamento para esta ONU'],
    alvo_incompleto:   [400, 'Faltou serial, slot ou PON'],
    ja_autorizada:     [409, 'Ja existe uma ONU com esse serial na OLT — ela nao esta esperando autorizacao'],
};

// Motivo escrito (fase D2): obrigatorio no que tira o cliente do ar por tempo
// indeterminado (desautorizar, autorizar), opcional no reset. Vai para o job e a
// auditoria. Revisao do PR #69, item 1: so e EXIGIDO com
// FTTX_MOTIVO_OBRIGATORIO=true (padrao false), para o painel de hoje, que ainda
// nao manda o campo, seguir funcionando. Sem motivo, o registro diz isso.
const SEM_MOTIVO = '(sem motivo — painel antigo)';
const motivoObrigatorio = () => process.env.FTTX_MOTIVO_OBRIGATORIO === 'true';
function lerMotivo(req, pesada) {
    const bruto = req.body?.motivo;
    if (bruto !== undefined && bruto !== null && typeof bruto !== 'string') return { erro: 'motivo precisa ser texto' };
    const motivo = typeof bruto === 'string' ? bruto.trim() : '';
    if (motivo.length > 200) return { erro: 'motivo: no maximo 200 caracteres' };
    if (pesada && motivo.length < 3) {
        if (motivoObrigatorio()) return { erro: 'Escreva o motivo (3 a 200 caracteres)' };
        req.motivoAcao = SEM_MOTIVO;
        return { motivo: SEM_MOTIVO };
    }
    if (motivo) req.motivoAcao = motivo;
    return { motivo: motivo || null };
}

// Travas das rotas de ONU que JA existiam (revisao do PR #69, itens 2 e 3; revisao 2,
// item 2): sem "so dono" (vale so para /api/rede/*); token legado segue escrevendo
// enquanto ACEITAR_TOKEN_LEGADO != 'false'; a entrada de EMERGENCIA nao escreve na
// rede (decisao do dono: ele tem login com nome). REDE_ESCRITA_POPS vale (padrao:
// todos). O disjuntor aqui so CONTA a escrita — nunca pausa nem responde 503 —,
// a nao ser com REDE_DISJUNTOR_ONU=true (padrao false).
const disjuntorBarraOnu = () => process.env.REDE_DISJUNTOR_ONU === 'true';
const travasOnu = () => ({ flagRede: false, exigeSoDono: false, aceitaLegado: true, respeitaDisjuntor: disjuntorBarraOnu() });

const RECUSA_CHAVE = {
    chave_reutilizada: [409, 'Esta chave ja foi usada para outro pedido — gere uma chave nova'],
    conferencia_indisponivel: [503, 'Nao foi possivel conferir se este pedido ja foi feito — nada foi enviado. Tente de novo.'],
};

/** Idempotencia antes das recargas (memoria + log_fttx). Responde e devolve true se ja tratou. */
async function responderRepetido(req, res, comando, campos, chave) {
    if (!req.ator?.id) return false;
    const r = await fttxJobs.existentePorChave(req.ator.id, chave, fttxJobs.hashDoPedido(comando, campos));
    if (!r) return false;
    if (r.erro) {
        const [status, erro] = RECUSA_CHAVE[r.erro];
        res.status(status).json({ ok: false, erro, codigo: r.erro });
        return true;
    }
    res.status(202).json({ ok: true, job: r.job, reaproveitado: true });
    return true;
}

// O SGP fora do ar e a integracao desligada sao coisas diferentes, e o painel
// precisa distinguir: uma pede paciencia, a outra pede .env.
function respostaIndisponivel(res) {
    if (!fttx.fttxAtivo()) {
        return res.status(503).json({ ok: false, erro: 'Integracao FTTH desligada (SGP_APP/SGP_TOKEN ausentes)' });
    }
    return res.status(502).json({ ok: false, erro: 'SGP nao respondeu' });
}

// Usuario com POP restrito so ve o que e de um POP dele (revisao de seguranca,
// item 12). POP sempre derivado no servidor (services/popRede.js); ONU que nao
// da para ligar a um POP so aparece para quem tem todos.
/**
 * Logins caidos pelo espelho `sessoes_agora/atual` (1 leitura), quando o
 * coletor nao roda neste processo. So com leitura de ate 15 min; senao null.
 */
async function caidosDoEspelho(db) {
    try {
        const d = await db.collection(redeOnline.COL_AGORA).doc(redeOnline.DOC_AGORA).get();
        if (!d.exists) return null;
        const a = d.data() || {};
        const lido = Date.parse(a.lido_em || '');
        if (!Number.isFinite(lido) || Date.now() - lido > 15 * 60 * 1000) return null;
        const caidos = new Set(Object.keys(a.ausentes || {}));
        for (const [l, e] of Object.entries(a.eventos || {})) if (e && !e.voltou_em) caidos.add(l);
        return caidos;
    } catch (_) {
        return null;
    }
}

const meuJob = (req) => (escopo.popRestrito(req) ? { usuario_id: req.ator?.id ?? null } : {});

module.exports = function setupRotasFttx(app, ctx) {
    const { db: firebaseDb, sseService } = ctx;
    fttxJobs.usarDb(firebaseDb);
    fttxJobs.usarSse(sseService);
    // Fatia E4: acao de dentro da OS (`os_id`) e o limite `exige_os`.
    const redeOs = criarRedeOs({ db: firebaseDb, sse: sseService });

    // ONU de outro POP responde 404, como se nao existisse.
    async function onuForaDoPop(req, id, phyAddr) {
        if (!escopo.popRestrito(req)) return false;
        const pop = await popRede.popDaOnu(firebaseDb, id, phyAddr);
        return !pop || !escopo.popPermitido(req, pop);
    }

    // Job que ficou 'enviado' quando o processo morreu vira 'indeterminado'.
    // Deploy acontece no meio de operacao, e o dono precisa saber disso.
    fttxJobs.fecharPendentesDoBootAnterior().catch(() => {});

    // Estado da integracao. Sem isso, tela vazia e indistinguivel de tela quebrada.
    app.get('/api/fttx/status', (req, res) => {
        try {
            return res.json({
                ok: true,
                ativo: fttx.fttxAtivo(),
                escritaHabilitada: fttx.escritaHabilitada(),
                oltId: fttx.OLT_ID,
                cacheMs: fttx.CACHE_MS,
                padroes: { vlan: fttx.VLAN_PADRAO, onutype: fttx.ONU_TYPE, onutemplate: fttx.ONU_TEMPLATE_HUAWEI },
                modos: Object.keys(fttx.MODOS),
                portao: sgpGate.estado(),
            });
        } catch (e) {
            return falhou(res, e, 'fttx/status', { ok: false });
        }
    });

    // As ONUs, com o cliente anexado quando da pra saber com certeza.
    // `?fresco=1` pula a copia de 60s (o botao "atualizar agora").
    app.get('/api/fttx/onus', async (req, res) => {
        try {
            const fresco = req.query.fresco === '1' || req.query.fresco === 'true';
            const lista = await fttx.listarOnus({ fresco });
            if (!lista) return respostaIndisponivel(res);

            const todas = await fttxClientes.anexarClientes(lista.onus);
            const resolver = await popRede.resolvedorCompartilhado(firebaseDb);
            let onus = await escopo.filtrarPorPop(req, todas, (o) => resolver.onuDaLista(o));

            // `?pop=` e `?fora=1` recortam ANTES do resumo e da pagina: total,
            // total_geral, paginas e resumo contam so o recorte.
            const filtros = fttxLista.lerFiltros(req.query);
            if (filtros.pop) {
                // Nome curto so com a lista de POPs da porta (sem ela, so o exato).
                const pops = await escopo.carregarPopsConhecidos(firebaseDb, req);
                const doPop = [];
                for (const o of onus) if (fttxLista.casaPop(await resolver.onuDaLista(o), filtros.pop, pops)) doPop.push(o);
                onus = doPop;
            }
            let foraOrigem = null;
            if (filtros.fora) {
                // Memoria do coletor; sem ele neste processo, o espelho fresco;
                // sem os dois, lista vazia com `fora_origem:'sem_coleta'`.
                let caidos = redeOnline.loginsCaidosAgora();
                foraOrigem = 'memoria';
                if (!caidos) { caidos = await caidosDoEspelho(firebaseDb); foraOrigem = 'espelho'; }
                if (!caidos) { caidos = new Set(); foraOrigem = 'sem_coleta'; }
                onus = onus.filter((o) => fttxLista.casaFora(o, caidos));
            }

            // Contagem por grupo: e o que prova na tela que ninguem sumiu.
            const resumo = onus.reduce((acc, o) => {
                acc[o._cliente.estado] = (acc[o._cliente.estado] || 0) + 1;
                return acc;
            }, {});

            // Com `pagina` na query: filtro, ordem e pagina no servidor.
            if (filtros.paginar) {
                return res.json({
                    ok: true,
                    idadeMs: lista.idadeMs,
                    doCache: lista.doCache,
                    resumo,
                    ...(filtros.fora ? { fora_origem: foraOrigem } : {}),
                    ...fttxLista.paginarOnus(onus, filtros),
                });
            }

            return res.json({
                ok: true,
                total: onus.length,
                idadeMs: lista.idadeMs,
                doCache: lista.doCache,
                resumo,
                ...(filtros.fora ? { fora_origem: foraOrigem } : {}),
                onus,
            });
        } catch (e) {
            return falhou(res, e, 'fttx/onus', { ok: false });
        }
    });

    // Uma ONU, conferida pela chave dupla id + serial.
    app.get('/api/fttx/onu/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const phyAddr = req.query.phy_addr;
            if (!phyAddr) {
                return res.status(400).json({ ok: false, erro: 'phy_addr e obrigatorio' });
            }
            if (await onuForaDoPop(req, id, phyAddr)) {
                return res.status(404).json({ ok: false, erro: 'ONU nao encontrada na OLT' });
            }

            const r = await fttx.acharOnu(id, phyAddr);
            if (r.erro === 'sgp_indisponivel') return respostaIndisponivel(res);
            if (r.erro === 'nao_encontrada') {
                return res.status(404).json({ ok: false, erro: 'ONU nao encontrada na OLT' });
            }
            if (r.erro === 'serial_divergente') {
                return res.status(409).json({
                    ok: false,
                    erro: 'O serial desta ONU mudou desde que a tela carregou — recarregue antes de agir',
                });
            }

            const [comCliente] = await fttxClientes.anexarClientes([r.onu]);
            return res.json({ ok: true, onu: comCliente });
        } catch (e) {
            return falhou(res, e, 'fttx/onu/:id', { ok: false });
        }
    });

    // Por que o cliente caiu: estado, causa da ultima queda, ha quanto tempo, e
    // o historico de sinal que o SGP ja guarda desde 2025.
    //
    // `?historico=0` pula a serie (2,2s) quando so interessa o estado (0,4s).
    app.get('/api/fttx/onu/:id/diagnostico', async (req, res) => {
        try {
            const { id } = req.params;
            const phyAddr = req.query.phy_addr;
            if (!phyAddr) return res.status(400).json({ ok: false, erro: 'phy_addr e obrigatorio' });
            if (await onuForaDoPop(req, id, phyAddr)) {
                return res.status(404).json({ ok: false, erro: 'ONU nao encontrada na OLT' });
            }

            // Mesma trava da operacao: id sozinho pode ter sido reciclado.
            const achado = await fttx.acharOnu(id, phyAddr, { fresco: false });
            if (achado.erro === 'sgp_indisponivel') return respostaIndisponivel(res);
            if (achado.erro === 'nao_encontrada') {
                return res.status(404).json({ ok: false, erro: 'ONU nao encontrada na OLT' });
            }
            if (achado.erro === 'serial_divergente') {
                return res.status(409).json({ ok: false, erro: 'O serial desta ONU mudou — recarregue a tela' });
            }

            const querHistorico = req.query.historico !== '0';
            const [diag, historico] = await Promise.all([
                fttxDiag.diagnosticar(id),
                querHistorico ? fttxDiag.historicoSinal(phyAddr) : Promise.resolve(null),
            ]);

            if (!diag) return res.status(502).json({ ok: false, erro: 'A OLT nao devolveu o estado desta ONU' });

            // O texto cru do telnet nao vai pro navegador por padrao: sao ~4 KB
            // por ONU e so serve quando a causa nao esta catalogada.
            const { texto, ...resumo } = diag;
            return res.json({
                ok: true,
                diagnostico: resumo,
                texto: req.query.texto === '1' ? texto : undefined,
                historico,
            });
        } catch (e) {
            return falhou(res, e, 'fttx/diagnostico', { ok: false });
        }
    });

    // Topologia: as OLTs e as PONs da OLT em uso.
    app.get('/api/fttx/topologia', async (req, res) => {
        // A OLT inteira (todas as PONs, de todos os POPs): nao se filtra.
        if (escopo.negarSeRestrito(req, res)) return undefined;
        try {
            const [olts, pons] = await Promise.all([fttx.listarOlts(), fttx.listarPons()]);
            if (!olts && !pons) return respostaIndisponivel(res);
            return res.json({ ok: true, oltId: fttx.OLT_ID, olts: olts || [], pons: pons || [] });
        } catch (e) {
            return falhou(res, e, 'fttx/topologia', { ok: false });
        }
    });

    // ─────────────────────────────────────────────────────
    // Operacao (derruba cliente de verdade)
    // ─────────────────────────────────────────────────────

    // Desautorizar ou resetar. Responde na hora com o job; o resultado leva
    // minutos e vem por `GET /api/fttx/job/:id` ou pelo SSE.
    app.post('/api/fttx/operacao', async (req, res) => {
        try {
            const { comando, onuId, phyAddr, chave, confirmacao } = req.body || {};

            // Texto, e nada mais: ['desautorizar'] passava por `!== 'desautorizar'`
            // (pulando a confirmacao do serial) e virava 'desautorizar' no job.
            if (typeof comando !== 'string') {
                return res.status(400).json({ ok: false, erro: 'comando precisa ser texto' });
            }
            if (!comando || !onuId || !phyAddr) {
                return res.status(400).json({ ok: false, erro: 'comando, onuId e phyAddr sao obrigatorios' });
            }

            // A confirmacao digitada e do desautorizar: o acidente real e clicar
            // na linha vizinha numa tabela de 414. Conferida no servidor, senao
            // e enfeite de tela.
            if (comando === 'desautorizar') {
                const fim = String(phyAddr).trim().toUpperCase().slice(-4);
                if (String(confirmacao || '').trim().toUpperCase() !== fim) {
                    return res.status(400).json({
                        ok: false,
                        erro: `Para desautorizar, confirme digitando os 4 ultimos caracteres do serial (${fim.replace(/./g, '•')})`,
                    });
                }
            }

            const m = lerMotivo(req, comando === 'desautorizar');
            if (m.erro) return res.status(400).json({ ok: false, erro: m.erro, codigo: 'motivo_invalido' });

            // Duplo clique / retry depois de restart devolve o mesmo job antes de qualquer recarga.
            if (await responderRepetido(req, res, comando, { onuId, phyAddr }, chave)) return undefined;

            // Travas da fase D (travasOnu). A flag da ONU continua no fttxJobs.
            let pop;
            const popDaOnu = async () => {
                if (pop === undefined) pop = await popRede.popDaOnu(firebaseDb, onuId, phyAddr).catch(() => null);
                return pop;
            };
            const barrado = await guarda.barrar(req, { ...travasOnu(), popDe: popDaOnu });
            if (barrado) return res.status(barrado.status).json(barrado.corpo);
            const vinculo = await redeOs.preparar(req, comando === 'resetar' ? 'rede.reset_onu' : 'rede.desautorizar_onu', { onu: { onuId, phyAddr } });
            if (vinculo.falha) return res.status(vinculo.falha.status).json(vinculo.falha.corpo);

            const chaveReset = `reset:onu:${onuId}`;
            const { max, janelaMs } = guarda.RECARGAS.resetOnu;
            let tokenReset = null;
            if (comando === 'resetar') {
                const c = guarda.cabe(chaveReset, max, janelaMs);
                if (!c.ok) {
                    return res.status(409).json({ ok: false, erro: `Esta ONU foi reiniciada agora ha pouco. Espere ${c.esperaS} s.`, codigo: 'cedo_demais', esperaS: c.esperaS });
                }
                // Reserva ANTES do await (revisao 2, item 8); a recarga que sobrevive a
                // restart vem do ultimo reset gravado no log_fttx (item 7).
                tokenReset = guarda.marcar(chaveReset);
                let esperaS;
                try { esperaS = await fttxJobs.esperaDoReset(onuId, janelaMs); } catch (e) {
                    guarda.desmarcar(chaveReset, tokenReset);
                    console.error('⚠️ fttx/operacao (recarga):', e.message);
                    return res.status(503).json({ ok: false, erro: RECUSA_CHAVE.conferencia_indisponivel[1], codigo: 'conferencia_indisponivel' });
                }
                // O job que acabou de ser criado nesta mesma requisicao ainda nao existe:
                // qualquer reset achado aqui e de antes.
                if (esperaS) {
                    guarda.desmarcar(chaveReset, tokenReset);
                    return res.status(409).json({ ok: false, erro: `Esta ONU foi reiniciada agora ha pouco. Espere ${esperaS} s.`, codigo: 'cedo_demais', esperaS });
                }
            }

            // Disjuntor reservado de forma atomica com a checagem da pausa.
            const dj = disjuntor.reservar({ acao: `fttx ${comando}`, quem: req.ator?.nome || null, pop: req.popAlvo || null },
                { acessoTotal: guarda.acessoTotal(req), bloqueia: disjuntorBarraOnu() });
            let firmado = false;
            try {
                if (dj.negado) {
                    const p = guarda.recusa('rede_pausada', { ate: dj.negado.ate });
                    return res.status(p.status).json(p.corpo);
                }
                // A auditoria (resultado) e o relatorio semanal agrupam por este POP.
                if (!req.popAlvo) req.popAlvo = (await popDaOnu())?.nome || null;
                const r = await fttxJobs.enfileirar({
                    comando,
                    onuId,
                    phyAddr,
                    chave,
                    hash: fttxJobs.hashDoPedido(comando, { onuId, phyAddr }),
                    ip: req.ip,
                    sessao: req.usuario?.jti || null,
                    usuario_id: req.ator?.id || null,
                    usuario_nome: req.ator?.nome || null,
                    motivo: m.motivo,
                    pop: req.popAlvo || null,
                    os_id: vinculo.os?.id ?? null,
                });

                if (r.erro) {
                    const [status, msg] = RECUSAS[r.erro] || [400, 'Operacao recusada'];
                    return res.status(status).json({ ok: false, erro: msg, job: r.job || null });
                }
                if (!r.reaproveitado) firmado = true;
                await redeOs.anotar(vinculo.os, r.job, { acao: comando === 'resetar' ? 'reset_onu' : comando, origem: 'fttx', alvo: { onu: String(onuId), serial: String(phyAddr).trim().toUpperCase() }, ator: req.ator });

                if (sseService) sseService.notificar('fttx');
                return res.status(202).json({ ok: true, job: r.job, reaproveitado: Boolean(r.reaproveitado) });
            } finally {
                if (!firmado) {
                    if (tokenReset !== null) guarda.desmarcar(chaveReset, tokenReset);
                    if (!dj.negado) disjuntor.desfazer(dj.marca);
                }
            }
        } catch (e) {
            return falhou(res, e, 'fttx/operacao', { ok: false });
        }
    });

    // Busca de cliente por login PPPoE ou nome, pra amarrar na ONU que vai subir.
    // Local de proposito: a rota equivalente do SGP responde vazio sempre.
    app.get('/api/fttx/servicos', async (req, res) => {
        try {
            const r = await fttxClientes.buscarServico(typeof req.query.q === 'string' ? req.query.q : '');
            const resolver = await popRede.resolvedorCompartilhado(firebaseDb);
            const itens = await escopo.filtrarPorPop(req, r.itens, (i) => (i.contratoId === null || i.contratoId === undefined ? null : resolver.contrato(i.contratoId)));
            return res.json({ ok: true, pronto: r.pronto, itens });
        } catch (e) {
            return falhou(res, e, 'fttx/servicos', { ok: false });
        }
    });

    // Autorizar (subir) uma ONU que esta esperando na OLT.
    //
    // O painel manda o que veio da linha do `unauth` (serial, slot, pon) mais as
    // escolhas do dono (modo, descricao, contrato, PPPoE). VLAN, tipo de ONU e
    // template sao decididos no servidor — nao se configura equipamento de
    // cliente com valor vindo do navegador.
    app.post('/api/fttx/autorizar', async (req, res) => {
        try {
            const { serial, slot, pon, modo, descricao, contratoId, pppoeLogin, pppoeSenha, chave } = req.body || {};

            if (!serial || slot === undefined || pon === undefined) {
                return res.status(400).json({ ok: false, erro: 'serial, slot e pon sao obrigatorios' });
            }
            if (modo && !Object.keys(fttx.MODOS).includes(String(modo))) {
                return res.status(400).json({ ok: false, erro: `Modo invalido. Use: ${Object.keys(fttx.MODOS).join(', ')}` });
            }
            const m = lerMotivo(req, true);
            if (m.erro) return res.status(400).json({ ok: false, erro: m.erro, codigo: 'motivo_invalido' });

            const campos = { serial, slot, pon, contratoId, pppoeLogin };
            if (await responderRepetido(req, res, 'autorizar', campos, chave)) return undefined;

            let pop;
            const popDaPon = async () => {
                if (pop === undefined) pop = await popRede.popDaPon(firebaseDb, slot, pon).catch(() => null);
                return pop;
            };
            const barrado = await guarda.barrar(req, { ...travasOnu(), popDe: popDaPon });
            if (barrado) return res.status(barrado.status).json(barrado.corpo);
            const vinculo = await redeOs.preparar(req, 'rede.autorizar_onu', { contratoId, login: pppoeLogin });
            if (vinculo.falha) return res.status(vinculo.falha.status).json(vinculo.falha.corpo);

            const dj = disjuntor.reservar({ acao: 'fttx autorizar', quem: req.ator?.nome || null, pop: req.popAlvo || null },
                { acessoTotal: guarda.acessoTotal(req), bloqueia: disjuntorBarraOnu() });
            let firmado = false;
            try {
                if (dj.negado) {
                    const p = guarda.recusa('rede_pausada', { ate: dj.negado.ate });
                    return res.status(p.status).json(p.corpo);
                }
                if (!req.popAlvo) req.popAlvo = (await popDaPon())?.nome || null;
                const r = await fttxJobs.autorizar({
                    serial, slot, pon, modo, descricao, contratoId, pppoeLogin, pppoeSenha, chave,
                    hash: fttxJobs.hashDoPedido('autorizar', campos),
                    ip: req.ip,
                    sessao: req.usuario?.jti || null,
                    usuario_id: req.ator?.id || null,
                    usuario_nome: req.ator?.nome || null,
                    motivo: m.motivo,
                    pop: req.popAlvo || null,
                    os_id: vinculo.os?.id ?? null,
                });

                if (r.erro) {
                    const [status, msg] = RECUSAS[r.erro] || [400, 'Operacao recusada'];
                    return res.status(status).json({ ok: false, erro: msg, job: r.job || null });
                }
                if (!r.reaproveitado) firmado = true;
                await redeOs.anotar(vinculo.os, r.job, { acao: 'autorizar_onu', origem: 'fttx', alvo: { serial: String(serial).trim().toUpperCase(), contrato: contratoId ?? null }, ator: req.ator });

                if (sseService) sseService.notificar('fttx');
                return res.status(202).json({ ok: true, job: r.job, reaproveitado: Boolean(r.reaproveitado) });
            } finally {
                if (!firmado && !dj.negado) disjuntor.desfazer(dj.marca);
            }
        } catch (e) {
            return falhou(res, e, 'fttx/autorizar', { ok: false });
        }
    });

    app.get('/api/fttx/job/:id', async (req, res) => {
        try {
            const job = await fttxJobs.consultar(req.params.id, meuJob(req));
            if (!job) return res.status(404).json({ ok: false, erro: 'Job nao encontrado' });
            return res.json({ ok: true, job });
        } catch (e) {
            return falhou(res, e, 'fttx/job/:id', { ok: false });
        }
    });

    app.get('/api/fttx/jobs', (req, res) => {
        try {
            return res.json({ ok: true, jobs: fttxJobs.listar({ limite: 20, ...meuJob(req) }) });
        } catch (e) {
            return falhou(res, e, 'fttx/jobs', { ok: false });
        }
    });

    // ONUs esperando autorizacao. Custa ~13s porque pergunta pra OLT na hora —
    // por isso e um POST (acao explicita do dono), e nunca um timer.
    app.post('/api/fttx/nao-autorizadas', async (req, res) => {
        try {
            const comecou = Date.now();
            const todas = await fttx.listarNaoAutorizadas();
            if (!todas) return respostaIndisponivel(res);
            // ONU esperando nao tem cliente ainda: o POP e o da PON em que ela esta.
            const resolver = await popRede.resolvedorCompartilhado(firebaseDb);
            const lista = await escopo.filtrarPorPop(req, todas, (o) => resolver.pon(o.slot, o.pon, null));
            return res.json({ ok: true, total: lista.length, ms: Date.now() - comecou, onus: lista });
        } catch (e) {
            return falhou(res, e, 'fttx/nao-autorizadas', { ok: false });
        }
    });
};
