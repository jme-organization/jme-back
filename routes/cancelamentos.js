// routes/cancelamentos.js
//
// Pedido de cancelamento. Desde 08/12/2026 o pedido NAO apaga mais o cliente:
// ele fica em `clientes` com status 'cancelado' (fora do ciclo: sem cobranca,
// fora dos totais), guarda o status de antes em `status_antes_cancelamento` e o
// id do pedido em `cancelamento_id`. Desistir devolve o status pelo historico.
// Antes o doc era apagado junto com o historico de pagamentos, e o "confirmar"
// atualizava um doc que nao existia mais.
//
// Pedido novo leva `cliente_mantido: true`. So pedido SEM esse marcador (de
// antes desta versao, quando o cliente era apagado) usa o caminho legado do
// "desistiu": recria o cliente, atomico e idempotente (ver /cancelar).
const { comTimeout } = require('../services/whatsappService');
const { camposTelefone } = require('../database/camposTelefone');
const { getCicloStatusParaCliente, estaCancelado } = require('../services/statusService');

const { falhou } = require('../helpers/erroHttp');
const pagina = require('../helpers/paginaCursor');

class ErroPedido extends Error {
    constructor(status, corpo) { super(corpo.erro); this.status = status; this.corpo = corpo; }
}

module.exports = function setupCancelamentosRoutes(app, ctx) {
    const { db: firebaseDb, banco, ADMINISTRADORES, sseService } = ctx;
    // client e botIniciadoEm sao getters em ctx (mudam quando o WhatsApp
    // reconecta) — nunca desestruturar, sempre acessar via ctx.client / ctx.botIniciadoEm

    const agoraISO = () => new Date().toISOString();
    const avisar = (...recursos) => { if (sseService) for (const r of recursos) sseService.notificar(r); };
    const responderErro = (res, e) => {
        if (e instanceof ErroPedido) return res.status(e.status).json(e.corpo);
        falhou(res, e, 'cancelamentos');
    };

    // Cliente cancelado por ESTE pedido (e so por ele)? O cancelamento pelo
    // contrato (services/cadastro/contratos.js) tambem grava 'cancelado' e nao
    // pode ser desfeito pelo "desistiu" de um pedido.
    const canceladoPorEste = (c, pedidoId) => Boolean(c) && estaCancelado(c) && c.cancelamento_id === pedidoId;

    // Formatos em que o numero da promessa e gravado ('<digitos>@c.us', com e
    // sem 55, com e sem o 9): consulta por igualdade (`in`), sem amostra.
    function numerosDaPromessa(c) {
        const out = new Set();
        const fones = [...(Array.isArray(c.telefones) ? c.telefones : []), c.telefone]
            .filter((t) => typeof t === 'string' || typeof t === 'number');
        for (const t of fones) {
            let n = String(t).replace(/\D/g, '');
            if (n.startsWith('55') && n.length >= 12) n = n.slice(2);
            if (n.length < 10) continue;
            const vs = [n];
            if (n.length === 11) vs.push(n.slice(0, 2) + n.slice(3));
            if (n.length === 10) vs.push(n.slice(0, 2) + '9' + n.slice(2));
            for (const v of vs) { out.add(`${v}@c.us`); out.add(`55${v}@c.us`); }
        }
        return [...out].slice(0, 30);   // teto do operador `in`
    }

    // Status de volta quando o cliente desiste. Nunca copia 'pago'/'promessa'
    // as cegas (regra: status + historico): 'pago' so com o registro do ciclo
    // dizendo pago, 'promessa' so com promessa pendente de verdade. 'bloqueado'
    // e 'isento' sao decisao do dono e voltam como estavam (o rastro do
    // bloqueio, status_antes_bloqueio, nunca foi tocado pelo pedido).
    async function statusAoDesistir(tx, cliRef, c) {
        const antes = c.status_antes_cancelamento || 'pendente';
        if (antes === 'bloqueado' || antes === 'isento') return antes;
        const ciclo = getCicloStatusParaCliente(c);
        const h = await tx.get(cliRef.collection('historico_pagamentos').doc(ciclo.docId));
        const reg = h.exists ? h.data() : null;
        if (reg?.status === 'pago' || reg?.status === 'isento') return reg.status;
        try {
            const porId = await tx.get(firebaseDb.collection('promessas').where('cliente_id', '==', cliRef.id).where('status', '==', 'pendente').limit(1));
            if (!porId.empty) return 'promessa';
            // Promessa antiga e por numero, sem cliente_id. Igualdade em
            // numero + status (indice simples de cada campo; sem composto).
            const nums = numerosDaPromessa(c);
            if (nums.length) {
                const snap = await tx.get(firebaseDb.collection('promessas').where('numero', 'in', nums).where('status', '==', 'pendente').limit(1));
                if (!snap.empty) return 'promessa';
            }
        } catch (e) {
            // Sem conseguir ler promessas: quem era promessa continua promessa.
            console.error('⚠️ CANCELAMENTO: falhou lendo promessas ao desistir:', e?.message || e);
            if (antes === 'promessa') return 'promessa';
        }
        return 'pendente';
    }

    // ─────────────────────────────────────────────────────
    // CANCELAMENTOS
    // ─────────────────────────────────────────────────────
    app.get('/api/cancelamentos', async (req, res) => {
        try {
            let q = firebaseDb.collection('cancelamentos');
            if (req.query.status) q = q.where('status','==',req.query.status);
            // Teto de 200 + cursor (helpers/paginaCursor.js). Hoje sao ~22 docs.
            const { docs, proximoCursor } = await pagina.lerPagina(firebaseDb, 'cancelamentos', q.orderBy('solicitado_em','desc'), req, '/api/cancelamentos');
            pagina.responder(req, res, docs.map(d=>({id:d.id,...d.data()})), proximoCursor);
        } catch (e) {
            if (e instanceof pagina.CursorInvalido) return res.status(400).json({ erro: e.message });
            falhou(res, e, 'cancelamentos');
        }
    });

    app.post('/api/cancelamentos', async (req, res) => {
        const { cliente_id, base_id, nome, cpf, telefone, numero_whatsapp, endereco, numero, senha, plano, forma_pagamento, baixa_sgp, dia_vencimento, observacao, motivo, motivo_detalhado, solicitado_via } = req.body;
        if (!nome) return res.status(400).json({ erro: 'nome obrigatório' });
        try {
            // Transacao: dois POSTs do mesmo cliente (duplo clique, bot + painel)
            // geravam dois pedidos e dois avisos. Agora o segundo devolve o
            // pedido que ja esta aberto, sem aviso novo.
            const r = await firebaseDb.runTransaction(async (tx) => {
                const cliRef = cliente_id ? firebaseDb.collection('clientes').doc(String(cliente_id)) : null;
                let dc = {}; let existe = false;
                if (cliRef) { const d = await tx.get(cliRef); if (d.exists) { dc = d.data(); existe = true; } }
                if (existe && estaCancelado(dc)) {
                    if (dc.cancelamento_id) {
                        const aberto = await tx.get(firebaseDb.collection('cancelamentos').doc(String(dc.cancelamento_id)));
                        if (aberto.exists && aberto.data().status === 'solicitado') return { id: aberto.id, ja_existia: true, dc };
                    }
                    // Ja cancelado (pedido confirmado ou contrato): pedido novo nao
                    // faria nada no cliente e o Reverter dele nao devolveria ninguem.
                    throw new ErroPedido(409, { erro: 'Cliente já está cancelado. Para reativar, use a ficha do cliente.', codigo: 'ja_cancelado' });
                }
                const cRef = firebaseDb.collection('cancelamentos').doc();
                tx.set(cRef, { cliente_mantido: true, cliente_id:cliente_id||null, base_id:base_id||dc.base_id||null, nome:nome||dc.nome, cpf:cpf||dc.cpf||null, telefone:telefone||dc.telefone||null, numero_whatsapp:numero_whatsapp||null, endereco:endereco||dc.endereco||null, numero:numero||dc.numero||null, senha:senha||dc.senha||null, plano:plano||dc.plano||null, forma_pagamento:forma_pagamento||dc.forma_pagamento||null, baixa_sgp:baixa_sgp??dc.baixa_sgp??0, dia_vencimento:dia_vencimento||dc.dia_vencimento||null, observacao:observacao||dc.observacao||null, motivo:motivo||null, motivo_detalhado:motivo_detalhado||null, solicitado_via:solicitado_via||'painel', status:'solicitado', solicitado_em:agoraISO() });
                if (existe) {
                    tx.update(cliRef, { status: 'cancelado', status_antes_cancelamento: dc.status || 'pendente', cancelamento_id: cRef.id, atualizado_em: agoraISO() });
                }
                return { id: cRef.id, ja_existia: false, dc, mexeuCliente: existe };
            });
            if (r.ja_existia) return res.json({ ok: true, id: r.id, ja_existia: true });
            avisar('cancelamentos', ...(r.mexeuCliente ? ['clientes'] : []));
            for (const adm of ADMINISTRADORES) await comTimeout(ctx.client.sendMessage(adm, `❌ *CANCELAMENTO*\n👤 ${nome}\n📅 Dia ${dia_vencimento||r.dc.dia_vencimento||'N/A'}\n💬 ${motivo||'Não informado'}`), 30000, 'aviso-cancelamento').catch(()=>{});
            res.json({ ok: true, id: r.id });
        } catch(e) { responderErro(res, e); }
    });

    app.post('/api/cancelamentos/:id/confirmar', async (req, res) => {
        try {
            const cancel = await firebaseDb.runTransaction(async (tx) => {
                const cRef = firebaseDb.collection('cancelamentos').doc(req.params.id);
                const cDoc = await tx.get(cRef);
                if (!cDoc.exists) throw new ErroPedido(404, { erro: 'Não encontrado' });
                const c = cDoc.data();
                // Pedido ja confirmado ou desistido nao se confirma de novo (sem
                // isso, confirmar depois do "desistiu" cancelava o cliente que voltou).
                if (c.status !== 'solicitado') throw new ErroPedido(409, { erro: `Pedido já está ${c.status}`, codigo: 'pedido_fechado' });
                let cliRef = null; let cli = null;
                if (c.cliente_id) {
                    cliRef = firebaseDb.collection('clientes').doc(String(c.cliente_id));
                    const s = await tx.get(cliRef);
                    cli = s.exists ? s.data() : null;
                }
                tx.update(cRef, { status:'confirmado', confirmado_em:agoraISO() });
                // Garante o 'cancelado' (o pedido ja deixou assim; aqui so cobre
                // quem foi reativado a mao no meio). Doc apagado (legado): nada.
                if (cli && cli.status !== 'cancelado') {
                    tx.update(cliRef, { status: 'cancelado', status_antes_cancelamento: cli.status || 'pendente', cancelamento_id: req.params.id, atualizado_em: agoraISO() });
                }
                return c;
            });
            avisar('cancelamentos', 'clientes');
            if (cancel.numero_whatsapp && ctx.botIniciadoEm) await comTimeout(ctx.client.sendMessage(cancel.numero_whatsapp, `🤖 *Assistente JMENET*\n\nSeu cancelamento foi confirmado. Sentimos muito! 😢`), 30000, 'confirma-cancelamento').catch(()=>{});
            res.json({ ok: true });
        } catch(e) { responderErro(res, e); }
    });

    // "Desistiu" (o painel chama de Reverter). So de pedido ainda 'solicitado'.
    app.post('/api/cancelamentos/:id/cancelar', async (req, res) => {
        try {
            const cRef = firebaseDb.collection('cancelamentos').doc(req.params.id);
            // Legado (pedido sem `cliente_mantido`, de quando o pedido apagava o
            // cliente): antes de recriar, confere se a pessoa ja nao voltou por
            // outro caminho (busca por nome, fora da transacao: e so um filtro).
            const pre = await cRef.get();
            const pv = pre.exists ? pre.data() : null;
            // A busca e por PREFIXO ("Maria" casa toda Maria): so conta nome
            // IGUAL, normalizado (caixa, acento, espaco).
            const normal = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
            const jaTemPorNome = Boolean(pv && !pv.cliente_mantido && pv.status === 'solicitado' && pv.nome)
                && ((await banco.buscarClientePorNome(pv.nome)) || []).some((c) => normal(c.nome) === normal(pv.nome));

            const r = await firebaseDb.runTransaction(async (tx) => {
                const cDoc = await tx.get(cRef);
                if (!cDoc.exists) throw new ErroPedido(404, { erro: 'Não encontrado' });
                const cancel = cDoc.data();
                if (cancel.status !== 'solicitado') throw new ErroPedido(409, { erro: `Pedido já está ${cancel.status}`, codigo: 'pedido_fechado' });

                // Doc do cliente existe: so ele decide (pedido novo OU legado).
                // Volta pelo historico se foi cancelado por ESTE pedido; senao
                // fica como esta (reativado a mao, cancelado pelo contrato).
                const cliRef = cancel.cliente_id ? firebaseDb.collection('clientes').doc(String(cancel.cliente_id)) : null;
                const s = cliRef ? await tx.get(cliRef) : null;
                let volta = null; let recriado = null;
                if (s?.exists) {
                    if (canceladoPorEste(s.data(), req.params.id)) {
                        volta = await statusAoDesistir(tx, cliRef, s.data());
                        tx.update(cliRef, { status: volta, status_antes_cancelamento: null, cancelamento_id: null, atualizado_em: agoraISO() });
                    }
                } else if (!cancel.cliente_mantido && cancel.base_id && cancel.nome && !jaTemPorNome) {
                    // Legado (sem o marcador: de quando o pedido apagava) e doc
                    // ausente: recria no MESMO commit que fecha o pedido (duplo
                    // clique = o segundo ve 'desistiu' e leva 409). Id fixo: o
                    // original (o historico_pagamentos, que o delete antigo nao
                    // apagava, volta a encaixar) ou `legado-<pedido>`.
                    const alvo = cliRef || firebaseDb.collection('clientes').doc(`legado-${req.params.id}`);
                    const a = cliRef ? s : await tx.get(alvo);
                    if (!a.exists) {
                        tx.set(alvo, { base_id:cancel.base_id, dia_vencimento:cancel.dia_vencimento||10, nome:cancel.nome, cpf:cancel.cpf??null, endereco:cancel.endereco??null, numero:cancel.numero??null, ...camposTelefone(cancel.telefones || cancel.telefone), senha:cancel.senha??null, plano:cancel.plano??null, forma_pagamento:cancel.forma_pagamento??null, baixa_sgp:cancel.baixa_sgp||0, observacao:cancel.observacao??null, status:'pendente', criado_em:agoraISO(), atualizado_em:agoraISO() });
                        recriado = alvo.id; volta = 'pendente';
                    }
                }
                tx.update(cRef, { status: 'desistiu', desistiu_em: agoraISO(), ...(recriado ? { cliente_recriado_id: recriado } : {}) });
                return { volta, recriado };
            });
            avisar('cancelamentos', 'clientes');
            // status_cliente null = nenhum cliente mudou (reativado a mao,
            // cancelado pelo contrato, ou legado que ja existia).
            res.json({ ok: true, status_cliente: r.volta, ...(r.recriado ? { cliente_recriado_id: r.recriado } : {}) });
        } catch(e) { responderErro(res, e); }
    });

    // Apagar o REGISTRO de um pedido ja fechado. Pedido aberto nao se apaga:
    // deixaria o cliente preso em 'cancelado' sem caminho de volta pela tela.
    app.delete('/api/cancelamentos/:id', async (req, res) => {
        try {
            const ref = firebaseDb.collection('cancelamentos').doc(req.params.id);
            const d = await ref.get();
            if (!d.exists) return res.json({ ok: true });
            if (d.data().status === 'solicitado') return res.status(409).json({ erro: 'Pedido em aberto: confirme ou reverta antes de excluir', codigo: 'pedido_aberto' });
            await ref.delete();
            avisar('cancelamentos');
            res.json({ ok: true });
        }
        catch (e) { falhou(res, e, 'cancelamentos'); }
    });
};
