// routes/admin.js
// O require de statusService e o `executarMigracao` do ctx sairam junto com as
// duas rotas removidas abaixo — nao havia mais quem os usasse.

const { falhou } = require('../helpers/erroHttp');
const baixaManual = require('../services/baixaManual');
const { foraDoCiclo, estaCancelado } = require('../services/statusService');
module.exports = function setupAdminRoutes(app, ctx) {
    const { db: firebaseDb, banco, sseService } = ctx;
    // Aviso SSE depois do commit; nunca lanca.
    const avisarClientes = () => { try { if (sseService) sseService.notificar('clientes'); } catch (_) { /* best-effort */ } };

    // ─────────────────────────────────────────────────────
    // ADMIN
    // ─────────────────────────────────────────────────────
    app.post('/api/admin/limpar-estado', async (req, res) => {
        const { numero } = req.body||{};
        if (!numero) return res.status(400).json({ erro: 'numero obrigatório' });
        try {
            const [aq, eq] = await Promise.all([
                firebaseDb.collection('atendimento_humano').where('numero','==',numero).get(),
                firebaseDb.collection('estados_v2').where('numero','==',numero).get(),
            ]);
            const batch = firebaseDb.batch();
            aq.docs.forEach(d=>batch.delete(d.ref)); eq.docs.forEach(d=>batch.delete(d.ref));
            await batch.commit();
            res.json({ ok: true });
        } catch(e) { falhou(res, e, 'admin'); }
    });

    app.post('/api/sgp/confirmar', async (req, res) => {
        try {
            const { nome } = req.body;
            if (!nome) return res.status(400).json({ erro: 'nome obrigatório' });
            const clis = await banco.buscarClientePorNome(nome.trim());
            if (!clis?.length) return res.status(404).json({ erro: 'Cliente não encontrado' });
            await firebaseDb.collection('clientes').doc(clis[0].id).update({ baixa_sgp:1, atualizado_em:new Date().toISOString() });
            avisarClientes();
            res.json({ sucesso: true });
        } catch(e) { falhou(res, e, 'admin'); }
    });

    // A rota GET /api/clientes/recentes morava aqui TAMBEM, com um
    // `collection('clientes').get()` (scan total). Era codigo morto: o
    // routes/index.js carrega ./clientes antes de ./admin, e no Express a
    // primeira rota registrada com o mesmo metodo e caminho e a que responde —
    // esta nunca executou. Ficou uma versao so, em routes/clientes.js, ja com
    // orderBy + limit.

    app.post('/api/admin/baixa-retroativa', async (req, res) => {
        const { dia_vencimento, mes, ano } = req.body;
        if (!dia_vencimento||!mes||!ano) return res.status(400).json({ erro: 'dia_vencimento, mes e ano obrigatórios' });
        const diaNum=parseInt(dia_vencimento), mesStr=String(mes).padStart(2,'0'), anoNum=parseInt(ano);
        const docId=`${mesStr}-${anoNum}`, referencia=`${mesStr}/${anoNum}`;
        try {
            const snap = await firebaseDb.collection('clientes').where('dia_vencimento','==',diaNum).get();
            if (snap.empty) return res.json({ ok:true, processados:0, pulados:0, cancelados:0 });
            let processados=0, pulados=0, cancelados=0;
            for (const doc of snap.docs) {
                // Fora do ciclo nao ganha 'pago' em lote: bloqueado nao pagou, e o
                // cancelado (desde 08/12/2026 fica na base) tambem nao.
                if (foraDoCiclo(doc.data())) { if (estaCancelado(doc.data())) cancelados++; continue; }
                const hRef = firebaseDb.collection('clientes').doc(doc.id).collection('historico_pagamentos').doc(docId);
                const hDoc = await hRef.get();
                if (hDoc.exists) { pulados++; continue; }
                if (doc.data().carne_origem !== 'efi') {
                    // Cliente sem carne Efi: codigo de producao (origin/main), sem mudanca (#55).
                    await hRef.set({ referencia, status:'pago', forma_pagamento:'Retroativo', pago_em:new Date().toISOString(), data_vencimento:diaNum });
                } else {
                    // Cliente Efi: pela funcao comum. E correcao de historico, nao
                    // dinheiro de hoje: sem caixa do dia, sem fechar promessa e sem
                    // mexer no status do cliente (como sempre foi). `hDoc.exists`
                    // acima continua protegendo qualquer registro que ja exista.
                    await baixaManual.aplicar(firebaseDb, {
                        clienteId: doc.id, cicloId: docId, forma: 'Retroativo',
                        referencia: `retroativo:${docId}`,
                        ehCicloStatus: false, gravarCaixa: false, fecharPromessas: false,
                    });
                }
                processados++;
            }
            if (processados > 0) avisarClientes();
            res.json({ ok:true, processados, pulados, cancelados, total:snap.size, mensagem:`${processados} clientes com baixa em ${referencia}. ${pulados} já tinham registro.${processados + pulados < snap.size ? ` ${snap.size - processados - pulados} fora do ciclo (bloqueado/cancelado) ficaram de fora.` : ''}` });
        } catch (e) { falhou(res, e, 'admin'); }
    });

    // A rota POST /api/admin/migration-telefones saiu daqui em 04/09/2026.
    // Ela lia a colecao `clientes` inteira (scan total, contra a regra numero 1)
    // e escrevia em lote em todos os documentos, exposta como endpoint HTTP —
    // uma migracao de uma vez so, permanentemente clicavel. A migracao ja rodou
    // em 02/09 e o mesmo trabalho vive em `scripts/migration-telefones.js`, que
    // roda sob demanda com `docker exec jme-bot node scripts/migration-telefones.js`
    // e nao fica pendurado na API. O painel (jme-pwa) nunca chamou esta rota.
};