// services/filaMidia.js
//
// =====================================================
// FILA DE DOWNLOAD DE MIDIA
//
// Por que uma fila, e nao um `await` dentro do `messages.upsert`: o handler do
// Baileys percorre o lote de mensagens em serie. Baixar ali dentro faz um audio
// lento segurar TODAS as mensagens seguintes da caixa de entrada — o cliente
// manda cinco linhas e o painel mostra a primeira, depois nada, por um minuto.
//
// Concorrencia NAO e backpressure. Com so o limite de 2 simultaneos, um
// remetente disparando mil midias faz a fila crescer sem teto em memoria e
// arrasta os downloads ate a midia expirar no WhatsApp. Por isso ha teto de
// 200 itens e descarte contado: ao lotar, a mensagem fica como esta (etiqueta),
// e o descarte aparece no log.
//
// Plano: .specs/planos/midia-atendimento-e-ttl.md
// =====================================================

'use strict';

const midia = require('./midiaAtendimento');
const alertaService = require('./alertaService');

const CONCORRENCIA = 2;
const TETO_FILA = 200;
const FALHAS_PARA_ALERTAR = 10;   // por dia
const DISCO_PCT_ALERTA = 80;
const CHECAR_DISCO_A_CADA = 25;   // downloads

const fila = [];
let rodando = 0;
let desdeODia = null;
const contadores = { baixadas: 0, falhas: 0, descartadas: 0, semWaId: 0 };
let baixadasDesdeChecagem = 0;
let avisouDisco = false;
let avisouFalhas = false;

function diaBRT() {
    return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
}

/** Zera os contadores na virada do dia — o alerta de falhas e "por dia". */
function girarDia() {
    const hoje = diaBRT();
    if (desdeODia === hoje) return;
    desdeODia = hoje;
    contadores.baixadas = 0;
    contadores.falhas = 0;
    contadores.descartadas = 0;
    contadores.semWaId = 0;
    avisouFalhas = false;
    avisouDisco = false;
}

function estado() {
    girarDia();
    return { tamanho: fila.length, rodando, dia: desdeODia, ...contadores };
}

/**
 * Enfileira o download de uma midia ja gravada como mensagem.
 *
 * `tarefa.abrirStream()` devolve o stream do Baileys; `tarefa.anexar(registro)`
 * grava os campos da midia no documento da mensagem. Quem chama e o index.js,
 * depois que a mensagem ja existe no Firestore — assim a conversa nunca espera
 * pelo anexo, e um download que falha deixa a mensagem viva como etiqueta.
 */
function enfileirar(tarefa) {
    girarDia();
    if (fila.length >= TETO_FILA) {
        contadores.descartadas++;
        console.warn(`⚠️ midia: fila cheia (${TETO_FILA}) — anexo descartado, mensagem fica como etiqueta (${contadores.descartadas} hoje)`);
        return false;
    }
    fila.push(tarefa);
    bombear();
    return true;
}

function bombear() {
    while (rodando < CONCORRENCIA && fila.length) {
        const tarefa = fila.shift();
        rodando++;
        executar(tarefa)
            .catch(() => {})
            .finally(() => { rodando--; bombear(); });
    }
}

async function executar(tarefa) {
    girarDia();
    try {
        const registro = await midia.baixarParaDisco(tarefa.abrirStream, tarefa.mimetype);
        // Ordem obrigatoria: arquivo primeiro, Firestore depois. O contrario
        // deixaria documento apontando pra arquivo que nao existe — erro na
        // tela do dono. Falhando o Firestore aqui, sobra arquivo orfao, e e o
        // reconciliador semanal que limpa.
        await tarefa.anexar(registro);
        await midia.registrarNoManifesto(registro, { numero: tarefa.numero, wa_id: tarefa.wa_id });
        contadores.baixadas++;
        await talvezChecarDisco();
    } catch (e) {
        contadores.falhas++;
        console.error(`⚠️ midia: download falhou (${tarefa.numero || 'sem numero'}) — ${e.message}`);
        // Sem retry, por decisao do plano: a mensagem ja esta gravada e a
        // conversa nunca se perde por causa do anexo.
        if (contadores.falhas >= FALHAS_PARA_ALERTAR && !avisouFalhas) {
            avisouFalhas = true;
            await alertaService.notificar('midia_falhas',
                `${contadores.falhas} downloads de midia falharam hoje (${desdeODia}). Ultimo motivo: ${e.message}`,
                { falhas: contadores.falhas, dia: desdeODia },
            ).catch(() => {});
        }
    }
}

async function talvezChecarDisco() {
    // Na primeira midia do processo e a cada 25 depois dela: statfs a cada
    // download seria chamada de sistema de graca, e nunca conferir deixa o
    // disco encher em silencio.
    if (baixadasDesdeChecagem++ % CHECAR_DISCO_A_CADA !== 0) return;
    const uso = await midia.usoDoVolume();
    if (!uso || uso.usadoPct < DISCO_PCT_ALERTA || avisouDisco) return;
    avisouDisco = true;
    await alertaService.notificar('midia_disco',
        `Volume de midia em ${uso.usadoPct}% de uso (${Math.round(uso.livre / 1024 / 1024)} MB livres). Disco cheio faz toda midia recebida falhar em silencio.`,
        uso,
    ).catch(() => {});
}

module.exports = { enfileirar, estado, CONCORRENCIA, TETO_FILA };
