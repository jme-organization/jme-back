// routes/instalacoes.js
const { comTimeout } = require('../services/whatsappService');
const { camposTelefone } = require('../database/camposTelefone');

const { falhou } = require('../helpers/erroHttp');
const pagina = require('../helpers/paginaCursor');
module.exports = function setupInstalacoesRoutes(app, ctx) {
    const { db: firebaseDb, banco, isentarMesEntrada } = ctx;
    // client e botIniciadoEm sao getters em ctx (mudam quando o WhatsApp
    // reconecta) — nunca desestruturar, sempre acessar via ctx.client / ctx.botIniciadoEm

    // ─────────────────────────────────────────────────────
    // INSTALAÇÕES
    // ─────────────────────────────────────────────────────
    app.get('/api/instalacoes', async (req, res) => {
        try {
            let q = firebaseDb.collection('novos_clientes');
            if (req.query.status) q = q.where('status','==',req.query.status);
            // Teto de 200 + cursor (helpers/paginaCursor.js).
            const { docs, proximoCursor } = await pagina.lerPagina(firebaseDb, 'novos_clientes', q.orderBy('cadastrado_em','desc'), req, '/api/instalacoes');
            pagina.responder(req, res, docs.map(d=>({id:d.id,...d.data()})), proximoCursor);
        } catch (e) {
            if (e instanceof pagina.CursorInvalido) return res.status(400).json({ erro: e.message });
            falhou(res, e, 'instalacoes');
        }
    });

    app.put('/api/instalacoes/:id', async (req, res) => {
        try {
            const campos = ['nome','cpf','endereco','telefone','plano','roteador','data_vencimento','disponibilidade','obs','status'];
            const update = {};
            campos.forEach(k => { if(req.body[k]!==undefined) update[k]=req.body[k]; });
            update.atualizado_em = new Date().toISOString();
            await firebaseDb.collection('novos_clientes').doc(req.params.id).update(update);
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'instalacoes'); }
    });

    app.post('/api/instalacoes/:id/confirmar', async (req, res) => {
        try { await firebaseDb.collection('novos_clientes').doc(req.params.id).update({ status:'confirmado', confirmado_em:new Date().toISOString() }); res.json({ ok: true }); }
        catch (e) { falhou(res, e, 'instalacoes'); }
    });

    app.post('/api/instalacoes/:id/finalizar', async (req, res) => {
        try {
            const iRef = firebaseDb.collection('novos_clientes').doc(req.params.id);
            const iDoc = await iRef.get();
            if (!iDoc.exists) return res.status(404).json({ erro: 'Não encontrado' });
            const inst = iDoc.data();
            await iRef.update({ status:'finalizado', finalizado_em:new Date().toISOString() });
            const dia = inst.data_vencimento;
            if (dia && [10,20,30].includes(Number(dia))) {
                const baseSnap = await firebaseDb.collection('bases').where('nome','==',`Data ${dia}`).limit(1).get();
                if (!baseSnap.empty) {
                    const base = baseSnap.docs[0];
                    const clis = await banco.buscarClientePorNome(inst.nome);
                    if (!clis?.length) {
                        const cliRef = await firebaseDb.collection('clientes').add({ base_id:base.id, dia_vencimento:parseInt(dia), numero:inst.numero, nome:inst.nome, cpf:inst.cpf||null, endereco:inst.endereco||null, ...camposTelefone(inst.telefone||inst.numero), plano:inst.plano||null, status:'pago', criado_em:new Date().toISOString(), atualizado_em:new Date().toISOString() });
                        if (isentarMesEntrada) await isentarMesEntrada(cliRef.id, dia);
                    }
                }
            }
            if (inst.numero && ctx.botIniciadoEm) await comTimeout(ctx.client.sendMessage(inst.numero, `🤖 *Assistente JMENET*\n\nOlá, ${inst.nome?.split(' ')[0]||''}! 🎉 Sua instalação foi concluída!\n\nVencimento: dia *${dia}* todo mês. Após 5 dias de atraso o serviço é suspenso.\n\nQualquer dúvida é só chamar! 😊`), 30000, 'instalacao-concluida').catch(()=>{});
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'instalacoes'); }
    });

    app.delete('/api/instalacoes/:id', async (req, res) => {
        try { await firebaseDb.collection('novos_clientes').doc(req.params.id).delete(); res.json({ ok: true }); }
        catch (e) { falhou(res, e, 'instalacoes'); }
    });
};