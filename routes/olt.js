// routes/olt.js
// =====================================================
// Leitura da OLT Huawei MA5680T (somente GET, somente `display`).
//
// INERTE por padrao: sem OLT_ENABLED=true toda rota responde 503 "OLT desligada"
// e nada abre conexao. Atras do requireAuth global, como as outras rotas /api.
// Nenhum timer: a OLT so e consultada quando alguem chama estas rotas, com
// cache curto e um comando por vez (ver services/oltHuawei/operador.js).
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const olt = require('../services/oltHuawei');
const escopo = require('../middleware/permissao');
const popRede = require('../services/popRede');

// Codigo de ErroOlt -> [status HTTP, texto]. O que nao esta aqui vira 500 generico.
const ERROS = {
    parametro_invalido: [400, 'Parametro invalido'],
    comando_recusado: [400, 'Comando nao permitido'],
    onu_nao_encontrada: [404, 'ONU nao encontrada na OLT'],
    circuito_aberto: [503, 'OLT indisponivel no momento (aguardando para tentar de novo)'],
    conexao: [502, 'Nao foi possivel conectar na OLT'],
    timeout: [502, 'A OLT nao respondeu a tempo'],
    sessao_caiu: [502, 'A OLT fechou a sessao'],
    saida_grande: [502, 'Resposta da OLT maior que o limite'],
};

function responderErro(res, e, contexto) {
    const mapa = e && e.name === 'ErroOlt' ? ERROS[e.codigo] : null;
    if (mapa) return res.status(mapa[0]).json({ ok: false, erro: mapa[1], codigo: e.codigo });
    return falhou(res, e, contexto, { ok: false });
}

// F-S-P-ID ("0-7-0-3") ou serial de 16 hex.
function lerIdent(ident) {
    const s = String(ident || '').trim();
    const m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{1,2})-(\d{1,3})$/);
    if (m) return { frame: +m[1], slot: +m[2], pon: +m[3], id: +m[4] };
    if (/^[0-9A-Fa-f]{16}$/.test(s)) return { serial: s.toUpperCase() };
    return null;
}

module.exports = function setupRotasOlt(app, ctx = {}) {
    const obterDb = () => ctx.db || require('../config/firebase').db;

    // 503 antes de qualquer outra coisa (inclusive de ler o parametro).
    const exigirLigada = (req, res, next) => {
        if (!olt.habilitada()) return res.status(503).json({ ok: false, erro: 'OLT desligada' });
        if (!olt.configCompleta()) return res.status(503).json({ ok: false, erro: 'OLT sem configuracao (OLT_HOST/OLT_USER/OLT_PASS)' });
        return next();
    };

    // Estado e alarmes sao da OLT inteira (todos os POPs): nao se filtram, e quem
    // tem POP restrito leva 403 (revisao de seguranca, item 12).
    app.get('/api/olt/estado', exigirLigada, async (req, res) => {
        if (escopo.negarSeRestrito(req, res)) return undefined;
        try {
            const dados = await olt.lembrar('estado', olt.TTL.estado, () => olt.obterLeituras().estadoGeral());
            return res.json({ ok: true, ...dados });
        } catch (e) {
            return responderErro(res, e, 'olt/estado');
        }
    });

    app.get('/api/olt/onu/:ident/sinal', exigirLigada, async (req, res) => {
        const alvo = lerIdent(req.params.ident);
        if (!alvo) return res.status(400).json({ ok: false, erro: 'ident invalido: use F-S-P-ID (ex.: 0-7-0-3) ou o serial de 16 caracteres' });
        try {
            if (escopo.popRestrito(req)) {
                // POP restrito: so pelo serial, que liga a ONU (copia do SGP) a um
                // contrato. F-S-P-ID aponta posicao na OLT, nao cliente: 403.
                if (!alvo.serial) { escopo.negarSeRestrito(req, res); return undefined; }
                const pop = await popRede.popDoSerial(obterDb(), alvo.serial);
                if (!pop || !escopo.popPermitido(req, pop)) return res.status(404).json({ ok: false, erro: 'ONU nao encontrada na OLT', codigo: 'onu_nao_encontrada' });
            }
            const chave = `sinal:${alvo.serial || `${alvo.frame}-${alvo.slot}-${alvo.pon}-${alvo.id}`}`;
            const dados = await olt.lembrar(chave, olt.TTL.sinal, () => {
                const l = olt.obterLeituras();
                return alvo.serial ? l.sinalDaOnuPorSerial(alvo.serial) : l.sinalDaOnu(alvo.frame, alvo.slot, alvo.pon, alvo.id);
            });
            return res.json({ ok: true, ...dados });
        } catch (e) {
            return responderErro(res, e, 'olt/onu/sinal');
        }
    });

    app.get('/api/olt/alarmes', exigirLigada, async (req, res) => {
        if (escopo.negarSeRestrito(req, res)) return undefined;
        try {
            const dados = await olt.lembrar('alarmes', olt.TTL.alarmes, () => olt.obterLeituras().alarmesAtivos());
            return res.json({ ok: true, total: dados.alarmes.length, truncado: dados.truncado, alarmes: dados.alarmes });
        } catch (e) {
            return responderErro(res, e, 'olt/alarmes');
        }
    });
};
