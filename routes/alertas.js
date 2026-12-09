// routes/alertas.js
const { falhou } = require('../helpers/erroHttp');
module.exports = function setupRotasAlertas(app, ctx) {
    const { db: firebaseDb } = ctx;
    const { getCicloAtual, foraDoCiclo } = require('../services/statusService');

    // A rota /api/dashboard/alertas que morava aqui foi removida: routes/dashboard.js
    // registra a mesma rota ANTES (routes/index.js), entao esta nunca respondia —
    // e ainda fazia N+1 de historico se um dia passasse a responder.

    // =====================================================
    // CLIENTES PARA BLOQUEAR (pendentes após D+10)
    // =====================================================
    app.get('/api/alertas/bloquear', async (req, res) => {
        try {
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            const dia = agoraBR.getUTCDate();
            const mes = agoraBR.getUTCMonth() + 1;
            const ano = agoraBR.getUTCFullYear();

            // Calcula quais vencimentos já passaram de D+10
            const paraBloquear = [];
            for (const venc of [10, 20, 30]) {
                let atraso;
                if (dia >= venc) atraso = dia - venc;
                else atraso = new Date(ano, mes - 1, 0).getDate() - venc + dia;
                if (atraso > 10) paraBloquear.push(venc);
            }

            if (paraBloquear.length === 0) {
                return res.json({ clientes: [], total: 0 });
            }

            // Busca TODOS os clientes dos vencimentos D+10 (sem filtrar por status raw)
            const todos = [];
            const docIds = [];
            const docMap = {};

            await Promise.all(paraBloquear.map(async venc => {
                // Remove filtro por status — vamos checar pelo historico real
                const [snapNum, snapStr] = await Promise.all([
                    firebaseDb.collection('clientes').where('dia_vencimento','==',venc).get(),
                    firebaseDb.collection('clientes').where('dia_vencimento','==',String(venc)).get(),
                ]);
                const vistos = new Set();
                const combined = [...snapNum.docs, ...snapStr.docs].filter(d => {
                    if (vistos.has(d.id)) return false;
                    vistos.add(d.id); return true;
                });
                combined.forEach(doc => {
                    if (foraDoCiclo(doc.data())) return; // cancelado/bloqueado nunca
                    docIds.push(doc.id);
                    docMap[doc.id] = { doc, venc };
                });
            }));

            // Filtra quem já pagou no ciclo CORRETO de cada cliente
            const pagosNoCiclo = new Set();
            await Promise.all(docIds.map(async docId => {
                const { venc } = docMap[docId];
                const cicloRef = getCicloAtual(venc, agoraBR);
                try {
                    const h = await firebaseDb.collection('clientes').doc(docId)
                        .collection('historico_pagamentos').doc(cicloRef.docId).get();
                    if (h.exists && (h.data().status === 'pago' || h.data().status === 'isento')) pagosNoCiclo.add(docId);
                } catch(_) {}
            }));

            for (const docId of docIds) {
                if (pagosNoCiclo.has(docId)) continue;
                const { doc, venc } = docMap[docId];
                const d = doc.data();
                const diasAtraso = dia >= venc
                    ? dia - venc
                    : new Date(ano, mes - 1, 0).getDate() - venc + dia;
                todos.push({
                    id: doc.id, nome: d.nome, telefone: d.telefone,
                    dia_vencimento: venc, dias_atraso: diasAtraso,
                    plano: d.plano, forma_pagamento: d.forma_pagamento
                });
            }

            todos.sort((a, b) => b.dias_atraso - a.dias_atraso);
            res.json({ clientes: todos, total: todos.length });
        } catch(e) {
            console.error('Erro /api/alertas/bloquear:', e.message);
            res.status(500).json({ clientes: [], total: 0 });
        }
    });

    // =====================================================
    // MARCAR NOTIFICAÇÕES COMO LIDAS
    // =====================================================
    app.post('/api/notificacoes/marcar-lida', async (req, res) => {
        try {
            const { tipo, id } = req.body;
            
            if (tipo === 'promessa' && id) {
                await firebaseDb.collection('promessas').doc(id).update({
                    notificado: 1
                });
            }
            
            res.json({ ok: true });
        } catch (error) {
            falhou(res, error, 'alertas');
        }
    });

    // =====================================================
    // MARCAR TODAS COMO LIDAS
    // =====================================================
    app.post('/api/notificacoes/marcar-todas-lidas', async (req, res) => {
        try {
            const snapshot = await firebaseDb.collection('promessas')
                .where('status', '==', 'pendente')
                .where('notificado', '==', 0)
                .get();
            
            const batch = firebaseDb.batch();
            snapshot.docs.forEach(doc => {
                batch.update(doc.ref, { notificado: 1 });
            });
            await batch.commit();
            
            res.json({ ok: true });
        } catch (error) {
            falhou(res, error, 'alertas');
        }
    });
};