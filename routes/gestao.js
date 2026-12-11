// routes/gestao.js
// =====================================================
// Gestao de clientes (SOMENTE LEITURA) em cima da copia diaria do SGP.
// Atras do requireAuth global de `/api/*`, como as outras rotas. Nenhuma escrita
// no SGP, na OLT ou no banco. Regras: services/gestao/clientes.js.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const gestao = require('../services/gestao/clientes');
const metricas = require('../services/gestao/metricas');
const rede = require('../services/gestao/rede');
const escopo = require('../middleware/permissao');

const ERROS = {
    pop_desconhecido: [400, 'POP desconhecido'],
    cursor_invalido: [400, 'Cursor invalido'],
    status_invalido: [400, 'Status invalido (ativo|suspenso|cancelado|outros)'],
    cobrado_invalido: [400, 'Cobrado invalido (sim|nao)'],
    por_invalido: [400, 'Agrupamento invalido (rua|bairro|pon)'],
    por_quedas_invalido: [400, 'Agrupamento invalido (pon|rua|pop)'],
    dia_invalido: [400, 'Dia invalido (AAAA-MM-DD)'],
    id_invalido: [400, 'Id invalido'],
    nao_encontrado: [404, 'Cliente nao encontrado'],
};

const texto = (v) => (typeof v === 'string' ? v : undefined);

module.exports = function setupRotasGestao(app, ctx) {
    const { db } = ctx;

    const responder = (res, dados) => {
        const mapa = dados && dados.erro ? ERROS[dados.erro] : null;
        if (mapa) return res.status(mapa[0]).json({ erro: mapa[1], codigo: dados.erro });
        return res.json(dados);
    };

    // Escopo de POP no servidor (plano acesso-e-auditoria): `?pop=` fora do
    // acesso = 403; sem `?pop=` com um POP so, usa ele. Usuario com todos os POPs
    // (dono, administrador, socio hoje) passa direto. Devolve undefined se ja respondeu.
    const popDaLista = (req, res, pop) => {
        const r = escopo.popParaLista(req, texto(pop));
        if (r.status) { res.status(r.status).json(r.corpo); return undefined; }
        return { pop: r.pop };
    };
    const naoEncontrado = (res) => res.status(404).json({ erro: ERROS.nao_encontrado[1], codigo: 'nao_encontrado' });
    // Ficha/sinal de outro POP = 404 (nao revela que existe).
    const clienteForaDoPop = async (req, id) => {
        if (escopo.filtroDePop(req) === null) return false;
        const pop = await escopo.popDoContrato(db, id);
        return !pop || !escopo.popPermitido(req, pop);
    };

    app.get('/api/gestao/clientes', async (req, res) => {
        try {
            const { busca, cursor, limite, status, cobrado } = req.query;
            const escolha = popDaLista(req, res, req.query.pop);
            if (!escolha) return undefined;
            return responder(res, await gestao.listarClientes(db, {
                pop: escolha.pop, busca: texto(busca), cursor: texto(cursor), limite: texto(limite),
                status: texto(status), cobrado: texto(cobrado),
            }));
        } catch (e) { return falhou(res, e, 'gestao/clientes'); }
    });

    app.get('/api/gestao/clientes/contagem', async (req, res) => {
        try {
            const escolha = popDaLista(req, res, req.query.pop);
            if (!escolha) return undefined;
            return responder(res, await gestao.contagemClientes(db, { pop: escolha.pop }));
        } catch (e) { return falhou(res, e, 'gestao/clientes/contagem'); }
    });

    app.get('/api/gestao/clientes/agrupar', async (req, res) => {
        try {
            const { por, status } = req.query;
            const escolha = popDaLista(req, res, req.query.pop);
            if (!escolha) return undefined;
            return responder(res, await gestao.agruparClientes(db, { por: texto(por), pop: escolha.pop, status: texto(status) }));
        } catch (e) { return falhou(res, e, 'gestao/clientes/agrupar'); }
    });

    app.get('/api/gestao/cliente/:id', async (req, res) => {
        try {
            const ficha = await gestao.fichaCliente(db, req.params.id);
            if (ficha && !ficha.erro && !escopo.popPermitido(req, ficha.contrato?.pop)) return naoEncontrado(res);
            return responder(res, escopo.podeVerDinheiro(req) ? ficha : escopo.semDinheiro(ficha));
        } catch (e) { return falhou(res, e, 'gestao/cliente'); }
    });

    app.get('/api/gestao/cliente/:id/sinal', async (req, res) => {
        try {
            if (await clienteForaDoPop(req, req.params.id)) return naoEncontrado(res);
            return responder(res, await rede.sinalCliente(db, req.params.id));
        } catch (e) { return falhou(res, e, 'gestao/cliente/sinal'); }
    });

    // ── Rede (Fase B): quedas, sinal e saude da coleta. So leitura. ──
    app.get('/api/gestao/rede/quedas', async (req, res) => {
        try {
            const { dia, por } = req.query;
            const escolha = popDaLista(req, res, req.query.pop);
            if (!escolha) return undefined;
            const abertas = req.query.abertas === '1' || req.query.abertas === 'true';
            return responder(res, await rede.listarQuedas(db, { dia: texto(dia), pop: escolha.pop, por: texto(por), abertas }));
        } catch (e) { return falhou(res, e, 'gestao/rede/quedas'); }
    });

    app.get('/api/gestao/rede/onus-criticas', async (req, res) => {
        try {
            const escolha = popDaLista(req, res, req.query.pop);
            if (!escolha) return undefined;
            return responder(res, await rede.onusCriticas(db, { pop: escolha.pop }));
        } catch (e) { return falhou(res, e, 'gestao/rede/onus-criticas'); }
    });

    app.get('/api/gestao/rede/estado', async (req, res) => {
        try {
            return res.json(await rede.estadoColeta(db));
        } catch (e) { return falhou(res, e, 'gestao/rede/estado'); }
    });

    app.get('/api/gestao/pops', async (req, res) => {
        try {
            const r = await gestao.listarPops(db);
            if (r && Array.isArray(r.pops) && escopo.filtroDePop(req) !== null) {
                return responder(res, { ...r, pops: r.pops.filter((p) => escopo.popPermitido(req, p)) });
            }
            return responder(res, r);
        } catch (e) { return falhou(res, e, 'gestao/pops'); }
    });

    app.get('/api/gestao/metricas', async (req, res) => {
        try {
            return res.json(recortarMetricas(req, await metricas.metricasPainel(db)));
        } catch (e) { return falhou(res, e, 'gestao/metricas'); }
    });
};

// Metricas por POP: so os POPs do usuario, e sem valor em dinheiro para quem nao
// tem `financeiro.ver` (inadimplentes/contagens ficam, valores saem).
const CAMPOS_DINHEIRO = ['valor_vencido', 'recebido_mes'];
function recortarMetricas(req, m) {
    if (!m || typeof m !== 'object') return m;
    const filtro = escopo.filtroDePop(req);
    const dinheiro = escopo.podeVerDinheiro(req);
    if (filtro === null && dinheiro) return m;
    const limpar = (o) => {
        if (!o || typeof o !== 'object' || dinheiro) return o;
        const c = { ...o };
        for (const k of CAMPOS_DINHEIRO) if (k in c) c[k] = null;
        return c;
    };
    const saida = { ...m };
    if (Array.isArray(m.pops)) {
        const pops = filtro === null ? m.pops : m.pops.filter((p) => escopo.popPermitido(req, p.pop ?? p));
        saida.pops = pops.map(limpar);
        if (filtro !== null && m.totais) {
            const totais = { ...m.totais };
            for (const k of Object.keys(totais)) {
                if (k === 'online') continue;
                if (typeof totais[k] === 'number') totais[k] = pops.reduce((s, p) => s + (Number(p[k]) || 0), 0);
            }
            saida.totais = totais;
        }
    }
    if (filtro !== null) delete saida.sem_pop;
    else if (saida.sem_pop) saida.sem_pop = limpar(saida.sem_pop);
    if (saida.totais) saida.totais = limpar(saida.totais);
    return saida;
}

// A IA do painel (services/iaWhatsapp/ferramentasPainel.js) le os mesmos numeros
// com o mesmo recorte de POP e dinheiro desta rota.
module.exports.recortarMetricas = recortarMetricas;
