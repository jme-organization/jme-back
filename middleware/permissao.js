// middleware/permissao.js
// Porta de permissao, montada DEPOIS do requireAuth (config/httpApp.js):
//   carregarUsuario -> le a pessoa do token (cache 60 s), confere ativo/versao;
//   exigirPermissao -> casa metodo+caminho com config/permissoesRotas.js, aplica
//                      limite, POP e pedido de permissao aprovado;
//   auditarEscrita  -> registro de toda escrita, com intencao antes em rede/dinheiro.
//
// Flags (lidas a cada requisicao, para o teste e o rollback valerem na hora):
//   PERMISSOES_ATIVAS=false -> so acesso total (dono/administrador/emergencia/
//                              legado) passa; os outros levam 403, nunca viram dono.
//   AUDITORIA_ATIVA=false   -> nao grava auditoria.
'use strict';

const { casarRota, PUBLICA, AUTENTICADO } = require('../config/permissoesRotas');
const { resolverAcesso, limiteDe, PERMISSOES } = require('../config/papeis');
const popRede = require('../services/popRede');
const popNome = require('../services/popNome');
const sgpRede = require('../services/sgpRede');
const usuarios = require('../services/usuarios');
const pedidos = require('../services/pedidosPermissao');
const auditoria = require('../services/auditoria');

const permissoesAtivas = () => process.env.PERMISSOES_ATIVAS !== 'false';
const POP_LISTA_PAINEL = () => process.env.POP_LISTA_PAINEL || 'JME';

// Rotas que leem ou escrevem dados do PAINEL (a lista dos ~70 clientes, as
// conversas do bot, chamados, agenda, instalacoes, cancelamentos, metricas e
// logs do bot): contam como do POP JME. O resto (gestao, fttx, olt) filtra pelo
// POP do SGP. Rodada 2, item 2: atendimento, agenda e bot entraram.
const PREFIXOS_LISTA_PAINEL = ['/api/clientes', '/api/bases', '/api/promessas', '/api/carne', '/api/cobrar',
    '/api/efi/', '/api/relatorio', '/api/exportar', '/api/planilha', '/api/dashboard/resumo-bases',
    '/api/dashboard/caixa-hoje', '/api/boas-vindas', '/api/graficos/cobrancas', '/api/logs/cobrancas',
    '/api/logs/comprovantes', '/api/alertas/bloquear',
    // A consulta ao SGP le o CPF de `clientes` (a lista do painel): tambem e POP JME.
    '/api/sgp/cliente/',
    '/api/admin/baixa-retroativa', '/api/sgp/confirmar', '/api/sgp/divergencias', '/api/sgp/status',
    '/api/cancelamentos', '/api/conversas', '/api/chamados', '/api/agendamentos', '/api/instalacoes',
    '/api/atendimentos', '/api/graficos/atendimentos', '/api/estados', '/api/metricas', '/api/notificacoes',
    '/api/dashboard/alertas', '/api/dashboard/fluxo-clientes', '/api/planos', '/api/logs/bot',
    '/api/logs/correcoes', '/api/logs/stats'];
// Caminhos exatos (sem os filhos): `/api/rede` e o aviso de queda de rede do bot
// (lista do painel), mas `/api/rede/servico/...` (fase D) e do contrato do SGP e
// filtra pelo POP dele — prefixo aqui trancaria o tecnico de outro POP.
const EXATOS_LISTA_PAINEL = ['/api/rede'];
// Bloqueio de conexao (fatia 1): mora em /api/clientes/:contratoId/..., mas o alvo e
// o CONTRATO do SGP (POP derivado dele: popRede 'contrato_url' e o handler do GET),
// nao a lista do painel.
const BLOQUEIO_CONTRATO = /^\/api\/clientes\/[^/]+\/(bloqueio|desbloqueio)(\/|$)/;
const daListaPainel = (caminho) => {
    const c = String(caminho || '').toLowerCase();
    if (BLOQUEIO_CONTRATO.test(c)) return false;
    return PREFIXOS_LISTA_PAINEL.some((p) => c.startsWith(p)) || EXATOS_LISTA_PAINEL.includes(c.replace(/\/+$/, ''));
};

// O POP da lista do painel, como o SGP o conhece ({ id, docId, nome }): o usuario
// pode ter o POP guardado pelo nome OU pelo id (rodada 2, item 1). Cache 10 min.
const CACHE_POP_PAINEL_MS = 10 * 60 * 1000;
let cachePopPainel = { nome: null, ate: 0, pop: null };
async function popDaListaPainel(db) {
    const nome = POP_LISTA_PAINEL();
    if (cachePopPainel.nome === nome && cachePopPainel.ate > Date.now()) return cachePopPainel.pop;
    let pop = { nome };
    try {
        for (const campo of ['pop', 'nome']) {
            const snap = await db.collection('sgp_pops').where(campo, '==', nome).limit(2).get();
            if (snap.size === 1) {
                const d = snap.docs[0];
                pop = { id: String(d.data()?.id ?? d.id), docId: d.id, nome };
                break;
            }
        }
    } catch (e) {
        console.error('⚠️ POP da lista do painel:', e.message);
        return pop;   // sem cache: tenta de novo na proxima
    }
    cachePopPainel = { nome, ate: Date.now() + CACHE_POP_PAINEL_MS, pop };
    return pop;
}

// ── quem e ──

function atorDe(req) {
    return req.ator || { id: null, nome: null, papeis: [] };
}

/** Sessao: legado | emergencia | pessoa. Pessoa le o documento (cache 60 s). */
function criarCarregarUsuario(obterDb) {
    return async function carregarUsuario(req, res, next) {
        const t = req.usuario;
        if (!t) return next();
        if (t.legado) {
            req.acesso = resolverAcesso({ papeis: ['dono'] });
            req.ator = { id: 'legado', nome: 'Painel (token antigo)', papeis: ['dono'], legado: true };
            return next();
        }
        if (t.emergencia) {
            req.acesso = resolverAcesso({ papeis: ['emergencia'] });
            req.ator = { id: 'emergencia', nome: 'Entrada de emergencia', papeis: ['emergencia'], emergencia: true };
            return next();
        }
        let u;
        try {
            u = await usuarios.obter(obterDb(), t.sub);
        } catch (e) {
            console.error('⚠️ carregarUsuario:', e.message);
            return res.status(503).json({ erro: 'Servidor indisponível, tente de novo', codigo: 'indisponivel' });
        }
        if (!u || u.ativo === false || Number(u.versao_token) !== Number(t.v)) {
            return res.status(401).json({ erro: 'Sessão encerrada. Entre de novo.', codigo: 'sessao_revogada' });
        }
        req.acesso = resolverAcesso(u);
        req.ator = { id: u.id, nome: u.nome, papeis: u.papeis || [], trocar_senha: u.trocar_senha === true };
        return next();
    };
}

// ── POP ──

/** null = todos os POPs; lista = so estes. */
function filtroDePop(req) {
    return req.acesso ? req.acesso.pops : null;
}

/**
 * Lista de POPs conhecidos (services/popNome) que a regra do nome curto usa,
 * guardada no `req`. Falha de leitura = null: so o casamento exato vale (nunca
 * abre acesso a mais).
 */
async function carregarPopsConhecidos(db, req) {
    if (req.popsConhecidos !== undefined) return req.popsConhecidos;
    try {
        req.popsConhecidos = await popNome.carregarPops(db);
    } catch (e) {
        console.error('⚠️ POPs conhecidos:', e.message);
        req.popsConhecidos = null;
    }
    return req.popsConhecidos;
}

/**
 * pop: string (nome/id) ou { id, docId, nome }. Cada POP do acesso casa pelo
 * nome completo, id, docId ou pelo nome curto quando ele e unico entre os POPs
 * conhecidos (issue #11; regra em services/popNome.js). `pops` = a lista
 * conhecida; padrao a do `req` (carregada na porta para quem tem POP restrito).
 */
function popPermitido(req, pop, pops = req.popsConhecidos) {
    const filtro = filtroDePop(req);
    if (filtro === null) return true;
    if (!pop) return false;
    return filtro.some((f) => popNome.casaPop(f, pop, pops));
}

/**
 * Tudo que identifica os POPs do acesso nos registros gravados (nome completo,
 * id, docId, e o valor guardado no usuario), para consulta `in`. null = todos.
 */
function popsDoFiltro(req, pops = req.popsConhecidos) {
    const filtro = filtroDePop(req);
    if (filtro === null) return null;
    const saida = new Set();
    for (const f of filtro) {
        saida.add(String(f));
        const p = popNome.resolverPop(f, pops);
        if (p) for (const v of [p.nome, p.id, p.docId]) if (v !== null && v !== undefined && v !== '') saida.add(String(v));
    }
    return [...saida];
}

/**
 * POP de uma lista: devolve { pop } ou { status, corpo }. `?pop=` fora do
 * acesso = 403; sem `?pop=` e com um POP so, usa ele; com varios, pede o POP.
 * Para quem tem POP restrito, o `pop` devolvido e o docId MARCADO
 * (popNome.marcarDocId: a consulta de baixo acha por docId so) do POP RESOLVIDO na
 * lista da porta (issue #11): a consulta de baixo recebe exatamente o POP que
 * foi conferido, nunca o texto (curto) para resolver de novo noutra lista.
 * Sem lista (ilegivel/acima do teto), so o exato, como antes.
 */
function popParaLista(req, pop) {
    const filtro = filtroDePop(req);
    if (filtro === null) return { pop };
    const pops = req.popsConhecidos;
    const negado = { status: 403, corpo: { erro: 'POP fora do seu acesso', codigo: 'pop_negado' } };
    const conferido = (valor) => {
        if (!Array.isArray(pops) || !pops.length) return popPermitido(req, valor, null) ? { pop: valor } : negado;
        const achado = popNome.resolverPop(valor, pops);
        return achado && popPermitido(req, achado, pops) ? { pop: popNome.marcarDocId(achado.docId) } : negado;
    };
    if (pop !== undefined && pop !== null && String(pop).trim() !== '') return conferido(pop);
    if (filtro.length === 1) return conferido(filtro[0]);
    if (!filtro.length) return { status: 403, corpo: { erro: 'Nenhum POP liberado para você', codigo: 'pop_negado' } };
    return { status: 400, corpo: { erro: 'Escolha um POP', codigo: 'pop_obrigatorio', pops: filtro } };
}

/** POP do contrato (ou do cliente do SGP), ou null. */
const popDoContrato = (db, id) => popRede.popDoContrato(db, id);

/**
 * POP do alvo de uma escrita de rede, SEMPRE derivado no servidor do mesmo dado
 * em que o handler age: `onu` = sgp_onus/<onuId> (serial conferido) -> login ->
 * contrato; `pon` = slot/pon da ONU esperando autorizacao. O contrato que o
 * navegador manda nunca escolhe o POP; no maximo RESTRINGE (autorizar amarrando
 * contrato/login de outro POP = 404).
 */
async function popDoAlvoDeRede(db, tipo, corpo = {}, params = {}) {
    if (tipo === 'cad_contrato') {
        // Cadastro proprio: POP do NOSSO contrato (o da URL), nunca do corpo.
        const id = String(params.id ?? '').trim();
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) return null;
        const d = await db.collection('cad_contratos').doc(id).get();
        const popId = d.exists ? d.data()?.pop_id : null;
        return popId === null || popId === undefined ? null : popRede.popPorId(db, popId);
    }
    if (tipo === 'cad_servico') {
        // Fatia A3: servico da URL -> o NOSSO contrato dele -> POP. Nunca do corpo.
        const id = String(params.id ?? '').trim();
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) return null;
        const s = await db.collection('cad_servicos').doc(id).get();
        const contratoId = s.exists ? String(s.data()?.contrato_id ?? '') : '';
        return contratoId ? popDoAlvoDeRede(db, 'cad_contrato', {}, { id: contratoId }) : null;
    }
    if (tipo === 'cad_novo') {
        // Cliente/contrato novo (fatia A2): o POP escolhido no wizard. So passa
        // POP que existe na copia e que esta no acesso de quem pede.
        const id = String(corpo?.onde?.pop_id ?? '').trim();
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) return null;
        const d = await db.collection('sgp_pops').doc(id).get();
        return d.exists ? popRede.popPorId(db, id) : null;
    }
    if (tipo === 'atd_ocorrencia') {
        // Fatia E1: POP gravado na ocorrencia (derivado do contrato quando ela
        // nasceu), nunca do corpo. Sem POP = so quem ve todos os POPs.
        const id = String(params.id ?? '').trim();
        if (!/^[A-Za-z0-9_.-]{1,100}$/.test(id)) return null;
        const d = await db.collection('atd_ocorrencias').doc(id).get();
        const popId = d.exists ? d.data()?.pop_id : null;
        return popId === null || popId === undefined ? null : popRede.popPorId(db, popId);
    }
    if (tipo === 'atd_os') {
        // Fatia E2: POP gravado na OS (do contrato da ocorrencia, quando ela nasceu).
        // OS que nao existe ou sem POP = so quem ve todos os POPs (404 para o resto).
        const id = String(params.id ?? '').trim();
        if (!/^[A-Za-z0-9_.-]{1,100}$/.test(id)) return null;
        const d = await db.collection('atd_os').doc(id).get();
        const popId = d.exists ? d.data()?.pop_id : null;
        return popId === null || popId === undefined ? null : popRede.popPorId(db, popId);
    }
    if (tipo === 'onu') return popRede.popDaOnu(db, corpo.onuId, corpo.phyAddr);
    if (tipo === 'pon') return popRede.popDaPon(db, corpo.slot, corpo.pon);
    if (tipo === 'contrato_url') {
        // Bloqueio (fatia 1): contrato da URL na copia; login do corpo, se veio, TEM que ser dele.
        const copia = await sgpRede.contratoDaCopia(db, params.contratoId);
        if (!copia) return null;
        if (typeof corpo.login === 'string' && corpo.login.trim() && !sgpRede.loginDoContrato(copia, corpo.login)) return null;
        return copia.popId === null ? null : popRede.popPorId(db, copia.popId);
    }
    if (tipo === 'contrato') {
        // Fase D: POP do contrato da copia, e o login TEM que ser deste contrato
        // (senao o contrato do POP certo serviria de passe para o login de outro).
        const copia = await sgpRede.contratoDaCopia(db, corpo.contratoId);
        if (!copia || !sgpRede.loginDoContrato(copia, corpo.login)) return null;
        return copia.popId === null ? null : popRede.popPorId(db, copia.popId);
    }
    return null;
}

/** Cliente do cadastro com algum contrato num POP do acesso. */
async function clienteNoEscopo(db, req, id) {
    const chave = String(id ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(chave)) return false;
    const snap = await db.collection('cad_contratos').where('cliente_id', '==', chave).limit(20).get();
    // Revisao 2 do PR #76, item 2: cliente sem contrato nao tem POP; so quem tem
    // todos os POPs liga contrato a ele (esta funcao so roda para POP restrito).
    if (snap.empty) return false;
    for (const d of snap.docs) {
        const popId = d.data()?.pop_id;
        if (popId !== null && popId !== undefined && popPermitido(req, await popRede.popPorId(db, popId))) return true;
    }
    return false;
}

/** Corpo que vai para a auditoria: o da regra (ja filtrado) ou o recebido. */
function corpoAuditado(req) {
    const f = req.regra?.corpoAuditoria;
    if (typeof f !== 'function') return req.body;
    try { return f(req); } catch (_) { return { erro: 'corpo ilegivel' }; }
}

// ── permissao ──

function temPermissao(acesso, perm) {
    if (!acesso) return false;
    if (acesso.acessoTotal) return true;
    return [].concat(perm).some((p) => acesso.permissoes.has(p));
}

const vazio = (v) => v === undefined || v === null || v === '';

/**
 * Chave do alvo para o pedido de permissao. `campos` (da regra) junta varios
 * campos — autorizar ONU = serial + contrato, operar ONU = id + serial —, para
 * um pedido aprovado nao valer para outro serial no mesmo contrato.
 */
function chaveDoAlvo(alvo, campos = null) {
    if (!alvo) return null;
    if (Array.isArray(campos) && campos.length) {
        if (vazio(alvo[campos[0]])) return null;
        return campos.map((k) => `${k}:${vazio(alvo[k]) ? '-' : alvo[k]}`).join('|');
    }
    for (const k of ['cliente_id', 'promessa', 'contrato', 'onu', 'serial', 'id']) {
        if (!vazio(alvo[k])) return `${k}:${alvo[k]}`;
    }
    return null;
}

function negar(res, status, corpo) {
    res.locals.negado = corpo.codigo;
    return res.status(status).json(corpo);
}

/**
 * Pedidos reservados na porta: confirma (conta o uso) so se a resposta for 2xx;
 * erro (inclusive 503 da auditoria de intencao) devolve o `uma_vez`. Conexao que
 * fecha sem resposta: a acao pode ter rodado, entao conta como usado (fechado).
 */
function amarrarPedidos(db, res, reservas) {
    let feito = false;
    const fechar = (usou) => {
        if (feito) return;
        feito = true;
        for (const r of reservas) {
            (usou ? pedidos.confirmar(db, r) : pedidos.liberar(db, r))
                .catch((e) => console.error('⚠️ pedido de permissao (fechar):', e.message));
        }
    };
    res.on('finish', () => fechar(res.statusCode >= 200 && res.statusCode < 300));
    res.on('close', () => { if (!res.writableFinished) fechar(true); });
}

function criarExigirPermissao(obterDb) {
    return async function exigirPermissao(req, res, next) {
        const achado = casarRota(req.method, req.path);
        req.regra = achado ? achado.regra : null;
        req.rotaParams = achado ? achado.params : {};
        const regra = req.regra;
        if (regra && regra.perm === PUBLICA) return next();
        if (!req.usuario) return negar(res, 401, { erro: 'Não autorizado' });
        const acesso = req.acesso;
        if (!acesso) return negar(res, 401, { erro: 'Não autorizado' });

        // Senha temporaria: so as rotas de "qualquer autenticado" ate trocar.
        if (req.ator?.trocar_senha && !(regra && regra.perm === AUTENTICADO)) {
            return negar(res, 403, { erro: 'Troque a senha temporária antes de continuar', codigo: 'trocar_senha' });
        }
        if (regra && regra.perm === AUTENTICADO) return next();

        if (!regra) {
            // Fechado por padrao: rota sem linha na tabela = so acesso total.
            if (acesso.acessoTotal) {
                console.warn(`⚠️ rota sem permissão declarada: ${req.method} ${req.path}`);
                return next();
            }
            return negar(res, 403, { erro: 'Sem permissão', codigo: 'sem_permissao' });
        }

        // Formato do corpo: vale para todo mundo, inclusive acesso total.
        if (regra.validar) {
            const problema = regra.validar(req);
            if (problema) return res.status(400).json({ ok: false, erro: problema, codigo: 'requisicao_invalida' });
        }

        if (acesso.acessoTotal) return next();
        if (!permissoesAtivas()) return negar(res, 403, { erro: 'Sem permissão', codigo: 'sem_permissao' });

        const perm = typeof regra.perm === 'function' ? regra.perm(req) : regra.perm;
        const alvoObj = regra.alvo ? regra.alvo(req.rotaParams, req) : null;
        const alvo = chaveDoAlvo(alvoObj, regra.chaveAlvo);
        const exigeAlvo = Boolean(regra.alvo);
        const db = obterDb();

        const reservas = [];
        try {
            // Nome curto do POP (issue #11): a lista conhecida, antes de qualquer
            // checagem de POP deste pedido e do handler.
            if (filtroDePop(req) !== null) await carregarPopsConhecidos(db, req);

            // Lista dos ~70 clientes (e o resto do painel) = POP JME, por nome ou id.
            if (filtroDePop(req) !== null && daListaPainel(req.path)
                && !popPermitido(req, await popDaListaPainel(db))) {
                return negar(res, 403, { erro: 'POP fora do seu acesso', codigo: 'pop_negado' });
            }

            // Fatia A3: cliente da URL (bloco Dados, anotacoes). Cliente nao tem POP:
            // vale o de algum contrato dele no acesso (sem contrato = so todos os POPs).
            if (regra.popRede === 'cad_cliente' && filtroDePop(req) !== null && !(await clienteNoEscopo(db, req, req.rotaParams?.id))) {
                return negar(res, 404, { ok: false, erro: 'Não encontrado' });
            }

            if (regra.popRede && regra.popRede !== 'cad_cliente' && filtroDePop(req) !== null) {
                // POP derivado no servidor; ambiguo/sem contrato = so todos os POPs.
                // Fora do acesso responde 404 (nao revela que existe).
                const corpo = req.body || {};
                const pop = await popDoAlvoDeRede(db, regra.popRede, corpo, req.rotaParams);
                if (!pop || !popPermitido(req, pop)) return negar(res, 404, { ok: false, erro: 'Não encontrado' });
                // Contrato/login que o autorizar vai amarrar: so restringe, nunca concede.
                for (const extra of [
                    vazio(corpo.contratoId) ? null : await popDoContrato(db, corpo.contratoId),
                    typeof corpo.pppoeLogin === 'string' && corpo.pppoeLogin.trim() ? await popRede.popDoLogin(db, corpo.pppoeLogin) : null,
                ]) {
                    if (extra && !popPermitido(req, extra)) return negar(res, 404, { ok: false, erro: 'Não encontrado' });
                }
                req.popAlvo = pop.nome || pop.id;
            }

            // Fatia A2, revisao do PR #76 (itens 3 e 4), so para quem tem POP restrito.
            if (regra.popRede === 'cad_novo' && filtroDePop(req) !== null) {
                // Contrato novo para cliente existente: o cliente tem que ter algum
                // contrato num POP do acesso (ou nenhum). Senao 404 (nao revela dados).
                if (req.rotaParams?.id !== undefined && !(await clienteNoEscopo(db, req, req.rotaParams.id))) {
                    return negar(res, 404, { ok: false, erro: 'Não encontrado' });
                }
                // "Cobrar pelo painel" escreve na lista de cobranca (POP da lista).
                if (req.body?.plano?.cobrar_pelo_painel === true && !popPermitido(req, await popDaListaPainel(db))) {
                    return negar(res, 403, { erro: 'A lista de cobrança do painel é de um POP fora do seu acesso', codigo: 'pop_negado' });
                }
            }

            // O que falta: a permissao e/ou o limite. O pedido aprovado so SOBE o
            // teto ate os parametros aprovados; o limite e conferido sempre.
            const pedida = [].concat(perm)[0];
            const temPerm = temPermissao(acesso, perm);
            let lim = null;
            let maximo = null;
            let permLimite = null;
            if (regra.limite) {
                lim = await regra.limite(req, db);
                maximo = limiteDe(acesso, lim.chave);
                permLimite = lim.chave.split('.')[0];
            }
            const excede = Boolean(lim) && lim.valor > maximo;
            const faltas = [];
            if (!temPerm) {
                faltas.push({ permissao: pedida, exigidos: excede && permLimite === pedida ? lim.parametros : {} });
            }
            if (excede && (temPerm || permLimite !== pedida)) {
                faltas.push({ permissao: permLimite, exigidos: lim.parametros });
            }

            for (const f of faltas) {
                const r = await pedidos.reservar(db, { usuario_id: req.ator.id, permissao: f.permissao, alvo, exigeAlvo, parametros: f.exigidos });
                if (r) { reservas.push(r); continue; }
                for (const feita of reservas.splice(0)) await pedidos.liberar(db, feita);
                const limite = excede && f.permissao === permLimite ? { chave: lim.chave, maximo, pedido: lim.valor } : null;
                if (!temPerm && f.permissao === pedida && !pedidos.pedivel(pedida)) {
                    return negar(res, 403, { erro: 'Sem permissão', codigo: 'sem_permissao', permissao: pedida, pedido_possivel: false });
                }
                return negar(res, 403, {
                    erro: limite ? 'Passou do seu limite. Peça permissão.' : 'Você não tem esta permissão. Peça ao responsável.',
                    codigo: 'precisa_permissao', permissao: f.permissao, alvo,
                    // Os parametros da tentativa vao no pedido; a aprovacao fica presa a eles.
                    parametros: lim && f.permissao === permLimite ? lim.parametros : {},
                    limite, pedido_possivel: true,
                });
            }
            if (reservas.length) {
                req.pedidoUsado = reservas[0].id;
                req.pedidosReservados = reservas.map((r) => r.id);
                amarrarPedidos(db, res, reservas);
            }
        } catch (e) {
            console.error('⚠️ exigirPermissao:', e.message);
            for (const r of reservas) await pedidos.liberar(db, r).catch(() => {});
            return res.status(503).json({ erro: 'Servidor indisponível, tente de novo', codigo: 'indisponivel' });
        }
        return next();
    };
}

// ── auditoria ──

const ESCRITA = (m) => !['GET', 'HEAD', 'OPTIONS'].includes(String(m).toUpperCase());

async function capturar(db, regra, req) {
    if (!regra?.capturar) return null;
    const caminhos = regra.capturar(req.rotaParams || {}, req) || [];
    if (!caminhos.length) return null;
    const saida = {};
    for (const partes of caminhos) {
        if (partes.some((p) => p === undefined || p === null || p === '')) continue;
        let ref = db;
        partes.forEach((p, i) => { ref = i % 2 === 0 ? ref.collection(String(p)) : ref.doc(String(p)); });
        const doc = await ref.get();
        const dados = doc.exists ? { ...doc.data() } : null;
        if (dados) delete dados.senha_hash;
        saida[partes.join('/')] = dados;
    }
    return saida;
}

/**
 * Alvo da auditoria com os dois ids do cliente quando se sabe: `cliente_id` (a
 * lista do painel, colecao `clientes`) e `contrato_id` (o contrato do SGP — o id
 * que a ficha usa). Cliente da lista: `clientes/<id>.sgp_contrato`, uma leitura.
 * Autorizar ONU: o `contrato` do corpo. Sem ligacao conhecida: contrato_id null.
 */
async function enriquecerAlvo(db, alvo) {
    if (!alvo || typeof alvo !== 'object') return alvo ?? null;
    const saida = { ...alvo };
    if (saida.contrato_id === undefined) saida.contrato_id = vazio(alvo.contrato) ? null : String(alvo.contrato);
    if (!vazio(alvo.cliente_id) && saida.contrato_id === null && /^[A-Za-z0-9_.-]{1,100}$/.test(String(alvo.cliente_id))) {
        try {
            const d = await db.collection('clientes').doc(String(alvo.cliente_id)).get();
            const k = d.exists ? d.data()?.sgp_contrato : null;
            if (!vazio(k)) saida.contrato_id = String(k);
        } catch (_) { /* fica null */ }
    }
    return saida;
}

function base(req) {
    const ator = atorDe(req);
    const regra = req.regra;
    const perm = regra ? (typeof regra.perm === 'function' ? regra.perm(req) : regra.perm) : null;
    return {
        usuario_id: ator.id, nome: ator.nome, papeis: ator.papeis || [], ip: req.ip || null,
        metodo: req.method, rota: regra ? regra.caminho : req.path, caminho: req.path,
        acao: typeof perm === 'string' ? perm : (Array.isArray(perm) ? perm.join('|') : 'sem_regra'),
        alvo: req.alvoAuditoria !== undefined ? req.alvoAuditoria : (regra?.alvo ? regra.alvo(req.rotaParams || {}, req) : null),
        pop: req.popAlvo || null,
        pedido_id: req.pedidoUsado || null,
        // Motivo escrito da acao (rede): o do corpo, ou o que o handler fixou
        // (ex.: '(sem motivo — painel antigo)' no /api/fttx com o painel de hoje).
        motivo_acao: req.motivoAcao ?? (typeof req.body?.motivo === 'string' && req.body.motivo.trim() ? req.body.motivo.trim().slice(0, 200) : null),
        emergencia: Boolean(ator.emergencia),
        legado: Boolean(ator.legado),
        // Acao da IA confirmada pela pessoa (issue #20): o token interno traz o id
        // da acao (assinado; nunca de cabecalho, que qualquer um manda).
        ...(typeof req.usuario?.ia_acao === 'string' ? { origem: 'ia', ia_acao_id: req.usuario.ia_acao } : {}),
    };
}

function criarAuditarEscrita(obterDb) {
    return async function auditarEscrita(req, res, next) {
        if (!ESCRITA(req.method) || !req.usuario || !auditoria.ativa()) return next();
        const regra = req.regra;
        if (regra && regra.perm === PUBLICA) return next();
        const db = obterDb();
        const correlacao = auditoria.correlacao();

        // Guarda um resumo da resposta (job criado, erro, codigo) para o registro.
        const jsonOriginal = res.json.bind(res);
        res.json = (corpo) => { res.locals.corpoResposta = corpo; return jsonOriginal(corpo); };

        let antes = null;
        try { antes = await capturar(db, regra, req); } catch (e) { console.error('⚠️ auditoria (antes):', e.message); }
        if (regra?.alvo) req.alvoAuditoria = await enriquecerAlvo(db, regra.alvo(req.rotaParams || {}, req));

        if (regra?.auditar) {
            // Dinheiro e rede: sem o registro de INTENCAO a acao nao roda.
            try {
                await auditoria.registrar(db, { ...base(req), fase: 'intencao', correlacao, antes, corpo: corpoAuditado(req) });
            } catch (e) {
                console.error('🚨 auditoria indisponivel, acao recusada:', e.message);
                return res.status(503).json({ erro: 'Auditoria indisponível; a ação não foi executada', codigo: 'auditoria_indisponivel' });
            }
        }

        res.on('finish', () => {
            (async () => {
                let depois = null;
                if (regra?.capturar && res.statusCode < 400) {
                    try { depois = await capturar(db, regra, req); } catch (_) {}
                }
                const corpoResp = res.locals.corpoResposta;
                const resumo = corpoResp && typeof corpoResp === 'object' ? {
                    ok: corpoResp.ok ?? null, erro: corpoResp.erro ?? null, codigo: corpoResp.codigo ?? null,
                    job: corpoResp.job?.id ?? null, id: corpoResp.id ?? corpoResp.usuario?.id ?? corpoResp.pedido?.id ?? null,
                } : null;
                await auditoria.registrar(db, {
                    ...base(req),
                    fase: regra?.auditar ? 'resultado' : 'escrita',
                    correlacao, antes, depois,
                    corpo: regra?.auditar ? null : corpoAuditado(req),
                    resposta: resumo,
                    status_http: res.statusCode,
                    resultado: res.locals.negado ? 'negado' : (res.statusCode < 400 ? 'ok' : 'erro'),
                    motivo: res.locals.negado || null,
                });
            })().catch((e) => {
                console.error('⚠️ auditoria (registro generico) falhou:', e.message);
                try { require('../services/alertaService').notificar('auditoria_falhou', `Auditoria nao gravou ${req.method} ${req.path}: ${e.message}`).catch(() => {}); } catch (_) {}
            });
        });
        return next();
    };
}

/**
 * Registro de tentativa barrada na porta (403/404 do exigirPermissao) numa
 * escrita: a auditoria mostra quem tentou o que nao podia.
 */
function criarAuditarNegado(obterDb) {
    return function auditarNegado(req, res, next) {
        if (!ESCRITA(req.method) || !req.usuario) return next();
        res.on('finish', () => {
            if (!res.locals.negado || res.locals.auditado) return;
            (async () => {
                const db = obterDb();
                if (req.regra?.alvo) req.alvoAuditoria = await enriquecerAlvo(db, req.regra.alvo(req.rotaParams || {}, req));
                await auditoria.registrar(db, {
                    ...base(req), fase: 'negado', status_http: res.statusCode, resultado: 'negado', motivo: res.locals.negado,
                });
            })().catch((e) => console.error('⚠️ auditoria (negado):', e.message));
        });
        return next();
    };
}

// Decisao do dono (rodada 2, item 17): sem `financeiro.ver`, nenhum valor em
// lugar nenhum da resposta — nem no contrato cru do SGP, nem em outros contratos,
// nem "R$ 60" dentro do nome do plano.
// UNICA EXCECAO (revisao 2 do PR #79, item 8): a tabela de planos `GET /api/planos`
// mostra o preco para quem tem `cliente.cadastrar` mesmo sem `financeiro.ver` — e a
// lista publica que o tecnico usa para vender (nao e dado de cliente). Ela nao passa
// por `semDinheiro`. Contrato, ficha e lista de cobranca seguem sem valor.
// Fatia A4: tambem ajustes, isencao e reajuste do contrato.
const CAMPO_DE_DINHEIRO = /valor|preco|preço|price|desconto|acrescimo|juros|multa|saldo|mensalidade|taxa|total|debito|credito|pagamento|boleto|fatura|titulo|financeiro|comissao|vendedor|ajuste|isen|reajuste/i;
const REAIS = /R\$\s*-?[\d.,]+/gi;
function semValores(v, nivel = 0) {
    if (typeof v === 'string') return v.replace(REAIS, 'R$ •••');
    if (!v || typeof v !== 'object' || nivel > 8) return v;
    if (Array.isArray(v)) return v.map((x) => semValores(x, nivel + 1));
    if (typeof v.toDate === 'function') return v;
    const saida = {};
    for (const [k, x] of Object.entries(v)) {
        if (CAMPO_DE_DINHEIRO.test(k)) continue;
        saida[k] = semValores(x, nivel + 1);
    }
    return saida;
}

/** Sem `financeiro.ver`: a ficha sai sem valor nenhum (so a situacao). */
function semDinheiro(ficha) {
    if (!ficha || typeof ficha !== 'object') return ficha;
    const f = ficha.financeiro;
    let situacao = 'desconhecida';
    if (f?.disponivel) situacao = f.resumo_abertos?.vencidos > 0 ? 'em_atraso' : 'em_dia';
    const status = String(ficha.contrato?.status || '').toLowerCase();
    if (status.includes('suspens')) situacao = 'suspenso';
    const { financeiro, ...resto } = ficha;
    const limpo = semValores(resto);
    return financeiro === undefined ? limpo : { ...limpo, financeiro: { disponivel: Boolean(f?.disponivel), oculto: true, situacao } };
}

const podeVerDinheiro = (req) => temPermissao(req.acesso, 'financeiro.ver');

/** Consulta do SGP (/api/sgp/cliente/:id) sem `financeiro.ver`: so a situacao, sem valor. */
function semDinheiroSgp(r) {
    if (!r || typeof r !== 'object' || !('abertos' in r)) return r;
    const a = r.abertos;
    let situacao = a ? (a.vencidos > 0 ? 'em_atraso' : 'em_dia') : 'em_dia';
    if (String(r.contrato?.status || '').toLowerCase().includes('suspens')) situacao = 'suspenso';
    const { abertos, ...resto } = r;
    return { ...semValores(resto), abertos: { oculto: true, situacao } };
}

// ── leitura de rede com escopo de POP (rotas /api/fttx e /api/olt) ──

const popRestrito = (req) => filtroDePop(req) !== null;

/** Leitura que nao se filtra por POP: 403 para quem tem POP restrito. Devolve true se negou. */
function negarSeRestrito(req, res) {
    if (!popRestrito(req)) return false;
    negar(res, 403, { ok: false, erro: 'Esta leitura mostra todos os POPs e o seu acesso é restrito', codigo: 'pop_restrito' });
    return true;
}

/** So os itens de um POP do usuario. `popDe(item)` -> POP ou null (null = fora). */
async function filtrarPorPop(req, itens, popDe) {
    if (!popRestrito(req)) return itens;
    const saida = [];
    for (const it of itens) {
        const pop = await popDe(it);
        if (pop && popPermitido(req, pop)) saida.push(it);
    }
    return saida;
}

module.exports = {
    criarCarregarUsuario, criarExigirPermissao, criarAuditarEscrita, criarAuditarNegado,
    filtroDePop, popPermitido, popParaLista, popsDoFiltro, carregarPopsConhecidos, popDoContrato, popDoAlvoDeRede, temPermissao, semDinheiro, semDinheiroSgp,
    podeVerDinheiro, popRestrito, negarSeRestrito, filtrarPorPop, chaveDoAlvo, semValores, popDaListaPainel, enriquecerAlvo,
    PREFIXOS_LISTA_PAINEL, EXATOS_LISTA_PAINEL, daListaPainel, PERMISSOES,
    _limparCachePopPainel: () => { cachePopPainel = { nome: null, ate: 0, pop: null }; },
};
