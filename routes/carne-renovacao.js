// routes/carne-renovacao.js — o carnê que não pode acabar.
//
// A DETECCAO e de graca: a sincronizacao com o SGP ja baixa os titulos de cada
// cliente e agora anota quem esta acabando em `config/carne_renovacao`.
// A GERACAO e escrita de verdade no financeiro — por isso tem modo conferir, e
// por isso o automatico nasce desligado.
const { falhou } = require('../helpers/erroHttp');
const carne = require('../services/carneService');
const sgp = require('../services/sgpService');

module.exports = function setupCarneRenovacaoRoutes(app, ctx) {
    const { db: firebaseDb } = ctx;

    // Quem está com o carnê acabando + o estado do interruptor.
    app.get('/api/carne/renovacao', async (req, res) => {
        try {
            const [dados, auto] = await Promise.all([
                carne.lerRenovacao(firebaseDb),
                carne.autoLigado(firebaseDb),
            ]);
            // Quem foi liberado sai da lista principal na hora, sem esperar a
            // proxima rodada de 30 min — e continua visivel numa lista propria,
            // pra dar pra voltar atras.
            const { ativos, liberados } = await carne.separarLiberados(firebaseDb, dados.clientes || []);
            res.json({
                clientes: ativos,
                liberados,
                total: ativos.length,
                lido_em: dados.lido_em || null,
                auto,
                limiar: carne.LIMIAR_PADRAO,
                quantidadePadrao: carne.QUANTIDADE_PADRAO,
                sgpAtivo: sgp.sgpAtivo(),
            });
        } catch (e) { falhou(res, e, 'carne-renovacao'); }
    });

    // Liga/desliga a geração automática. Nasce desligada e só o dono liga.
    app.post('/api/carne/renovacao/auto', async (req, res) => {
        try {
            await carne.definirAuto(firebaseDb, Boolean(req.body?.ligado));
            res.json({ ok: true, auto: Boolean(req.body?.ligado) });
        } catch (e) { falhou(res, e, 'carne-renovacao'); }
    });

    /**
     * Marca um cliente como liberado do carnê (cortesia, isento, combinado por
     * fora) — ou desmarca. Some da lista e da geração automática.
     */
    app.post('/api/carne/renovacao/liberar', async (req, res) => {
        const { cliente_id, liberado, motivo } = req.body || {};
        if (!cliente_id) return res.status(400).json({ erro: 'cliente_id é obrigatório' });
        try {
            const doc = await firebaseDb.collection('clientes').doc(String(cliente_id)).get();
            if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const r = await carne.liberar(firebaseDb, cliente_id, {
                liberado: liberado !== false,
                motivo: motivo ? String(motivo).slice(0, 200) : null,
            });
            ctx.sseService?.notificar('clientes');
            res.json(r);
        } catch (e) { falhou(res, e, 'carne-renovacao'); }
    });

    /**
     * Gera as próximas mensalidades de um cliente.
     *
     * `simular` é o PADRÃO: só cria de verdade quem mandar `simular: false`
     * explicitamente. Uma requisição sem o campo nunca escreve no financeiro.
     */
    app.post('/api/carne/renovacao/gerar', async (req, res) => {
        const { cliente_id, contrato, cpf, quantidade } = req.body || {};
        const simular = req.body?.simular !== false;

        if (!sgp.sgpAtivo()) return res.status(503).json({ erro: 'Integração com o SGP desligada no servidor' });
        if (!contrato && !cliente_id && !cpf) {
            return res.status(400).json({ erro: 'Informe contrato, cliente_id ou cpf' });
        }

        try {
            // Carne emitido pela Efi: o SGP nao pode gerar nada (boleto em dobro).
            if (await carne.alvoComCarneEfi(firebaseDb, { cliente_id, contrato, cpf })) {
                return res.status(409).json({ erro: 'Carnê deste cliente é emitido pela Efí', codigo: 'carne_origem_efi' });
            }

            let contratoId = contrato || null;
            let cpfCliente = cpf || null;

            if (!contratoId && cliente_id) {
                const doc = await firebaseDb.collection('clientes').doc(String(cliente_id)).get();
                if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
                const c = doc.data();
                contratoId = c.sgp_contrato || null;
                cpfCliente = cpfCliente || c.cpf || null;
            }

            // Os títulos de hoje são a base do cálculo: sem eles não dá pra saber
            // onde o carnê parou, e gerar no escuro criaria mês repetido.
            const titulos = cpfCliente ? await sgp.listarTitulos(cpfCliente) : null;
            if (!titulos) {
                return res.status(422).json({ erro: 'Não consegui ler os títulos deste cliente no SGP — sem isso não dá pra saber onde o carnê parou' });
            }
            if (!contratoId) {
                return res.status(422).json({ erro: 'Cliente sem contrato do SGP identificado' });
            }

            const resultado = await carne.gerarProximas(contratoId, { quantidade, simular, titulos });

            // O painel precisa refletir na hora. A lista de "carne acabando" so
            // era reescrita na rodada completa (30 em 30 min), entao o dono
            // gerava, o SGP criava, e a tela continuava dizendo "sem boleto
            // futuro" — parecia que nao tinha funcionado.
            if (!simular && resultado.criadas?.length) {
                const titulosNovos = await sgp.listarTitulos(cpfCliente);
                if (titulosNovos) {
                    const diag = carne.diagnosticar(titulosNovos);
                    resultado.diagnostico = carne.resumoPublico(diag);
                    await carne.atualizarNaLista(
                        firebaseDb,
                        cliente_id,
                        diag.futuros > carne.LIMIAR_PADRAO ? null : {
                            futuros: diag.futuros,
                            ultimoVencimento: diag.ultimoVencimento,
                            vencidosEmAberto: diag.vencidosEmAberto,
                            valorUltimoPago: diag.valorUltimoPago,
                            valorReferencia: diag.valorReferencia,
                            valorPadrao: diag.valorPadrao,
                        },
                    );
                }
            }

            if (!simular && resultado.criadas?.length) {
                // Registro do que foi criado, com quem mandou criar. Documento
                // financeiro sem rastro é o tipo de coisa que ninguém consegue
                // explicar depois.
                await firebaseDb.collection('log_bot').add({
                    numero: 'sistema',
                    direcao: 'decisao',
                    tipo: 'carne_renovado',
                    conteudo: JSON.stringify({
                        contrato: contratoId,
                        cliente_id: cliente_id || null,
                        competencias: resultado.criadas.map(c => c.competencia),
                        iniciadoPor: 'painel',
                    }).slice(0, 500),
                    criado_em: new Date().toISOString(),
                });
                ctx.sseService?.notificar('clientes');
            }

            res.json(resultado);
        } catch (e) { falhou(res, e, 'carne-renovacao'); }
    });

    /**
     * Carnê completo do cliente, do jeito que vai pro WhatsApp.
     * Só leitura: serve pra conferir antes de mandar nas boas-vindas.
     */
    app.get('/api/carne/completo/:clienteId', async (req, res) => {
        try {
            const doc = await firebaseDb.collection('clientes').doc(String(req.params.clienteId)).get();
            if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });
            const c = doc.data();
            const titulos = await sgp.carneCompleto({ cpf: c.cpf, contrato: c.sgp_contrato });
            if (!titulos) return res.status(422).json({ erro: 'Não consegui ler o carnê deste cliente no SGP' });
            res.json({ titulos, total: titulos.length });
        } catch (e) { falhou(res, e, 'carne-renovacao'); }
    });
};
