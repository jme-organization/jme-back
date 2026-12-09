// routes/sgp.js
// =====================================================
// Integracao com o SGP (TSMX) — leitura e sincronizacao de baixas.
// A rota de confirmacao manual da flag `baixa_sgp` continua em routes/admin.js
// (POST /api/sgp/confirmar): e outro assunto, a lista do que o dono precisa
// lancar la na mao.
// =====================================================
'use strict';

const { falhou } = require('../helpers/erroHttp');
const sgp = require('../services/sgpService');
const sgpSync = require('../services/sgpSyncService');
const escopo = require('../middleware/permissao');

module.exports = function setupRotasSgp(app, ctx) {
    const { db: firebaseDb, sseService } = ctx;

    // Estado da integracao + ultima rodada. O painel mostra isso no topo da
    // pagina "Baixas SGP": sync que morre calado e indistinguivel de sync que
    // nao tem o que fazer.
    app.get('/api/sgp/status', async (req, res) => {
        try {
            const ativo = sgp.sgpAtivo();
            let ultima = null;
            const snap = await firebaseDb.collection('sgp_sync_logs')
                .orderBy('em', 'desc').limit(1).get().catch(() => null);
            if (snap && !snap.empty) ultima = { id: snap.docs[0].id, ...snap.docs[0].data() };

            const idadeMin = ultima?.em
                ? Math.round((Date.now() - new Date(ultima.em).getTime()) / 60000)
                : null;

            res.json({
                ativo,
                url: ativo ? sgp.urlBase() : null,
                ultima,
                idadeMinutos: idadeMin,
                // Duas horas sem rodada bem-sucedida = alguem precisa olhar.
                alerta: ativo && (idadeMin === null || idadeMin > 120),
            });
        } catch (e) { falhou(res, e, 'sgp'); }
    });

    // Roda a sincronizacao sob demanda. `?simular=1` nao escreve nada — e o jeito
    // de ver o que ela FARIA antes de deixar acontecer.
    app.post('/api/sgp/sincronizar', async (req, res) => {
        try {
            const simular = req.query.simular === '1' || req.body?.simular === true;
            const r = await sgpSync.sincronizarBaixas(firebaseDb, { simular });
            if (!simular && r.baixados > 0 && sseService) sseService.notificar('clientes');
            res.json(r);
        } catch (e) { falhou(res, e, 'sgp'); }
    });

    // Rodada rapida sob demanda: e o que o botao do painel deve chamar quando o
    // dono acabou de dar baixa no SGP e quer ver aqui agora.
    app.post('/api/sgp/sincronizar-pagamentos', async (req, res) => {
        try {
            const r = await sgpSync.sincronizarPagamentosRecentes(firebaseDb, {
                horas: Math.min(parseInt(req.body?.horas) || 48, 24 * 30),
            });
            if (r?.baixados > 0 && sseService) sseService.notificar('clientes');
            res.json(r);
        } catch (e) { falhou(res, e, 'sgp'); }
    });

    // Divergencias e clientes sem correspondencia.
    //
    // Le o RESUMO da ultima rodada real (um documento). Antes esta rota rodava a
    // sincronizacao inteira em modo simulacao a cada abertura da tela: 76
    // requisicoes ao SGP e ~40 segundos de espera, toda vez — e sair e voltar
    // fazia tudo de novo. `?recalcular=1` continua existindo pro botao
    // "Conferir sem aplicar", que e quando a espera se justifica.
    app.get('/api/sgp/divergencias', async (req, res) => {
        try {
            if (req.query.recalcular !== '1') {
                const doc = await firebaseDb.collection('config').doc('sgp_ultimo_resumo').get();
                if (doc.exists) {
                    const d = doc.data();
                    return res.json({
                        divergencias: d.divergencias || [],
                        semMatch: d.semMatch || [],
                        suspensos: d.suspensos || [],
                        conflitosIdentidade: d.conflitosIdentidade || [],
                        cpfDivergente: d.cpfDivergente || [],
                        pendentesDeBaixa: d.pendentesDeBaixa || [],
                        em: d.em || null,
                        doCache: true,
                    });
                }
                // Sem resumo ainda (primeiro boot depois do deploy): responde
                // vazio e avisa, em vez de prender a tela por 40s sem explicacao.
                return res.json({
                    divergencias: [], semMatch: [], suspensos: [],
                    conflitosIdentidade: [], cpfDivergente: [], pendentesDeBaixa: [],
                    em: null, doCache: true, aindaSemRodada: true,
                });
            }

            const r = await sgpSync.sincronizarBaixas(firebaseDb, { simular: true });
            res.json({
                divergencias: r.divergencias || [],
                semMatch: r.semMatch || [],
                suspensos: r.suspensos || [],
                conflitosIdentidade: r.conflitosIdentidade || [],
                cpfDivergente: r.cpfDivergente || [],
                pendentesDeBaixa: r.detalhes || [],
                em: r.em || null,
                desligado: r.desligado || false,
            });
        } catch (e) { falhou(res, e, 'sgp'); }
    });

    // Consulta pontual de um cliente no SGP — usado no detalhe do cliente pra
    // conferir contrato, plano e situacao sem sair do painel. O cliente e da
    // lista do painel (POP JME, conferido na porta); sem `financeiro.ver` o
    // resumo dos abertos sai so como situacao, sem valor (revisao, item 13).
    app.get('/api/sgp/cliente/:clienteId', async (req, res) => {
        try {
            const doc = await firebaseDb.collection('clientes').doc(req.params.clienteId).get();
            if (!doc.exists) return res.status(404).json({ erro: 'Cliente não encontrado' });

            const cliente = doc.data();
            if (!sgp.normalizarCpf(cliente.cpf)) {
                return res.json({ encontrado: false, motivo: 'cpf ausente ou inválido' });
            }
            const [clienteSgp, titulos] = await Promise.all([
                sgp.buscarCliente(cliente.cpf),
                sgp.listarTitulos(cliente.cpf),
            ]);
            if (!clienteSgp) return res.json({ encontrado: false, motivo: 'não encontrado no SGP' });

            const contrato = clienteSgp.contratos?.[0] || null;
            const resposta = {
                encontrado: true,
                nome: clienteSgp.nome,
                contrato: contrato ? {
                    id: contrato.id,
                    status: contrato.status,
                    motivo_status: contrato.motivo_status || null,
                    vencimento: contrato.vencimento,
                    formaCobranca: contrato.formaCobranca,
                    plano: contrato.servicos?.[0]?.plano?.descricao || null,
                } : null,
                abertos: sgp.resumoAbertos(titulos),
            };
            res.json(escopo.podeVerDinheiro(req) ? resposta : escopo.semDinheiroSgp(resposta));
        } catch (e) { falhou(res, e, 'sgp'); }
    });
};
