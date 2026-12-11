require('dotenv').config();
const { criarNovoClient } = require('./services/whatsappEngine');
const atendimentoService = require('./services/atendimentoService');
const iaWhatsappModulo = require('./services/iaWhatsapp');
const filaMidia = require('./services/filaMidia');
const QRCode = require('qrcode');
const express = require('express');
const path = require('path');
const fs = require('fs');

// ── Ruido do libsignal ────────────────────────────────
// A libsignal (dependencia do Baileys) despeja o SessionEntry inteiro no
// console via console.info/console.warn, e o objeto inclui privKey e rootKey
// em texto claro. Em 04/09/2026 isso rendeu 1872 linhas de log num dia, das
// quais ~5 eventos eram do nosso sistema: log inutilizavel pra diagnostico e
// material de chave legivel por quem tiver `docker logs`.
//
// O filtro e deliberadamente estreito: so intercepta as chamadas que passam o
// objeto de sessao, e troca por uma linha sem o objeto. Erro de verdade
// (console.error: "Session error", "Failed to decrypt message") NAO e tocado —
// foi exatamente ele que permitiu diagnosticar o bug do enderecamento LID.
const RUIDO_SESSAO = [
    'Closing session:',
    'Opening session:',
    'Removing old closed session:',
    'Migrating session to:',
    'Session already closed',
];
const semObjetoDeSessao = (original) => (...args) => {
    const primeiro = typeof args[0] === 'string' ? args[0] : '';
    const prefixo = RUIDO_SESSAO.find(p => primeiro.startsWith(p));
    if (prefixo) return original(`🔑 libsignal: ${prefixo} (objeto de sessao omitido — contem chave privada)`);
    return original(...args);
};
console.info = semObjetoDeSessao(console.info.bind(console));
console.warn = semObjetoDeSessao(console.warn.bind(console));

process.on('unhandledRejection', (reason) => {
    console.error('⚠️ UnhandledRejection capturado:', reason);

    // Aqui existia um ramo que reagia a erro de protocolo do Puppeteer
    // ("Execution context was destroyed", "Target closed") forcando reinit. Saiu
    // com o whatsapp-web.js em 04/09/2026: sem Chrome embarcado esses erros nao
    // acontecem, e o watchdog do loop de 30s cobre a reconexao do Baileys.
});

// ── Serviços ──────────────────────────────────────────
const { dispararCobrancaReal }          = require('./services/cobrancaService');
const { verificarCobrancasAutomaticas } = require('./services/adminService');
const sseService                        = require('./services/sseService');
const alertaService                     = require('./services/alertaService');
const { criarDiagnostico }              = require('./services/whatsappEngine/diagnosticoConexao');
const { criarResetSessao }              = require('./services/resetSessaoWhatsapp');
const { comTimeout }                    = require('./services/whatsappService');

// ── Banco ─────────────────────────────────────────────
const { db: firebaseDb } = require('./config/firebase');
const banco = require('./database/funcoes-firebase');
const agendamentosDb         = require('./database/agendamentos-firebase')(firebaseDb);
const instalacoesAgendadasDb = require('./database/instalacoes-agendadas-firebase')(firebaseDb);
agendamentosDb.inicializarTabela();
instalacoesAgendadasDb.criarTabela();

// ── Middleware ────────────────────────────────────────
const iniciarTimers = require('./middleware/timers');

// =====================================================
// CONFIGURAÇÕES
// =====================================================
const DATA_PATH = (() => {
    if (process.env.RAILWAY) {
        const railwayPath = '/app/data';
        if (!fs.existsSync(railwayPath)) fs.mkdirSync(railwayPath, { recursive: true });
        return railwayPath;
    }
    if (process.env.RENDER) {
        const renderPath = '/tmp/data';
        if (!fs.existsSync(renderPath)) fs.mkdirSync(renderPath, { recursive: true });
        return renderPath;
    }
    return '/data';
})();
console.log(`📁 Dados persistentes em: ${DATA_PATH}`);
if (!fs.existsSync(DATA_PATH)) fs.mkdirSync(DATA_PATH, { recursive: true });

const P = "🤖 *Assistente JMENET*\n\n";

const toWpp = (n) => {
    const cleaned = n.replace(/\D/g, '');
    return (cleaned.startsWith('55') ? cleaned : '55' + cleaned) + '@c.us';
};
const parseNumbers = (env, fallback) =>
    (process.env[env] || fallback).split(',').map(s => s.trim()).filter(Boolean).map(toWpp);

const ADMINISTRADORES = parseNumbers('ADMIN_PHONE', '');

let botAtivo             = true;
let situacaoRede         = 'normal';
let previsaoRetorno      = 'sem previsão';
let motivoRede           = '';
let horarioFuncionamento = { inicio: 8, fim: 20, ativo: true };
let horarioCobranca      = { inicio: 8, fim: 17 };
let botIniciadoEm        = null;
let ultimoQR             = null;
let ultimoQRts           = null;

// =====================================================
// WHATSAPP CLIENT
// =====================================================
// Motor único desde 04/09/2026: Baileys (services/whatsappEngine). O
// whatsapp-web.js saiu do projeto junto com o Chrome embarcado.
let client;
let reinitEmAndamento = false;
let reinitEmAndamentoDesde = null;
// Por que o WhatsApp esta fora e ha quanto tempo (alimenta /api/status e o alerta).
const diagnostico = criarDiagnostico();

// =====================================================
// EXPRESS
// =====================================================
const app = express();

// Proxy, CORS, rate limit, body parser e porta de auth: ver config/httpApp.js.
const requireAuth = require('./middleware/auth');
// O segredo que assina o JWT deixou de ser a senha do painel; agora vem do
// JWT_SECRET ou de um valor de 256 bits sorteado no primeiro boot e guardado em
// config/jwt_secret. Isto aqui e o unico lugar que dispara a carga.
requireAuth.carregarSegredo(firebaseDb);
const { configurarHttp, tratarErros } = require('./config/httpApp');
configurarHttp(app, { db: firebaseDb });
// Aviso de acesso (entrada de emergencia, pedido de permissao) no WhatsApp do
// ADMIN_PHONE, com comTimeout. `client` e recriado na reconexao: le na hora.
require('./services/avisoDono').configurar({ getClient: () => client, administradores: ADMINISTRADORES });

// =====================================================
// ROTAS PÚBLICAS
// =====================================================
// A rota GET /qr saiu em 04/09/2026, junto com a ADMIN_API_KEY. Ela servia o QR
// de pareamento pra quem apresentasse a chave na QUERY STRING — e query string
// entra no log de acesso do proxy, no historico do navegador e no Referer. Pior:
// a chave nao valia so pro QR, ela era aceita no header x-api-key em TODA a API,
// entao quem lesse aquele log ganhava a base de clientes E a conta de WhatsApp
// da empresa. O caminho que ficou e o /api/whatsapp/qr, logo abaixo.

// QR em JSON, protegido pelo requireAuth (nao esta na lista publica acima).
// Devolve data URL porque uma <img src> nao manda header Authorization: enquanto
// o painel dependia de <img src="/qr?k=CHAVE">, ele precisava carregar a chave de
// admin no bundle, e quem abrisse a pagina a lia no JavaScript. O painel busca
// aqui com o Bearer e desenha a imagem a partir do data URL.
app.get('/api/whatsapp/qr', async (req, res) => {
    if (!ultimoQR) return res.status(404).json({ erro: 'Nenhum QR Code disponível' });
    try {
        res.json({
            dataUrl: await QRCode.toDataURL(ultimoQR, { margin: 1 }),
            geradoEm: ultimoQRts,
        });
    } catch (e) {
        res.status(500).json({ erro: 'Erro ao gerar QR' });
    }
});

app.get('/api/status-stream', (req, res) => sseService.handleConnection(req, res));

app.get('/api/status', (req, res) => {
    res.json({
        botAtivo, online: !!botIniciadoEm, iniciadoEm: botIniciadoEm,
        situacaoRede, previsaoRetorno,
        // So campos novos: motivo da ultima desconexao e ha quanto tempo esta fora.
        ...diagnostico.camposStatus({ online: !!botIniciadoEm, desde: alertaService.estado().offlineDesde }),
    });
});

// =====================================================
// CONTEXTO PARA ROTAS
// =====================================================
// IA assistente no WhatsApp: instancia unica; o envio usa o `client` vigente (ele
// e recriado na reconexao). Desligada ate IA_WHATSAPP_ENABLED=true.
// Ferramentas de leitura da IA: UMA instancia para o WhatsApp e o painel, para um
// cache so do indice de clientes. Criar nao faz IO (o indice monta na 1a consulta).
const iaFerramentas = require('./services/iaWhatsapp/ferramentas').criarFerramentas({
    db: firebaseDb, sgp: require('./services/sgpService'), olt: require('./services/oltHuawei'),
});
// Acoes da IA com confirmacao (issue #20): UMA instancia para o WhatsApp e o painel.
// Desligada ate IA_ACOES_ENABLED=true. A execucao chama a propria API em 127.0.0.1
// (a rota do botao, com a porta de permissao e a auditoria de sempre).
const iaAcoesModulo = require('./services/iaWhatsapp/acoes');
const iaAcoes = iaAcoesModulo.criarAcoes({
    db: firebaseDb,
    executor: require('./services/iaWhatsapp/executorAcoes').criarExecutor({
        db: firebaseDb, baseUrl: () => `http://127.0.0.1:${process.env.PORT || 3001}`,
    }),
    resolverClienteSgp: iaFerramentas.resolverCliente,
    alertar: (evento, texto) => alertaService.notificar(evento, texto),
});
// Primeira vez com a flag ligada: guarda a data (alerta ao dono na 1a semana).
if (iaAcoesModulo.habilitadas()) iaAcoes.ligadaEm().catch(e => console.error('⚠️ IA acoes (ligada_em):', e.message));
const iaWhatsapp = iaWhatsappModulo.criarIaWhatsapp({
    db: firebaseDb,
    ferramentas: iaFerramentas,
    acoes: iaAcoes,
    enviar: (jid, texto) => comTimeout(client.sendMessage(jid, texto, { linkPreview: false }), 30000, `ia sendMessage ${jid}`),
    alertar: (evento, texto) => alertaService.notificar(evento, texto),
});

const ctxRotas = {
    db: firebaseDb, dataPath: DATA_PATH, banco, ADMINISTRADORES, iaFerramentas, iaAcoes,
    dbRelatorio: banco.dbRelatorio, dbListarChamados: banco.dbListarChamados,
    dbAtualizarChamado: banco.dbAtualizarChamado,
    dbSalvarAtendimentoHumano: banco.dbSalvarAtendimentoHumano,
    dbRemoverAtendimentoHumano: banco.dbRemoverAtendimentoHumano,
    get botAtivo() { return botAtivo; }, set botAtivo(v) { botAtivo = v; },
    get botIniciadoEm() { return botIniciadoEm; }, set botIniciadoEm(v) { botIniciadoEm = v; },
    get ultimoQRts() { return ultimoQRts; },
    get situacaoRede() { return situacaoRede; }, set situacaoRede(v) { situacaoRede = v; },
    get previsaoRetorno() { return previsaoRetorno; }, set previsaoRetorno(v) { previsaoRetorno = v; },
    get motivoRede() { return motivoRede; }, set motivoRede(v) { motivoRede = v; },
    get client() { return client; },
    reiniciarWhatsApp: () => inicializarWhatsApp(),
    resetarSessaoWhatsApp: (quem) => resetSessao.resetar(quem),
    diagnosticoConexao: diagnostico,
    horarioFuncionamento, horarioCobranca,
    // O interruptor do painel (config/bot_ativo) era decorativo: nenhum caminho de
    // cobranca consultava ele, entao desligar no painel dava falsa sensacao de freio.
    // O gate mora aqui, no unico ponto por onde passa disparo em LOTE, pra que
    // nenhum chamador futuro consiga furar em silencio. Acao individual e explicita
    // do admin (cobrar-individual, boas-vindas) segue livre de proposito — o freio
    // existe pra impedir envio em massa, nao pra travar um clique deliberado.
    dispararCobrancaReal: dispararEmLote,
    verificarCobrancasAutomaticas, sseService,
    obterAgendaDia: (d, m, a) => agendamentosDb.obterAgendaDia?.(d, m, a) ?? [],
    executarMigracao: () => ({}),
    fs, path,
    isentarMesEntrada: async (cid, dv) => {
        try {
            const hoje = new Date();
            const mr = `${String(hoje.getMonth()+1).padStart(2,'0')}-${hoje.getFullYear()}`;
            await firebaseDb.collection('clientes').doc(cid)
                .collection('historico_pagamentos').doc(mr).set({
                    referencia: mr.replace('-', '/'), status: 'isento',
                    forma_pagamento: 'Mês de instalação', pago_em: new Date().toISOString(),
                    data_vencimento: parseInt(dv) || 10 });
        } catch(e) { console.error('Erro ao isentar mês de entrada:', e); }
    },
    // Marca como `vencida` toda promessa pendente cuja data ja passou. NAO mexe
    // no status de cliente nenhum, e isso e proposital:
    //
    //   Antes, bastando UMA promessa vencer, este codigo pegava TODOS os
    //   clientes com status 'promessa' e jogava pra 'pendente' — inclusive quem
    //   prometeu pra semana que vem. Esse cliente voltava a ser cobrado pelo
    //   robo no mesmo dia, com a promessa dele ainda valendo. Quem devolve o
    //   cliente pra 'pendente' agora e o clique em "Avisar" no painel, um
    //   cliente por vez, e so o cliente daquela promessa.
    //
    // A promessa vencida fica esperando o dono decidir: avisar, dar como paga,
    // ou cancelar. Ate la o cliente segue em 'promessa' e fora do disparo
    // automatico — de proposito, pra ele nunca levar a automatica e o aviso
    // manual no mesmo dia.
    verificarPromessasVencidas: async () => {
        try {
            const { estaVencida, hojeBRT } = require('./services/promessaService');
            const hoje = hojeBRT();
            const TETO = 500;
            // `data_promessa` existe em tres formatos no banco, entao nao da pra
            // filtrar por data no Firestore — o filtro e por status, e a
            // comparacao de data roda aqui, com a normalizacao canonica.
            // Sem `orderBy`: um `where` sozinho nao precisa de indice composto
            // (o indice de `promessas` que existe e status + criado_em DESC, e
            // DESC aqui cortaria justamente as promessas mais velhas no teto).
            // A ordem implicita por __name__ ja e deterministica.
            const snap = await firebaseDb.collection('promessas')
                .where('status','==','pendente')
                .limit(TETO)
                .get();

            if (snap.size === TETO) {
                console.warn(`⚠️ verificarPromessasVencidas leu o teto de ${TETO} promessas pendentes — pode haver fila invisivel. Paginar se isso se repetir.`);
            }

            const aVencer = snap.docs.filter(doc => estaVencida(doc.data(), hoje));
            const semData = snap.docs.filter(doc => !doc.data().data_promessa);
            if (semData.length) {
                console.warn(`⚠️ ${semData.length} promessa(s) pendente(s) sem data_promessa legivel — nunca vao vencer sozinhas.`);
            }
            if (aVencer.length === 0) return 0;

            const batch = firebaseDb.batch();
            aVencer.forEach(doc => batch.update(doc.ref, { status: 'vencida', vencida_em: new Date().toISOString() }));
            await batch.commit();

            console.log(`🤝 ${aVencer.length} promessa(s) vencida(s) marcadas.`);
            sseService.notificar('promessas');
            return aVencer.length;
        } catch(e) { console.error('Erro verificarPromessasVencidas:', e); return 0; }
    },
};

sseService.init(ctxRotas);
require('./routes/index')(app, ctxRotas);
tratarErros(app);

// Disparo em LOTE com o freio do painel. Toda passagem de cobranca em massa
// tem que vir por aqui — inclusive a referencia entregue aos timers, que antes
// ia crua e teria furado o gate no dia em que algum timer resolvesse usar ela.
function dispararEmLote(data, tipo, forcar) {
    if (!botAtivo) throw new Error('Bot desligado no painel — disparo em lote bloqueado');
    return dispararCobrancaReal(client, firebaseDb, data, tipo, null, ADMINISTRADORES, forcar);
}

// =====================================================
// TIMERS EM BACKGROUND
// =====================================================
function inicializarTimers() {
    iniciarTimers(client, firebaseDb, ADMINISTRADORES, {
        dataPath: DATA_PATH,
        dispararCobrancaReal: dispararEmLote, verificarCobrancasAutomaticas,
        get client()          { return client; },
        get situacaoRede()    { return situacaoRede; },
        get previsaoRetorno() { return previsaoRetorno; },
        redeNormal: () => situacaoRede === 'normal',
        // WhatsApp conectado agora? (aviso de queda em massa pula se nao estiver)
        whatsappOnline: () => Boolean(botIniciadoEm),
        banco, sseService,
        // O timer das 08h precisa vencer as promessas antes de listar as do dia.
        // Sem isso nada no sistema chama esta funcao sozinho: ela so rodava
        // quando o painel batia em POST /api/promessas/verificar.
        verificarPromessasVencidas: ctxRotas.verificarPromessasVencidas,
    });
}

// =====================================================
// INICIALIZAÇÃO DO WHATSAPP
// =====================================================
async function inicializarWhatsApp(tentativa = 1) {
    if (reinitEmAndamento && tentativa === 1) {
        console.log('⏭️ Reinicialização já em andamento — ignorando chamada duplicada');
        return;
    }
    reinitEmAndamento = true;
    reinitEmAndamentoDesde = Date.now();
    console.log(`🔄 Tentativa ${tentativa}...`);

    // Mata listeners e destrói o client antigo ANTES de criar o novo — senão o
    // 'disconnected' do antigo dispara depois e reinicializa em paralelo,
    // gerando dois sockets concorrentes sobre o mesmo authState. No Baileys isso
    // e pior que no wwebjs: dois sockets avancam o ratchet do libsignal e
    // corrompem a sessao.
    if (client) {
        try { client.removeAllListeners(); } catch (_) {}
        try { await client.destroy(); } catch (_) {}
    }

    client = criarNovoClient();
    const meuClient = client;

    client.on('qr', (qr) => {
        // QR emitido = o WhatsApp aceitou o handshake (nao e mais recusa de versao).
        diagnostico.registrarHandshakeAceito();
        ultimoQR = qr;
        ultimoQRts = Date.now();
        console.log('📱 QR Code gerado. Acesse /qr');
        sseService.broadcast();
    });

    // Mensagem RECEBIDA vira caixa de entrada — e so isso. Nao ha resposta
    // automatica em lugar nenhum: quem responde e o dono, pelo painel. O
    // atendimento automatico saiu do projeto de proposito e nao volta aqui.
    client.on('mensagem', (msg) => {
        // IA assistente (so leitura, so admin, nasce desligada). Aditiva: roda ao
        // lado da gravacao do atendimento, que continua abaixo sem mudar. `tratar`
        // nunca rejeita; o catch aqui e cinto e suspensorio (rejeicao solta derruba
        // o processo no Node 22).
        if (iaWhatsappModulo.habilitada()) {
            iaWhatsapp.tratar(msg).catch(e => console.error('⚠️ IA:', e.message));
        }

        atendimentoService.registrarRecebida(ctxRotas, msg)
            .then((r) => {
                // Anexo (imagem/audio) so entra na fila DEPOIS que a mensagem
                // ja existe: a conversa aparece na hora e o arquivo chega
                // quando chegar. Download que falha deixa a mensagem viva como
                // etiqueta — anexo nunca custa a fala do cliente.
                if (!r || !msg.midia) return;
                // Mensagem reentregue que JA tem o arquivo nao volta pra fila.
                // Mas reentrega cujo anexo nunca chegou (o container caiu entre
                // gravar a mensagem e a fila baixar) precisa da segunda chance:
                // a fila vive em memoria e nao sobrevive a reinicio.
                if (r.duplicada && r.temMidia) return;
                filaMidia.enfileirar({
                    abrirStream: msg.midia.abrirStream,
                    mimetype: msg.midia.mimetype,
                    numero: r.numero,
                    wa_id: msg.id || null,
                    anexar: (registro) => atendimentoService.anexarMidia(ctxRotas, r.numero, r.mensagemId, registro),
                });
            })
            .catch(e => console.error('⚠️ atendimento:', e.message));
    });

    // Mensagem que o DONO mandou direto pelo celular (mesmo numero do bot). So
    // grava no historico da conversa; nunca dispara nada.
    client.on('mensagem_propria', (msg) => {
        atendimentoService.registrarEnviadaDoCelular(ctxRotas, msg)
            .catch(e => console.error('⚠️ atendimento (celular):', e.message));
    });

    client.on('remote_session_saved', () => {
        console.log('💾 remote_session_saved — sessão sincronizada com Storage');
    });

    client.on('ready', async () => {
        console.log('✅ WhatsApp conectado!');
        reinitEmAndamento = false;
        reinitEmAndamentoDesde = null;

        // Numero que so dispara e some nunca aparece online — comportamento que
        // nenhuma pessoa tem. Marcar presenca custa uma chamada e aproxima o
        // perfil do bot ao de um atendente de verdade.
        client.sendPresenceAvailable().catch(() => {});
        inicializarTimers();
        botIniciadoEm = Date.now();
        diagnostico.registrarConectado();
        alertaService.reportarEstado(true, '', 'ready').catch(e => console.error('⚠️ alertaService:', e.message));

        try {
            const [cfgBot, cfgRede, cfgPrevisao, cfgMotivo, cfgHorario, cfgCobranca] = await Promise.all([
                firebaseDb.collection('config').doc('bot_ativo').get(),
                firebaseDb.collection('config').doc('situacao_rede').get(),
                firebaseDb.collection('config').doc('previsao_retorno').get(),
                firebaseDb.collection('config').doc('motivo_rede').get(),
                firebaseDb.collection('config').doc('horario_atendente').get(),
                firebaseDb.collection('config').doc('horario_cobranca').get(),
            ]);
            if (cfgBot.exists)      botAtivo        = cfgBot.data().valor ?? true;
            if (cfgRede.exists)     situacaoRede    = cfgRede.data().valor ?? 'normal';
            if (cfgPrevisao.exists) previsaoRetorno = cfgPrevisao.data().valor ?? 'sem previsão';
            if (cfgMotivo.exists)   motivoRede      = cfgMotivo.data().valor ?? '';
            if (cfgHorario.exists)  Object.assign(horarioFuncionamento, cfgHorario.data());
            if (cfgCobranca.exists) Object.assign(horarioCobranca, cfgCobranca.data());
            console.log(`⚙️  Config restaurada: bot=${botAtivo ? 'ON' : 'OFF'} | rede=${situacaoRede}`);
        } catch(e) { console.error('⚠️  Erro ao restaurar config:', e.message); }

        sseService.broadcast();
        console.log(`\n🚀 JMENET: Sistema online!`);
        console.log(`🤖 Bot IA: ${botAtivo ? 'LIGADO ✅' : 'DESLIGADO ❌'}`);
        console.log(`📡 Rede: ${situacaoRede} | Previsão: ${previsaoRetorno}`);
        console.log(`🔥 Banco de dados: Firebase Firestore`);
    });

    client.on('disconnected', async (reason, codigo) => {
        console.log('WhatsApp desconectado:', reason);
        botIniciadoEm = null;

        // 405 repetido sem nunca chegar a QR/open: o WhatsApp recusa a versao do
        // protocolo que anunciamos. Diz isso no log, no alerta, e manda rebuscar
        // a versao (o cache de 6h seria exatamente o que mantem o erro).
        const diag = diagnostico.registrarDesconexao(reason, codigo);
        let motivoAlerta = `disconnected: ${reason}`;
        if (diag.recusaVersao) {
            motivoAlerta = `disconnected: ${reason} - versao do protocolo recusada (${diag.seguidas}x seguidas)`;
            console.error(`🚫 WhatsApp recusou o handshake (codigo ${codigo}) ${diag.seguidas}x seguidas sem QR: versao do protocolo recusada. Invalidando o cache de versao.`);
            if (diag.rebuscarVersao) require('./services/whatsappEngine/baileysEngine').invalidarVersaoCache();
            if (diag.cruzou) {
                alertaService.notificar('bot_versao_recusada',
                    `🔴 WhatsApp recusando a conexao (codigo ${codigo}, ${diag.seguidas}x seguidas): versao do protocolo recusada. O bot tenta rebuscar a versao sozinho; se continuar, abra o painel e use Desconectar e limpar sessao.`,
                    { codigo, seguidas: diag.seguidas },
                ).catch(e => console.error('⚠️ alertaService:', e.message));
            }
        }
        alertaService.reportarEstado(false, motivoAlerta, 'disconnected').catch(e => console.error('⚠️ alertaService:', e.message));
        sseService.broadcast(); // notifica frontend imediatamente

        // NÃO apagar o authState aqui. A regra nasceu no wwebjs, que emitia
        // 'disconnected' com motivo LOGOUT mesmo com o pareamento válido, e vale
        // igual no Baileys: 'conexao fechada' e 'restart necessario' sao rotina
        // e a sessao segue boa. Apagar nesse ponto tornava o QR obrigatório, e
        // como ninguém escaneia de madrugada o bot ficava dias offline sem
        // cobrar. Sessão inválida de verdade cai no fluxo de QR sozinha; para
        // descartar de propósito existe POST /api/whatsapp/resetar-sessao.
        console.log(`♻️ Sessão preservada (motivo "${reason}") — tentando reconectar sem QR`);

        await new Promise(r => setTimeout(r, 30000));

        // Reset de sessao (ou outra reinicializacao) trocou o client enquanto
        // esperavamos: este handler e do client antigo e nao deve reiniciar de novo.
        if (client !== meuClient) return;

        // Libera a trava antes de reinicializar. Quando a queda acontece ANTES do
        // 'ready' (qrMaxRetries estourado, timeout de auth), reinitEmAndamento
        // continua ligado desde a tentativa que acabou de morrer — e sem soltar
        // aqui a chamada abaixo cai no guard de chamada duplicada e o bot congela
        // de vez. So o client atual chega neste ponto: inicializarWhatsApp faz
        // removeAllListeners() no antigo antes de trocar, entao nao ha risco de
        // ressuscitar a corrida de reconexoes concorrentes.
        reinitEmAndamento = false;
        reinitEmAndamentoDesde = null;
        inicializarWhatsApp();
    });

    try {
        await client.initialize();
        console.log('✅ WhatsApp inicializado!');
    } catch (err) {
        console.error(`❌ Erro (tentativa ${tentativa}):`, err.message);

        if (tentativa < 5) {
            const delay = tentativa * 10000;
            console.log(`🔄 Nova tentativa em ${delay/1000}s...`);
            setTimeout(() => inicializarWhatsApp(tentativa + 1).catch(e => console.error('❌ Falha na tentativa:', e.message)), delay);
        } else {
            reinitEmAndamento = false;
            reinitEmAndamentoDesde = null;
        }
    }
}

// Reset total do pareamento (rota POST /api/whatsapp/resetar-sessao).
const resetSessao = criarResetSessao({
    getClient: () => client,
    apagarAuthState: () => require('./services/whatsappEngine/baileysEngine').apagarAuthState(firebaseDb, require('./services/whatsappEngine/baileysEngine').SESSION_ID),
    limparCacheVersao: () => require('./services/whatsappEngine/baileysEngine').invalidarVersaoCache(),
    aoLimparEstado: () => {
        botIniciadoEm = null;
        ultimoQR = null;
        ultimoQRts = null;
        diagnostico.zerar();
        sseService.broadcast();
    },
    // Solta a trava ANTES: com o loop de 405 uma tentativa fica sempre "em andamento",
    // e a guarda de chamada duplicada engolia o pedido de reset em silencio.
    reiniciar: () => {
        reinitEmAndamento = false;
        reinitEmAndamentoDesde = null;
        client = undefined;
        inicializarWhatsApp().catch(e => console.error('❌ Reset: falha ao reiniciar:', e.message));
    },
    comTimeout,
});

// INICIA O BOT
alertaService.iniciar(firebaseDb).catch(e => console.error('⚠️ alertaService.iniciar:', e.message));
inicializarWhatsApp();

// =====================================================
// WATCHDOG DE SESSÃO
// =====================================================
// A sessão pode morrer silenciosamente (sem disparar 'disconnected') —
// botIniciadoEm fica preso em "online" pra sempre e ninguém percebe até
// uma cobrança falhar. Reconfere periodicamente o estado real do client.
setInterval(async () => {
    // Reconexao que nunca termina tambem e falha. Sem teto, uma tentativa travada
    // mantem reinitEmAndamento ligado e cala o watchdog inteiro — foi assim que o
    // bot passou 11 dias offline sem nada reagir. O limite fica bem acima do tempo
    // que o proprio client leva pra desistir do QR (qrMaxRetries), pra nao derrubar
    // um codigo que alguem ainda esta escaneando.
    const alerta = (online, motivo) => alertaService.reportarEstado(online, motivo, 'watchdog').catch(e => console.error('⚠️ alertaService:', e.message));

    if (reinitEmAndamento) {
        const travadoMs = reinitEmAndamentoDesde ? Date.now() - reinitEmAndamentoDesde : 0;
        alerta(false, 'reconexao em andamento');

        // Duas travas diferentes, dois tetos. Se ha QR fresco na tela, alguem pode
        // estar escaneando agora e derrubar a tentativa seria pior: espera 30min.
        // Sem QR nenhum, e o frozen start — sessao restaurada, Chrome consumindo
        // CPU, nenhum 'ready' e nenhum erro (11min em 31/08, 30min em 02/09). Ai
        // esperar meia hora e so cobranca que nao sai: 10min bastam, e o proprio
        // restart resolveu nas duas vezes.
        const qrFresco = ultimoQRts && (Date.now() - ultimoQRts) < 3 * 60 * 1000;
        const teto = qrFresco ? 30 * 60 * 1000 : 10 * 60 * 1000;
        if (travadoMs < teto) return;
        console.warn(`⚠️ Watchdog: reconexão travada há ${Math.round(travadoMs / 60000)}min (teto ${teto / 60000}min, QR ${qrFresco ? 'fresco' : 'ausente'}) — forçando reinício`);
        reinitEmAndamento = false;
        reinitEmAndamentoDesde = null;
        inicializarWhatsApp().catch(e => console.error('❌ Watchdog: falha ao reconectar:', e.message));
        return;
    }

    // Bot morto de vez: a cadeia de retry esgotou as 5 tentativas e ninguém mais
    // tenta. O processo segue de pé respondendo à API, mas sem WhatsApp — e as
    // cobranças automáticas simplesmente não saem, sem erro nenhum no log.
    if (!botIniciadoEm) {
        console.warn('⚠️ Watchdog: bot sem sessão e sem reconexão em andamento — reiniciando');
        alerta(false, 'sem sessao e sem reconexao em andamento');
        inicializarWhatsApp().catch(e => console.error('❌ Watchdog: falha ao reconectar:', e.message));
        return;
    }
    if (!client) return;

    let precisaReconectar = false;
    try {
        const state = await client.getState();
        if (state !== 'CONNECTED') precisaReconectar = true;
        else alerta(true);
    } catch (e) {
        precisaReconectar = true;
    }

    if (precisaReconectar) {
        console.warn('⚠️ Watchdog: sessão WhatsApp inválida detectada — forçando reconexão');
        alerta(false, 'watchdog: sessao invalida');
        botIniciadoEm = null;
        sseService.broadcast();
        inicializarWhatsApp().catch(e => console.error('❌ Watchdog: falha ao reconectar:', e.message));
    }
}, 5 * 60 * 1000);

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`🌐 Painel rodando em http://localhost:${PORT}`));