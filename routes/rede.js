// routes/rede.js
// =====================================================
// Acoes do tecnico pela ficha do cliente (fase D, plano
// .specs/planos/acoes-do-tecnico.md): a previa da gaveta, derrubar a sessao
// PPPoE, trocar/limpar o MAC, ver a senha PPPoE, e os jobs.
//
// Reset, desautorizar e autorizar ONU NAO estao aqui: continuam em
// /api/fttx/* (routes/fttx.js). A previa so diz se o botao aparece e entrega o
// onuId + serial que aquelas rotas pedem.
//
// Quem barra e a porta (config/permissoesRotas.js + middleware/permissao.js:
// permissao, POP do contrato, login do contrato, intencao na auditoria) e as
// travas de services/redeGuarda.js. A previa so desenha os botoes.
//
// Atras do requireAuth global (config/httpApp.js).
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const sgp = require('../services/sgpService');
const sgpRede = require('../services/sgpRede');
const redeJobs = require('../services/redeJobs');
const guarda = require('../services/redeGuarda');
const disjuntor = require('../services/disjuntorRede');
const fttx = require('../services/fttxService');
const popRede = require('../services/popRede');
const escopo = require('../middleware/permissao');
const { PERMISSOES } = require('../config/papeis');
const { criarRedeOs } = require('../services/redeOs');
const osRede = require('../services/atendimento/osRede');

const RECUSAS = {
    ja_em_andamento: [409, 'Ja existe uma acao em andamento para este login'],
    chave_reutilizada: [409, 'Esta chave ja foi usada para outro pedido — gere uma chave nova'],
    conferencia_indisponivel: [503, 'Nao foi possivel conferir se este pedido ja foi feito — nada foi enviado. Tente de novo.'],
};
const CONFERENCIA_FORA = { ok: false, erro: RECUSAS.conferencia_indisponivel[1], codigo: 'conferencia_indisponivel' };

const NAO_ENCONTRADO = { ok: false, erro: 'Nao encontrado' };
const SGP_FORA = { ok: false, erro: 'O SGP nao respondeu — nada foi enviado. Tente em alguns minutos.', codigo: 'sgp_indisponivel' };

// Erro da leitura ao vivo do servico -> resposta (nada foi enviado em nenhum caso).
function respostaDoServico(res, erro) {
    if (erro === 'sgp_desligado') return res.status(503).json({ ok: false, erro: 'Integracao com o SGP desligada', codigo: 'sgp_desligado' });
    if (erro === 'servico_nao_encontrado') return res.status(404).json({ ok: false, erro: 'O SGP nao tem este login entre os servicos deste contrato', codigo: 'servico_nao_encontrado' });
    if (erro === 'servico_ambiguo') return res.status(409).json({ ok: false, erro: 'Este login aparece em mais de um servico ativo do contrato no SGP — resolva no SGP antes', codigo: 'servico_ambiguo' });
    return res.status(502).json(SGP_FORA);
}

/** Chave de idempotencia ja usada? Responde e devolve true. */
async function responderRepetido(req, res, tipo, campos) {
    if (!guarda.ehPessoa(req)) return false;
    const chave = req.body?.chave;
    const r = await redeJobs.existentePorChave(req.ator.id, chave, redeJobs.hashDoPedido(tipo, campos));
    if (!r) return false;
    if (r.erro === 'conferencia_indisponivel') {
        res.status(503).json(CONFERENCIA_FORA);
        return true;
    }
    if (r.erro) {
        res.status(409).json({ ok: false, erro: 'Esta chave ja foi usada para outro pedido — gere uma chave nova', codigo: 'chave_reutilizada' });
        return true;
    }
    res.status(202).json({ ok: true, job: r.job, reaproveitado: true });
    return true;
}

/**
 * Reservas de recarga e disjuntor feitas ANTES de qualquer await (revisao 2 do
 * PR #69, item 8): duas requisicoes simultaneas nao passam as duas pela mesma
 * checagem. `firmar()` quando o job novo foi criado; senao `desfazer()` (no
 * finally) devolve tudo — nada foi enviado ao SGP.
 */
function novaReserva() {
    const desfazeres = [];
    let firmada = false;
    return {
        marcar(chave) {
            const t = guarda.marcar(chave);
            desfazeres.push(() => guarda.desmarcar(chave, t));
        },
        disjuntor(info, opcoes) {
            const r = disjuntor.reservar(info, opcoes);
            if (!r.negado) desfazeres.push(() => disjuntor.desfazer(r.marca));
            return r;
        },
        firmar() { firmada = true; },
        desfazer() { if (!firmada) desfazeres.splice(0).forEach((f) => f()); },
    };
}

function responderPausado(res, negado) {
    const r = guarda.recusa('rede_pausada', { ate: negado.ate });
    return res.status(r.status).json(r.corpo);
}

const meuJob = (req) => (escopo.popRestrito(req) ? { usuario_id: req.ator?.id ?? null } : {});
const textoOuNull = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
const ultimos4 = (mac) => String(mac || '').replace(/[^0-9A-F]/gi, '').toUpperCase().slice(-4);

/** 'pode' | 'pedir' | 'nao' pela permissao (a porta e quem decide de verdade). */
function pelaPermissao(req, perm) {
    if (escopo.temPermissao(req.acesso, perm)) return 'pode';
    if (process.env.PERMISSOES_ATIVAS === 'false') return 'nao';
    return PERMISSOES[perm]?.pedivel === false ? 'nao' : 'pedir';
}

module.exports = function setupRotasRede(app, ctx) {
    const { db: firebaseDb, sseService } = ctx;
    redeJobs.usarDb(firebaseDb);
    redeJobs.usarSse(sseService);
    // Disjuntor: contagem e pausa sobrevivem a restart (config/disjuntor_rede).
    disjuntor.usarDb(firebaseDb);
    disjuntor.carregar(firebaseDb).catch(() => {});
    // Job que ficou 'enviado' quando o processo morreu vira 'indeterminado'.
    redeJobs.fecharPendentesDoBootAnterior().catch(() => {});
    // Fatia E4: acao de dentro da OS (`os_id`) e o limite `exige_os`.
    const redeOs = criarRedeOs({ db: firebaseDb, sse: sseService });

    /**
     * Contrato + login do corpo/params: o login TEM que ser do contrato na copia
     * (404 ate para o dono). POP fora do acesso tambem e 404.
     */
    async function resolverAlvo(req, contratoId, login) {
        const copia = await sgpRede.contratoDaCopia(firebaseDb, contratoId);
        if (!copia) return { status: 404, corpo: { ...NAO_ENCONTRADO, erro: 'Contrato nao encontrado na copia do SGP' } };
        const pop = copia.popId === null ? null : await popRede.popPorId(firebaseDb, copia.popId);
        if (escopo.popRestrito(req) && (!pop || !escopo.popPermitido(req, pop))) return { status: 404, corpo: NAO_ENCONTRADO };
        let loginCanon = null;
        if (login !== undefined && login !== null && login !== '') {
            loginCanon = sgpRede.loginDoContrato(copia, login);
            if (!loginCanon) return { status: 404, corpo: { ...NAO_ENCONTRADO, erro: 'Este login nao pertence a este contrato' } };
        }
        const popNome = pop?.nome || copia.popId || null;
        // A auditoria (resultado) e o relatorio semanal agrupam por este POP.
        if (!req.popAlvo && popNome) req.popAlvo = popNome;
        return { copia, pop, login: loginCanon, popNome };
    }

    const ator = (req) => ({
        ip: req.ip, sessao: req.usuario?.jti || null, usuario_id: req.ator?.id || null, usuario_nome: req.ator?.nome || null,
    });

    // ─────────────────────────────────────────────────────
    // Previa da gaveta "Conexao agora"
    // ─────────────────────────────────────────────────────

    app.get('/api/rede/servico/:contratoId', async (req, res) => {
        try {
            const { contratoId } = req.params;
            if (!sgpRede.ID_SEGURO.test(String(contratoId))) return res.status(400).json({ ok: false, erro: 'contratoId invalido' });
            const loginPedido = typeof req.query.login === 'string' ? req.query.login : undefined;
            const alvo = await resolverAlvo(req, contratoId, loginPedido);
            if (alvo.status) return res.status(alvo.status).json(alvo.corpo);
            const { copia, pop } = alvo;
            const login = alvo.login || copia.logins[0] || null;

            res.set('Cache-Control', 'no-store');
            const onus = copia.onus.map((o) => ({
                onuId: String(o.id), serial: o.phy_addr ? String(o.phy_addr).toUpperCase() : null,
                slot: o.slot ?? null, pon: o.pon ?? null, login: o.login ?? null, rx: o.info_rx ?? null,
            }));
            const onu = onus.length === 1 ? onus[0] : null;
            const base = {
                ok: true,
                contrato: { id: copia.contratoId, pop: pop?.nome ?? null, popId: copia.popId, cliente: copia.nome },
                login, logins: copia.logins, onu, onusAmbiguas: onus.length > 1 ? onus : undefined,
                // Fatia E4 (so com OS_ENABLED e REDE_ACOES_ENABLED): permissoes que, para
                // esta pessoa, so funcionam de dentro de uma OS (`exige_os`; vazio = nenhuma).
                ...(osRede.vinculoAtivo() ? { exige_os: osRede.ACOES_EXIGEM_OS.filter((p) => osRede.exigeOs(req.acesso, p)) } : {}),
            };
            if (!login) return res.json({ ...base, sessao: null, servico: null, acoes: await acoes(req, { pop, sessao: null, servico: null, onu, login }) });
            if (!sgp.sgpAtivo()) return res.status(503).json({ ok: false, erro: 'Integracao com o SGP desligada (SGP_APP/SGP_TOKEN)', codigo: 'sgp_desligado' });

            const [sessao, servico] = await Promise.all([
                sgpRede.sessaoDoLogin(login),
                sgpRede.servicoAoVivo(copia.contratoId, login),
            ]);
            if (sessao.erro && servico.erro === 'sgp_indisponivel') return res.status(502).json(SGP_FORA);

            return res.json({
                ...base,
                sessao: sessao.erro ? { disponivel: false, motivo: sessao.erro }
                    : { disponivel: true, online: sessao.online, desde: sessao.sessao?.desde ?? null, ip: sessao.sessao?.ip ?? null,
                        mac: sessao.sessao?.mac ?? null, nas: sessao.sessao?.nas ?? null, sessoes: sessao.sessoes.length },
                servico: servico.erro ? { disponivel: false, motivo: servico.erro }
                    : { disponivel: true, id: servico.servico.id, mac: servico.servico.mac || null },
                acoes: await acoes(req, { pop, sessao, servico, onu, login }),
            });
        } catch (e) {
            return falhou(res, e, 'rede/servico', { ok: false });
        }
    });

    /** Os botoes da gaveta: { pode|pedir|nao, motivo }. */
    async function acoes(req, { pop, sessao, servico, onu, login }) {
        const escrita = async (perm, flagRede) => {
            const p = pelaPermissao(req, perm);
            if (p === 'nao') return { estado: 'nao', motivo: 'sem_permissao' };
            // ONU (flagRede false) = mesmas travas de /api/fttx/* (sem "so dono",
            // legado aceito ate a C3, disjuntor so com REDE_DISJUNTOR_ONU=true).
            const opcoes = flagRede ? { flagRede } : { flagRede, exigeSoDono: false, aceitaLegado: true, respeitaDisjuntor: process.env.REDE_DISJUNTOR_ONU === 'true' };
            const b = await guarda.barrar(req, { ...opcoes, popDe: async () => pop });
            if (b) return { estado: 'nao', motivo: b.corpo.codigo };
            if (!flagRede && !fttx.escritaHabilitada()) return { estado: 'nao', motivo: 'onu_desligada' };
            return { estado: p, motivo: null };
        };
        const comCondicao = (r, cond, motivo, extra = {}) => (r.estado === 'nao' || cond ? r : { estado: 'nao', motivo, ...extra });

        let derrubar = await escrita('rede.derrubar_sessao', true);
        derrubar = comCondicao(derrubar, Boolean(login), 'sem_login');
        derrubar = comCondicao(derrubar, !sessao?.erro, 'sessao_indisponivel');
        derrubar = comCondicao(derrubar, Boolean(sessao?.online), 'offline');
        if (derrubar.estado !== 'nao' && login) {
            const c = guarda.cabe(`derrubar:login:${login.toLowerCase()}`, guarda.RECARGAS.derrubarLogin.max, guarda.RECARGAS.derrubarLogin.janelaMs);
            derrubar = comCondicao(derrubar, c.ok, 'cedo_demais', { esperaS: c.esperaS });
        }

        let mac = await escrita('rede.trocar_mac', true);
        mac = comCondicao(mac, Boolean(servico && !servico.erro), 'servico_indisponivel');

        let reset = await escrita('rede.reset_onu', false);
        reset = comCondicao(reset, Boolean(onu), 'sem_onu');
        if (reset.estado !== 'nao' && onu) {
            const c = guarda.cabe(`reset:onu:${onu.onuId}`, guarda.RECARGAS.resetOnu.max, guarda.RECARGAS.resetOnu.janelaMs);
            reset = comCondicao(reset, c.ok, 'cedo_demais', { esperaS: c.esperaS });
        }
        const desautorizar = comCondicao(await escrita('rede.desautorizar_onu', false), Boolean(onu), 'sem_onu');
        const autorizar = comCondicao(await escrita('rede.autorizar_onu', false), !onu, 'ja_tem_onu');

        // Ver senha e leitura: pessoa com nome + REDE_ACOES_ENABLED. Sem "so dono"
        // nem disjuntor (resposta 4 do dono: o tecnico de campo ve sempre).
        let senha;
        const ps = pelaPermissao(req, 'senha_pppoe.ver');
        if (ps === 'nao') senha = { estado: 'nao', motivo: 'sem_permissao' };
        else if (!guarda.ehPessoa(req)) senha = { estado: 'nao', motivo: 'pessoa_obrigatoria' };
        else if (!guarda.acoesLigadas()) senha = { estado: 'nao', motivo: 'rede_desligada' };
        else senha = comCondicao({ estado: ps, motivo: null }, Boolean(login), 'sem_login');

        return { derrubar, reset, mac, desautorizar, autorizar, senha };
    }

    // ─────────────────────────────────────────────────────
    // Derrubar sessao PPPoE
    // ─────────────────────────────────────────────────────

    app.post('/api/rede/sessao/derrubar', async (req, res) => {
        try {
            const { contratoId, login, motivo, chave } = req.body || {};
            if (await responderRepetido(req, res, 'derrubar', { contratoId, login })) return undefined;

            const alvo = await resolverAlvo(req, contratoId, login);
            if (alvo.status) return res.status(alvo.status).json(alvo.corpo);
            const barrado = await guarda.barrar(req, { flagRede: true, popDe: async () => alvo.pop });
            if (barrado) return res.status(barrado.status).json(barrado.corpo);
            const vinculo = await redeOs.preparar(req, 'rede.derrubar_sessao', { contratoId: alvo.copia.contratoId });
            if (vinculo.falha) return res.status(vinculo.falha.status).json(vinculo.falha.corpo);

            const chaveLogin = `derrubar:login:${alvo.login.toLowerCase()}`;
            const chavePessoa = `derrubar:pessoa:${req.ator.id}`;
            const r1 = guarda.cabe(chaveLogin, guarda.RECARGAS.derrubarLogin.max, guarda.RECARGAS.derrubarLogin.janelaMs);
            if (!r1.ok) return res.status(409).json({ ok: false, erro: `Este login foi derrubado agora ha pouco. Espere ${r1.esperaS} s.`, codigo: 'cedo_demais', esperaS: r1.esperaS });
            const total = guarda.acessoTotal(req);
            if (!total) {
                const r2 = guarda.cabe(chavePessoa, guarda.RECARGAS.derrubarPessoa.max, guarda.RECARGAS.derrubarPessoa.janelaMs);
                if (!r2.ok) return res.status(429).json({ ok: false, erro: `Voce derrubou muitas sessoes em pouco tempo. Espere ${r2.esperaS} s.`, codigo: 'limite_pessoa', esperaS: r2.esperaS });
            }

            // Reserva antes de qualquer await; desfeita no finally se nada sair.
            const reserva = novaReserva();
            try {
                reserva.marcar(chaveLogin);
                if (!total) reserva.marcar(chavePessoa);
                const dj = reserva.disjuntor({ acao: 'derrubar sessao', quem: req.ator.nome, pop: alvo.popNome }, { acessoTotal: total });
                if (dj.negado) return responderPausado(res, dj.negado);

                // O login tem que estar nos servicos AO VIVO deste contrato (item 4 da
                // revisao): a copia e de ontem; o login pode ter mudado de contrato.
                const vivo = await sgpRede.servicoAoVivo(alvo.copia.contratoId, alvo.login);
                if (vivo.erro) return respostaDoServico(res, vivo.erro);

                // Ler antes: login offline = nada a derrubar (nada e enviado).
                const s = await sgpRede.sessaoDoLogin(alvo.login);
                if (s.erro === 'sgp_desligado') return res.status(503).json({ ok: false, erro: 'Integracao com o SGP desligada', codigo: 'sgp_desligado' });
                if (s.erro) return res.status(502).json(SGP_FORA);
                if (!s.online) return res.status(409).json({ ok: false, erro: 'O login ja esta offline — nada foi enviado', codigo: 'ja_offline' });

                const r = await redeJobs.derrubar({
                    contratoId: alvo.copia.contratoId, login: alvo.login, pop: alvo.popNome, motivo: textoOuNull(motivo),
                    sessaoAntes: s.sessao, chave, ...ator(req), os_id: vinculo.os?.id ?? null,
                });
                if (r.erro) {
                    const [status, msg] = RECUSAS[r.erro] || [400, 'Acao recusada'];
                    return res.status(status).json({ ok: false, erro: msg, codigo: r.erro, job: r.job || null });
                }
                if (!r.reaproveitado) reserva.firmar();
                await redeOs.anotar(vinculo.os, r.job, { acao: 'derrubar_sessao', origem: 'rede', alvo: { contrato: alvo.copia.contratoId, login: alvo.login }, ator: req.ator });
                if (sseService) sseService.notificar('rede');
                return res.status(202).json({ ok: true, job: r.job, reaproveitado: Boolean(r.reaproveitado) });
            } finally {
                reserva.desfazer();
            }
        } catch (e) {
            return falhou(res, e, 'rede/sessao/derrubar', { ok: false });
        }
    });

    // ─────────────────────────────────────────────────────
    // Trocar / limpar MAC
    // ─────────────────────────────────────────────────────

    app.post('/api/rede/servico/mac', async (req, res) => {
        try {
            const { contratoId, login, mac, limpar, confirmacao, motivo, derrubarDepois, chave } = req.body || {};
            const ehLimpar = limpar === true;
            const macNovo = ehLimpar ? null : sgpRede.normalizarMac(mac);
            if (!ehLimpar && !macNovo) return res.status(400).json({ ok: false, erro: 'MAC invalido (ex.: AA:BB:CC:DD:EE:FF)', codigo: 'mac_invalido' });
            if (await responderRepetido(req, res, 'mac', { contratoId, login, macNovo, derrubarDepois: derrubarDepois !== false })) return undefined;
            // Confirmacao pesada, conferida no servidor: 4 ultimos do MAC novo, ou LIMPAR.
            const esperado = ehLimpar ? 'LIMPAR' : ultimos4(macNovo);
            if (String(confirmacao || '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '') !== esperado) {
                return res.status(400).json({
                    ok: false, codigo: 'confirmacao_invalida',
                    erro: ehLimpar ? 'Para limpar o MAC, digite LIMPAR' : 'Para trocar o MAC, digite os 4 ultimos caracteres do MAC novo',
                });
            }

            const alvo = await resolverAlvo(req, contratoId, login);
            if (alvo.status) return res.status(alvo.status).json(alvo.corpo);
            const barrado = await guarda.barrar(req, { flagRede: true, popDe: async () => alvo.pop });
            if (barrado) return res.status(barrado.status).json(barrado.corpo);
            const vinculo = await redeOs.preparar(req, 'rede.trocar_mac', { contratoId: alvo.copia.contratoId });
            if (vinculo.falha) return res.status(vinculo.falha.status).json(vinculo.falha.corpo);

            const total = guarda.acessoTotal(req);
            const chavePessoa = `mac:pessoa:${req.ator.id}`;
            if (!total) {
                const c = guarda.cabe(chavePessoa, guarda.RECARGAS.macPessoa.max, guarda.RECARGAS.macPessoa.janelaMs);
                if (!c.ok) return res.status(429).json({ ok: false, erro: `Limite de trocas de MAC por hora. Espere ${c.esperaS} s.`, codigo: 'limite_pessoa', esperaS: c.esperaS });
            }

            const reserva = novaReserva();
            try {
                if (!total) reserva.marcar(chavePessoa);
                const dj = reserva.disjuntor({ acao: ehLimpar ? 'limpar MAC' : 'trocar MAC', quem: req.ator.nome, pop: alvo.popNome }, { acessoTotal: total });
                if (dj.negado) return responderPausado(res, dj.negado);

                // Ler antes (vai para o job e e o "voltar ao MAC anterior").
                const atual = await sgpRede.servicoAoVivo(alvo.copia.contratoId, alvo.login);
                if (atual.erro) return respostaDoServico(res, atual.erro);
                if (!/^\d{1,12}$/.test(String(atual.servico.id || ''))) return res.status(502).json({ ok: false, erro: 'O SGP nao devolveu o id do servico — nada foi enviado', codigo: 'servico_sem_id' });
                if ((atual.servico.mac || '') === (macNovo || '')) {
                    return res.status(409).json({ ok: false, erro: ehLimpar ? 'O servico ja esta sem MAC — nada foi enviado' : 'O MAC ja e esse — nada foi enviado', codigo: 'mac_igual' });
                }

                const r = await redeJobs.trocarMac({
                    contratoId: alvo.copia.contratoId, login: alvo.login, pop: alvo.popNome, motivo: textoOuNull(motivo),
                    servicoAntes: atual.servico, macNovo, derrubarDepois: derrubarDepois !== false, chave, ...ator(req), os_id: vinculo.os?.id ?? null,
                });
                if (r.erro) {
                    const [status, msg] = RECUSAS[r.erro] || [400, 'Acao recusada'];
                    return res.status(status).json({ ok: false, erro: msg, codigo: r.erro, job: r.job || null });
                }
                if (!r.reaproveitado) reserva.firmar();
                await redeOs.anotar(vinculo.os, r.job, { acao: ehLimpar ? 'limpar_mac' : 'trocar_mac', origem: 'rede', alvo: { contrato: alvo.copia.contratoId, login: alvo.login }, ator: req.ator });
                if (sseService) sseService.notificar('rede');
                // `antes.mac` alimenta o botao "voltar ao MAC anterior" (mesma rota).
                return res.status(202).json({ ok: true, job: r.job, antes: { mac: atual.servico.mac || null }, reaproveitado: Boolean(r.reaproveitado) });
            } finally {
                reserva.desfazer();
            }
        } catch (e) {
            return falhou(res, e, 'rede/servico/mac', { ok: false });
        }
    });

    // ─────────────────────────────────────────────────────
    // Ver senha PPPoE (lida ao vivo; nunca gravada, nunca em cache)
    // ─────────────────────────────────────────────────────

    app.post('/api/rede/servico/senha', async (req, res) => {
        res.set('Cache-Control', 'no-store, max-age=0');
        res.set('Pragma', 'no-cache');
        try {
            const { contratoId, login } = req.body || {};
            if (!guarda.ehPessoa(req)) return res.status(403).json(guarda.recusa('pessoa_obrigatoria').corpo);
            if (!guarda.acoesLigadas()) return res.status(503).json(guarda.recusa('rede_desligada').corpo);
            const alvo = await resolverAlvo(req, contratoId, login);
            if (alvo.status) return res.status(alvo.status).json(alvo.corpo);

            // Recarga por pessoa (item 11 da revisao): 10 visualizacoes em 10 min,
            // para todo mundo. Passou = 429 e o dono e avisado (1x por janela).
            const { max, janelaMs } = guarda.RECARGAS.senhaPessoa;
            const chaveSenha = `senha:pessoa:${req.ator.id}`;
            const c = guarda.cabe(chaveSenha, max, janelaMs);
            if (!c.ok) {
                guarda.avisarUmaVez(chaveSenha, janelaMs, 'rede_senha_excesso',
                    `⚠️ *Senha PPPoE*: ${req.ator.nome || req.ator.id} passou de ${max} visualizacoes em ${Math.round(janelaMs / 60000)} min `
                    + `(ultima tentativa: contrato ${alvo.copia.contratoId}, POP ${alvo.popNome || '?'}). Bloqueado por ${c.esperaS} s. Confira a auditoria.`);
                return res.status(429).json({ ok: false, erro: `Muitas senhas vistas em pouco tempo. Espere ${c.esperaS} s.`, codigo: 'limite_pessoa', esperaS: c.esperaS });
            }

            // Reserva antes do await (revisao 2, item 8); devolvida se o SGP falhar.
            const token = guarda.marcar(chaveSenha);
            let entregue = false;
            try {
                const r = await sgpRede.servicoAoVivo(alvo.copia.contratoId, alvo.login, { comSenha: true });
                if (r.erro) return respostaDoServico(res, r.erro);
                if (typeof r.senha !== 'string' || !r.senha) return res.status(502).json({ ok: false, erro: 'O SGP nao devolveu a senha deste servico', codigo: 'senha_indisponivel' });
                entregue = true;
                return res.json({ ok: true, login: alvo.login, senha: r.senha, mostrarPorS: 30 });
            } finally {
                if (!entregue) guarda.desmarcar(chaveSenha, token);
            }
        } catch (e) {
            return falhou(res, e, 'rede/servico/senha', { ok: false });
        }
    });

    // ─────────────────────────────────────────────────────
    // Jobs
    // ─────────────────────────────────────────────────────

    app.get('/api/rede/job/:id', async (req, res) => {
        try {
            const job = await redeJobs.consultar(req.params.id, meuJob(req));
            if (!job) return res.status(404).json({ ok: false, erro: 'Job nao encontrado' });
            return res.json({ ok: true, job });
        } catch (e) {
            return falhou(res, e, 'rede/job/:id', { ok: false });
        }
    });

    app.get('/api/rede/jobs', (req, res) => {
        try {
            return res.json({ ok: true, jobs: redeJobs.listar({ limite: 20, ...meuJob(req) }), disjuntor: disjuntor.estado() });
        } catch (e) {
            return falhou(res, e, 'rede/jobs', { ok: false });
        }
    });
};
