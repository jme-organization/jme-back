'use strict';

const { comTimeout } = require('../services/whatsappService');
const { checarBaileys, resumirBaileys } = require('../services/versaoWhatsApp');
const alertaService = require('../services/alertaService');
const limpezaConversas = require('../services/limpezaConversas');

// =====================================================
// AGENDAMENTOS / TIMERS EM BACKGROUND
// Cobrança automática, limpeza de logs, promessas do dia
// =====================================================

let timersIniciados = false;
const timersAtivos = [];

function iniciarTimers(clientInicial, firebaseDb, ADMINISTRADORES, ctx) {
    if (timersIniciados) {
        console.log('⏱️  Timers já estão rodando — ignorando reentrada');
        return;
    }
    timersIniciados = true;

    // O guard acima nunca reseta, entao os timers sobem UMA vez so. Mas o `client`
    // e recriado a cada reconexao do WhatsApp (index.js: client = criarNovoClient()).
    // Guardar a referencia da primeira chamada deixava todo disparo automatico
    // batendo num client ja destruido depois da primeira queda do Puppeteer.
    const getClient = () => ctx.client || clientInicial;

    const { verificarCobrancasAutomaticas,
            situacaoRede, previsaoRetorno, redeNormal, banco, sseService,
            verificarPromessasVencidas } = ctx;

// Helper para rastrear e limpar timers no reconecte
function trackedSetInterval(fn, ms) {
    const id = setInterval(fn, ms);
    timersAtivos.push(id);
    return id;
}
function trackedSetTimeout(fn, ms) {
    const id = setTimeout(fn, ms);
    timersAtivos.push(id);
    return id;
}

    // ── Sincronizacao com o SGP a cada 30 min ──
    // O SGP e quem sabe quem pagou o boleto (o GerenciaNet da baixa la sozinho).
    // Sem isto o painel so descobre o pagamento quando alguem digita nos dois
    // sistemas. Desligada sozinha quando SGP_APP/SGP_TOKEN nao estao no ambiente.
    const sgpSync = require('../services/sgpSyncService');
    const { sgpAtivo } = require('../services/sgpService');
    if (sgpAtivo()) {
        const rodarSync = () => sgpSync.sincronizarBaixas(firebaseDb)
            .then(r => { if (r?.baixados > 0 && sseService) sseService.notificar('clientes'); })
            .catch(e => console.error('⚠️ SGP sync (timer):', e.message));
        // Rodada RAPIDA: uma requisicao ao SGP ("quem pagou desde ontem?") a cada
        // 3 min. E o que faz a baixa aparecer no painel quase na hora — antes o
        // dono dava baixa no SGP e esperava ate 30 min sem entender por que nao
        // refletia.
        const rodarRapido = () => sgpSync.sincronizarPagamentosRecentes(firebaseDb)
            .then(r => { if (r?.baixados > 0 && sseService) sseService.notificar('clientes'); })
            .catch(e => console.error('⚠️ SGP rapido:', e.message));

        trackedSetTimeout(rodarSync, 60 * 1000);            // 1 min depois do boot
        trackedSetInterval(rodarSync, 30 * 60 * 1000);      // completa a cada 30 min
        trackedSetTimeout(rodarRapido, 3 * 60 * 1000);      // rapida comeca em 3 min
        trackedSetInterval(rodarRapido, 3 * 60 * 1000);     // e repete a cada 3 min
        console.log('🔄 SGP: completa a cada 30 min, incremental a cada 3 min');

        // ── Carne que acabou: renovacao automatica, DESLIGADA por padrao ──
        //
        // A deteccao ja saiu de graca na rodada completa acima (config/carne_renovacao).
        // O que este timer faz e GERAR — chamada de escrita que cria documento
        // financeiro de verdade no SGP. Por isso ele so age com `config/carne_auto`
        // ligado pelo dono, depois de ele ver o botao manual funcionar uma vez.
        const carne = require('../services/carneService');
        const sgpSvc = require('../services/sgpService');
        const rodarRenovacaoCarne = async () => {
            try {
                if (!await carne.autoLigado(firebaseDb)) return;
                const { clientes = [] } = await carne.lerRenovacao(firebaseDb);
                // Cliente liberado (cortesia, isento, combinado por fora) nunca
                // entra na geracao automatica — a lista guardada pode estar de
                // antes da liberacao, entao o estado atual manda.
                const { ativos } = await carne.separarLiberados(firebaseDb, clientes);
                // Carne emitido na Efi nunca passa pelo SGP (seria boleto em dobro).
                const semEfi = await carne.removerCarneEfi(firebaseDb, ativos);
                const alvos = semEfi.filter(c => c.contrato && c.cpf).slice(0, 10);
                if (!alvos.length) return;

                // Uma rodada por DIA, reservada no Firestore — nao uma por boot.
                // Este timer e um setTimeout de 10 min no boot, entao cada
                // redeploy disparava geracao de carne no SGP dez minutos depois
                // (aconteceu em 07/09/2026). O dia reservado sobrevive ao
                // restart; o `--force-recreate` deixa de ser gatilho de escrita
                // financeira.
                //
                // A reserva vem depois de saber que HA alvo, e antes de escrever
                // qualquer coisa: reservar com a fila vazia queimaria o dia a
                // toa — a fila enche durante o dia, pela sincronizacao do SGP.
                if (!await carne.reservarRodadaDoDia(firebaseDb)) {
                    console.log('⏭️ Carnê automático: a rodada de hoje já foi feita');
                    return;
                }

                let renovados = 0;
                for (const alvo of alvos) {
                    const titulos = await sgpSvc.listarTitulos(alvo.cpf);
                    if (!titulos) continue;
                    const r = await carne.gerarProximas(alvo.contrato, {
                        quantidade: carne.QUANTIDADE_PADRAO, simular: false, titulos,
                    });
                    if (r.criadas?.length) {
                        renovados++;
                        await firebaseDb.collection('log_bot').add({
                            numero: 'sistema', direcao: 'decisao', tipo: 'carne_renovado',
                            conteudo: JSON.stringify({
                                contrato: alvo.contrato, cliente_id: alvo.id,
                                competencias: r.criadas.map(c => c.competencia), iniciadoPor: 'automatico',
                            }).slice(0, 500),
                            criado_em: new Date().toISOString(),
                        });
                    }
                    // Erro num cliente para o lote: documento financeiro em serie,
                    // com falha no meio, nao continua tentando nos outros.
                    if (r.erros?.length) {
                        console.error(`⚠️ carne auto: parei no contrato ${alvo.contrato} — ${r.erros[0].erro}`);
                        break;
                    }
                }
                if (renovados) {
                    console.log(`📋 Carnê: ${renovados} cliente(s) renovado(s) automaticamente`);
                    if (sseService) sseService.notificar('clientes');
                }
            } catch (e) {
                console.error('⚠️ carne auto:', e.message);
            }
        };
        // Uma vez por dia basta: carne acaba em escala de mes, nao de minuto.
        trackedSetTimeout(rodarRenovacaoCarne, 10 * 60 * 1000);
        trackedSetInterval(rodarRenovacaoCarne, 24 * 60 * 60 * 1000);

        // ── Espelho diario do SGP (03:30 BRT), so leitura ──
        // Ancorado no Firestore: `rodarDoTimer` reserva o dia numa transacao, entao
        // deploy nao dispara rodada extra. Liga/desliga em `config/sgp_espelho`.
        const espelho = require('../services/sgpEspelho');
        const agendarEspelhoSgp = () => {
            const msAte = espelho.msAteProximaRodada();
            console.log(`🪞 Próximo espelho do SGP em ${Math.round(msAte / 60000)} minutos`);
            const id = setTimeout(async () => {
                try { await espelho.rodarDoTimer(firebaseDb, { dataPath: ctx.dataPath }); }
                catch (e) { console.error('⚠️ espelho SGP (timer):', e.message); }
                agendarEspelhoSgp();
            }, msAte);
            timersAtivos.push(id);
        };
        agendarEspelhoSgp();

        // ── Valores do cadastro proprio (04:00 BRT): desconto/isencao que comeca ou
        // acaba no mes leva o valor novo a lista de cobranca. Dia reservado no
        // Firestore (como o espelho); so roda com CADASTRO_PROPRIO_ENABLED.
        const valoresCadastro = require('../services/cadastro/recalcularValores');
        const agendarValoresCadastro = () => {
            const id = setTimeout(async () => {
                try { await valoresCadastro.rodarDoTimer(firebaseDb); }
                catch (e) { console.error('⚠️ valores do cadastro (timer):', e.message); }
                agendarValoresCadastro();
            }, valoresCadastro.msAteProximaRodada());
            timersAtivos.push(id);
        };
        agendarValoresCadastro();
        // Reajuste em lote parado (o servidor caiu no meio): alerta ao dono 3 min depois
        // do boot. Nunca retoma sozinho (revisao 2 do PR #81, item 10).
        timersAtivos.push(setTimeout(() => {
            if (!require('../services/cadastro/modelo').cadastroLigado()) return;
            require('../services/cadastro/reajuste').alertarParados(firebaseDb)
                .catch((e) => console.error('⚠️ reajuste parado (boot):', e.message));
        }, 3 * 60 * 1000));

        // ── Rede: online quase ao vivo + quedas (5 em 5 min) e sinal 2x/dia ──
        // So leitura no SGP. Nasce DESLIGADA (REDE_ONLINE_ENABLED). O aviso de
        // queda em massa no WhatsApp tem flag propria (REDE_ALERTA_ZAP_ENABLED).
        // Plano: .specs/planos/online-e-quedas.md
        const redeOnline = require('../services/redeOnline');
        if (redeOnline.habilitado()) {
            const redeSinal = require('../services/redeSinal');
            const coletor = redeOnline.iniciarColeta(firebaseDb, {
                enviarAdmins: redeOnline.criarEnvioAdmins({
                    // So ADMIN_PHONE; tecnicos so com REDE_ALERTA_TECNICOS_ZAP=true.
                    admins: redeOnline.destinosAlerta(ADMINISTRADORES),
                    getClient,
                    online: () => (typeof ctx.whatsappOnline === 'function' ? ctx.whatsappOnline() : Boolean(getClient())),
                }),
            });
            const rodarRede = () => coletor.rodada()
                .catch(e => console.error('⚠️ rede (timer):', e.message));
            trackedSetTimeout(rodarRede, redeOnline.PRIMEIRA_RODADA_MS);   // 2 min depois do boot
            trackedSetInterval(rodarRede, redeOnline.INTERVALO_MS);         // e a cada 5 min

            const agendarSinal = () => {
                // +5 s: o turno e decidido pela hora BRT de quando o timer dispara.
                const msAte = redeSinal.msAteProximoTurno() + 5000;
                const id = setTimeout(async () => {
                    try {
                        await redeSinal.coletarSinal(firebaseDb, {
                            obterMapa: async () => coletor.mapa() || await coletor.garantirMapa(),
                        });
                    } catch (e) { console.error('⚠️ sinal ONU (timer):', e.message); }
                    agendarSinal();
                }, msAte);
                timersAtivos.push(id);
            };
            agendarSinal();
            console.log(`📶 Rede: sessoes a cada 5 min, sinal as 11h e 23h (aviso WhatsApp ${redeOnline.alertaHabilitado() ? 'ligado' : 'desligado'})`);
        } else {
            console.log('📶 Rede: coleta desligada (REDE_ONLINE_ENABLED != true)');
        }
    } else {
        console.log('🔄 SGP: desligado (sem SGP_APP/SGP_TOKEN)');
    }

    // ── Vigia da central por ping (30 em 30 s) ──
    // Independe do SGP: pinga o NAS da central e avisa os admins (so ADMIN_PHONE)
    // quando ele para de responder. Nasce DESLIGADO (VIGIA_CENTRAL_ENABLED e
    // VIGIA_CENTRAL_ALVOS). Detalhes em services/vigiaCentral.js.
    const vigiaCentral = require('../services/vigiaCentral');
    if (vigiaCentral.habilitado()) {
        const vigia = vigiaCentral.iniciarVigia(firebaseDb, {
            enviarAdmins: require('../services/redeOnline').criarEnvioAdmins({
                admins: ADMINISTRADORES,
                getClient,
                online: () => (typeof ctx.whatsappOnline === 'function' ? ctx.whatsappOnline() : Boolean(getClient())),
            }),
        });
        const rodarVigia = () => vigia.rodada()
            .catch(e => console.error('⚠️ vigia central (timer):', e.message));
        trackedSetTimeout(rodarVigia, vigiaCentral.PRIMEIRA_RODADA_MS);   // 1 min depois do boot
        trackedSetInterval(rodarVigia, vigiaCentral.INTERVALO_MS);         // e a cada 30 s
        console.log(`📡 Vigia da central: ${vigiaCentral.alvosDoEnv().length} alvo(s), ping a cada 30 s`);
    } else {
        console.log('📡 Vigia da central: desligado (VIGIA_CENTRAL_ENABLED != true ou sem VIGIA_CENTRAL_ALVOS)');
    }

    // ── Conciliacao dos carnes Efi a cada 15 min ──
    // Sem webhook na v1: perguntar a Efi quem pagou e o que da a baixa sozinha.
    // Desligada com EFI_ENABLED != true. Depois de cada rodada confere se ela
    // nao esta parada (parcela vencida sem conferencia ha mais de 2 h).
    const efi = require('../services/efi');
    const conciliacaoEfi = require('../services/efi/conciliacao');
    if (efi.habilitada()) {
        const rodarConciliacao = async () => {
            try {
                const r = await conciliacaoEfi.conciliar(firebaseDb);
                if (r?.aplicadas > 0 && sseService) sseService.notificar('clientes');
            } catch (e) { console.error('⚠️ conciliacao Efi (timer):', e.message); }
            await conciliacaoEfi.verificarParada(firebaseDb)
                .catch(e => console.error('⚠️ conciliacao Efi (parada):', e.message));
        };
        trackedSetTimeout(rodarConciliacao, 2 * 60 * 1000);       // 2 min depois do boot
        trackedSetInterval(rodarConciliacao, 15 * 60 * 1000);     // e a cada 15 min
        console.log('💳 Efi: conciliacao dos carnes a cada 15 min');
    }

    // ── Aviso de pendentes 2x/dia (10h e 17h BRT) — so informa, nao cobra ──
    const HORARIOS_AVISO = [10, 17]; // horas BRT
    let cobrancaRodando = false;
    async function rodarCobrancas() {
        // Conciliacao Efi primeiro: quem pagou o carne na Efi nao pode ser
        // cobrado. Falhou, segue cobrando como quando o sync do SGP falha.
        let pularCarneEfi = false;
        if (efi.habilitada()) {
            const r = await conciliacaoEfi.conciliar(firebaseDb)
                .catch(e => { console.error('⚠️ conciliacao Efi (pre-disparo):', e.message); return null; });
            // Sem conciliacao confirmada, cliente com carne Efi pode ja ter
            // pago: fica fora desta rodada so (a proxima concilia de novo).
            pularCarneEfi = conciliacaoEfi.conciliacaoNaoConfirmou(r);
            if (pularCarneEfi) console.warn('⚠️ Efi: conciliacao pre-disparo nao confirmou — clientes com carne Efi ficam fora desta rodada de cobranca');
        }
        // Passada no SGP ANTES de avisar/cobrar: quem pagou de manha nao pode
        // receber cobranca as 10h. O lock do proprio servico faz esperar a
        // rodada periodica, se houver uma em curso.
        if (sgpAtivo()) {
            await sgpSync.sincronizarBaixas(firebaseDb)
                .catch(e => console.error('⚠️ SGP sync (pre-disparo):', e.message));
        }
        await verificarCobrancasAutomaticas(
            getClient(), firebaseDb, ADMINISTRADORES,
            ctx.situacaoRede, ctx.previsaoRetorno, redeNormal,
            { pularCarneEfi }
        );
    }
    function agendarAvisoPendentes() {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        let proximoDisparo = null;
        for (const h of HORARIOS_AVISO) {
            const candidato = new Date(agoraBR);
            candidato.setUTCHours(h, 0, 0, 0);
            if (candidato > agoraBR) { proximoDisparo = candidato; break; }
        }
        if (!proximoDisparo) {
            proximoDisparo = new Date(agoraBR);
            proximoDisparo.setUTCDate(proximoDisparo.getUTCDate() + 1);
            proximoDisparo.setUTCHours(HORARIOS_AVISO[0], 0, 0, 0);
        }
        const msAte = proximoDisparo.getTime() - agoraBR.getTime();
        console.log(`📋 Próximo aviso de pendentes em ${Math.round(msAte / 60000)} minutos`);
        const id = setTimeout(async () => {
            if (cobrancaRodando) {
                console.log('⏭️ Aviso já em execução — pulando');
            } else {
                cobrancaRodando = true;
                try { await rodarCobrancas(); }
                catch (e) { console.error(e); }
                finally { cobrancaRodando = false; }
            }
            agendarAvisoPendentes();
        }, msAte);
        timersAtivos.push(id);
    }
    agendarAvisoPendentes();

    // ── Limpeza de logs antigos (1 mês) ──
    async function limparLogsAntigos() {
        try {
            const mesAtras = new Date(); mesAtras.setMonth(mesAtras.getMonth() - 1);
            const colecoes = ['log_bot', 'log_cobrancas', 'log_comprovantes', 'log_atendimentos', 'log_conexao'];
            for (const colecao of colecoes) {
                const snapshot = await firebaseDb.collection(colecao)
                    .where('criado_em', '<', mesAtras.toISOString()).get();
                if (snapshot.size === 0) continue;
                const batch = firebaseDb.batch();
                snapshot.docs.forEach(doc => batch.delete(doc.ref));
                await batch.commit();
                console.log(`   🗑️ ${snapshot.size} registros antigos de ${colecao}`);
            }
            // Limpeza de historico_conversa (90 dias)
            try {
                const noventaDiasAtras = new Date();
                noventaDiasAtras.setDate(noventaDiasAtras.getDate() - 90);
                const snapConversa = await firebaseDb.collection('historico_conversa')
                    .where('timestamp', '<', noventaDiasAtras.toISOString())
                    .limit(500)
                    .get();
                if (snapConversa.size > 0) {
                    const batch = firebaseDb.batch();
                    snapConversa.docs.forEach(doc => batch.delete(doc.ref));
                    await batch.commit();
                    console.log(`   🗑️ ${snapConversa.size} registros antigos de historico_conversa`);
                }
            } catch (e) {
                console.error('Erro limpeza historico_conversa:', e);
            }

            // Retencao das conversas (180 dias) — mensagem E arquivo de midia
            // juntos. Ate 06/09/2026 esta rotina limpava so a colecao MORTA
            // `historico_conversa` (0 documentos) enquanto `mensagens` crescia
            // sem teto nenhum.
            await limpezaConversas.rodarLimpezaDiaria(firebaseDb)
                .catch(e => console.error('⚠️ retencao de conversas:', e.message));

            // Retencao da coleta de rede: eventos 180 d, serie 90 d, sinal 365 d.
            // Roda mesmo com a coleta desligada (o que ja foi gravado envelhece).
            await require('../services/redeOnline').limparRetencao(firebaseDb)
                .catch(e => console.error('⚠️ retencao da rede:', e.message));
        } catch (error) { console.error('Erro na limpeza:', error); }
    }
    trackedSetInterval(() => { if (new Date().getHours() === 3) limparLogsAntigos(); }, 60 * 60 * 1000);

    // ── Auditoria: copia do dia anterior em JSONL, com hash encadeado ──
    // Fora do banco, junto do backup do espelho (<DATA_PATH>/auditoria). Checa a
    // cada 20 min e exporta uma vez por dia a partir das 03:40 BRT. Plano
    // acesso-e-auditoria, decisao 10.
    let auditoriaExportada = null;
    const exportarAuditoria = async () => {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const minutos = agoraBR.getUTCHours() * 60 + agoraBR.getUTCMinutes();
        const ontem = new Date(agoraBR.getTime() - 86400000).toISOString().slice(0, 10);
        if (minutos < 3 * 60 + 40 || auditoriaExportada === ontem) return;
        auditoriaExportada = ontem;
        try {
            const auditoriaService = require('../services/auditoria');
            if (!auditoriaService.ativa()) return;
            const r = await auditoriaService.exportarDia(firebaseDb, ontem, require('path').join(ctx.dataPath || '/data', 'auditoria'));
            console.log(`🧾 Auditoria de ${ontem} exportada: ${r.registros} registros (sha256 ${r.sha256.slice(0, 12)}…)`);
        } catch (e) {
            auditoriaExportada = null;
            console.error('⚠️ exportar auditoria:', e.message);
        }
    };
    trackedSetInterval(exportarAuditoria, 20 * 60 * 1000);

    // ── Reconciliador de midia orfa (semanal) ──
    // Arquivo gravado no disco cujo documento no Firestore nunca chegou (falha
    // entre as duas escritas) ocuparia espaco pra sempre. A agenda de verdade
    // mora no Firestore — este timer so bate na porta.
    const tentarReconciliar = () => limpezaConversas.rodarReconciliacao(firebaseDb)
        .catch(e => console.error('⚠️ reconciliador de midia:', e.message));
    trackedSetTimeout(tentarReconciliar, 30 * 60 * 1000);
    trackedSetInterval(tentarReconciliar, 24 * 60 * 60 * 1000);

    // Aqui rodava a checagem semanal do pin de build do WhatsApp Web
    // (WA_WEB_VERSION). Saiu em 04/09/2026 com o whatsapp-web.js: o pin existia
    // pro webVersionCache do Chrome embarcado, e o Baileys nao tem navegador.

    // ── Versao do Baileys: producao entrou num release candidate ──
    // Em 04/09/2026 o motor foi pro 7.0.0-rc14 porque a 6.7.24 era pre-LID e
    // entregava mensagem indecifravel. Nao havia 7.0.0 estavel, e nenhuma rotina
    // avisava quando saisse. Mesma disciplina do pin de build: notifica SO quando
    // ha o que fazer (saiu estavel, saiu versao nova, ou a instalada sumiu do
    // npm e o proximo `docker build` do deploy vai quebrar). "Segue no RC" fica
    // no log.
    async function checarVersaoBaileys() {
        try {
            const r = await checarBaileys();
            const linha = resumirBaileys(r);
            console.log(`🔎 Baileys: ${linha}`);
            if (r.acao) {
                await alertaService.notificar('versao_baileys', linha, {
                    instalada: r.instalada,
                    latest: r.latest,
                    legacy: r.legacy,
                    sumiu_do_npm: r.instaladaSumiuDoNpm,
                });
            }
        } catch (e) {
            console.error('⚠️ Erro na checagem da versao do Baileys:', e.message);
        }
    }
    // Primeira passada 10min depois de subir, pra nao competir com a conexao.
    trackedSetTimeout(checarVersaoBaileys, 10 * 60 * 1000);
    trackedSetInterval(checarVersaoBaileys, 7 * 24 * 60 * 60 * 1000);

    // ── Promessas do dia (notifica admins às 08:00 BRT) ──
    async function verificarPromessasDoDia() {
        // Vence as promessas ANTES de listar as de hoje. Ate esta tarefa nada no
        // sistema chamava `verificarPromessasVencidas` sozinho — ela so rodava se
        // o painel batesse em POST /api/promessas/verificar, entao promessa
        // quebrada ficava 'pendente' por tempo indeterminado e o cliente,
        // congelado em status 'promessa', fora de qualquer cobranca.
        let vencidasAgora = 0;
        try {
            vencidasAgora = (await verificarPromessasVencidas?.()) || 0;
        } catch (e) { console.error('Erro ao vencer promessas no timer das 08h:', e.message); }

        try {
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            const hoje = agoraBR.toISOString().split('T')[0];
            const snapshot = await firebaseDb.collection('promessas')
                .where('data_promessa', '==', hoje).where('status', '==', 'pendente').get();
            if (snapshot.empty && !vencidasAgora) return;

            let mensagem = '';
            if (!snapshot.empty) {
                mensagem += `🤝 *PROMESSAS DE HOJE (${hoje})*\n\n`;
                snapshot.docs.forEach((doc, i) => { const p = doc.data(); mensagem += `${i+1}. ${p.nome || 'sem nome'}\n`; });
            }
            if (vencidasAgora) {
                if (mensagem) mensagem += `\n`;
                mensagem += `⏰ *${vencidasAgora} promessa(s) venceram* — veja a aba Vencidas no painel pra avisar quem quebrou o combinado.`;
            }

            for (const adm of ADMINISTRADORES) await comTimeout(getClient().sendMessage(adm, mensagem), 30000, 'promessas-do-dia').catch(() => {});
            console.log(`🔔 Notificação de promessas: ${snapshot.size} de hoje, ${vencidasAgora} vencida(s)`);
        } catch (error) { console.error('Erro promessas:', error); }
    }
    function agendarPromessasDoDia() {
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const proximoDisparo = new Date(agoraBR);
        proximoDisparo.setUTCHours(8, 0, 0, 0);
        if (proximoDisparo <= agoraBR) {
            proximoDisparo.setUTCDate(proximoDisparo.getUTCDate() + 1);
        }
        const msAte = proximoDisparo.getTime() - agoraBR.getTime();
        console.log(`🔔 Próxima verificação de promessas em ${Math.round(msAte / 60000)} minutos`);
        const id = setTimeout(async () => {
            await verificarPromessasDoDia();
            agendarPromessasDoDia();
        }, msAte);
        timersAtivos.push(id);
    }
    agendarPromessasDoDia();

    // ── Bloqueio de verdade (fatia 1): pagou libera, promessa vencida rebloqueia ──
    // A cada 15 min (so a colecao `bloqueios`, poucos docs) e uma rodada certa as
    // 09:00:30 BRT. O rebloqueio so acontece a partir das 09h do dia seguinte ao
    // prazo; a rodada de 15 min cobre restart. Desligado = nao faz nada
    // (BLOQUEIO_REAL_ENABLED). A rotina e idempotente (transacao no doc).
    const bloqueio = require('../services/bloqueioService');
    let bloqueioRodando = false;
    async function rodarBloqueio() {
        if (bloqueioRodando) return;
        bloqueioRodando = true;
        try {
            const r = await bloqueio.rodarRotina(firebaseDb);
            if ((r?.liberados?.length || r?.rebloqueados?.length) && sseService) sseService.notificar('clientes');
        } catch (e) { console.error('⚠️ bloqueio (timer):', e.message); }
        finally { bloqueioRodando = false; }
    }
    function agendarBloqueio9h() {
        const id = setTimeout(async () => { await rodarBloqueio(); agendarBloqueio9h(); }, bloqueio.msAteProximas9h());
        timersAtivos.push(id);
    }
    trackedSetTimeout(rodarBloqueio, 4 * 60 * 1000);
    trackedSetInterval(rodarBloqueio, 15 * 60 * 1000);
    agendarBloqueio9h();

    // ── Relatorio semanal das acoes de rede (segunda, 08:00 BRT) ──
    // Fase D5 do plano acoes-do-tecnico: dono recebe todos os POPs; socio de POP
    // so com RELATORIO_SOCIOS_ZAP=true (08/12/2026). Semana reservada no Firestore.
    // A semana so e marcada depois que o dono recebeu: falhou (WhatsApp fora) =
    // nova tentativa em 1 h; no boot, a semana vencida e nao marcada sai em 5 min.
    const relatorioRede = require('../services/relatorioRedeSemanal');
    const avisoDono = require('../services/avisoDono');
    async function tentarRelatorioRede() {
        try {
            const r = await relatorioRede.rodar(firebaseDb, { enviar: avisoDono.enviar });
            if (r?.pendente) trackedSetTimeout(tentarRelatorioRede, 60 * 60 * 1000);
        } catch (e) {
            console.error('⚠️ relatorio semanal de rede:', e.message);
            trackedSetTimeout(tentarRelatorioRede, 60 * 60 * 1000);
        }
    }
    function agendarRelatorioRede() {
        const id = setTimeout(async () => {
            await tentarRelatorioRede();
            agendarRelatorioRede();
        }, relatorioRede.msAteProximaSegunda8h());
        timersAtivos.push(id);
    }
    trackedSetTimeout(tentarRelatorioRede, 5 * 60 * 1000);
    agendarRelatorioRede();
}

module.exports = iniciarTimers;
