// services/fttxDiagnostico.js
// =====================================================
// Por que o cliente caiu.
//
// A rota `/api/fttx/onu/{id}/info/` do SGP devolve o **texto cru do telnet** da
// OLT — literalmente a tela de um `display ont info by-sn` da Huawei, com \r\n e
// tudo. Nao e JSON, e nao vai virar: quem quiser o dado tem que ler o texto.
//
// O que importa la dentro (medido em producao, 07/09/2026, resposta em 0,4s):
//
//   Run state          : online
//   Last down cause    : dying-gasp
//   Last down time     : 2026-07-23 10:17:49+08:00
//   ONT online duration: 46 day(s), 20 hour(s), 46 minute(s)
//   ONT distance(m)    : 764
//
// `Last down cause` e a resposta pra pergunta que o dono faz todo dia: caiu
// porque faltou luz na casa, ou porque a fibra arrebentou? Sao coisas
// diferentes — uma e ligar pro cliente, a outra e mandar tecnico.
//
// A hora vem com fuso +08:00 (a OLT esta configurada em horario da China, o
// padrao de fabrica da Huawei que ninguem trocou). O `Date` do Node entende o
// offset, entao converter pra BRT sai de graca — mas ignorar o `+08:00` daria
// 11 horas de erro no "caiu ha quanto tempo".
// =====================================================
'use strict';

const fttx = require('./fttxService');
// Limite do sinal critico da casa (-27 dBm), o mesmo da lista de ONUs.
const { SINAL_CRITICO, SINAL_OK } = require('./fttxLista');

// O que a Huawei responde em `Last down cause`, traduzido pro que o dono faz a
// respeito. `acao` e o que muda a decisao: ligar pro cliente ou mandar tecnico.
const CAUSAS = {
    'dying-gasp': {
        rotulo: 'Faltou energia na casa',
        detalhe: 'A ONU avisou que ia desligar — queda de luz ou alguem tirou da tomada.',
        acao: 'cliente',
    },
    'LOS': {
        rotulo: 'Perdeu o sinal da fibra',
        detalhe: 'A ONU parou de enxergar luz: fibra rompida, drop solto ou conector sujo.',
        acao: 'tecnico',
    },
    'LOSi': {
        rotulo: 'Perdeu o sinal da fibra',
        detalhe: 'A OLT parou de enxergar a ONU. Mesmo grupo do LOS: problema no caminho optico.',
        acao: 'tecnico',
    },
    'LOFi': {
        rotulo: 'Sinal instavel',
        detalhe: 'A OLT perdeu o sincronismo com a ONU — costuma vir junto com sinal ruim.',
        acao: 'tecnico',
    },
    'LOBi': {
        rotulo: 'Perdeu o sinal da fibra',
        detalhe: 'A OLT parou de receber a rajada da ONU — mesmo grupo do LOS.',
        acao: 'tecnico',
    },
    'LOAMi': {
        rotulo: 'Sinal instavel',
        detalhe: 'A ONU parou de responder a gerencia, mas o enlace optico continua.',
        acao: 'tecnico',
    },
    'deactive': {
        rotulo: 'Desautorizada',
        detalhe: 'Alguem removeu a ONU da OLT — pelo painel, pelo SGP ou direto no equipamento.',
        acao: 'nenhuma',
    },
    'reboot': {
        rotulo: 'Reiniciou',
        detalhe: 'A ONU foi reiniciada.',
        acao: 'nenhuma',
    },
    'power-off': {
        rotulo: 'Desligada',
        detalhe: 'A ONU foi desligada.',
        acao: 'cliente',
    },
    '-': { rotulo: 'Nunca caiu', detalhe: 'A OLT nao registra queda para esta ONU.', acao: 'nenhuma' },
};

/**
 * Le "Chave : valor" do texto do telnet.
 *
 * O separador e o PRIMEIRO ':' — e importante, porque o valor pode conter ':'
 * (a hora vem como "10:17:49+08:00"). Partir por todos os ':' quebraria a data.
 */
function paresDoTexto(texto) {
    const mapa = new Map();
    for (const linha of String(texto || '').split(/\r?\n/)) {
        const corte = linha.indexOf(':');
        if (corte < 0) continue;
        const chave = linha.slice(0, corte).trim();
        const valor = linha.slice(corte + 1).trim();
        // Linha de moldura ('----') e eco de comando nao sao par.
        if (!chave || chave.startsWith('-') || chave.includes('#')) continue;
        // A primeira ocorrencia manda: o texto traz dois blocos e o segundo
        // (o `display ont info`) repete chaves do primeiro com valor pior.
        if (!mapa.has(chave)) mapa.set(chave, valor);
    }
    return mapa;
}

function numeroOuNull(v) {
    const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? n : null;
}

// "2026-07-23 10:17:49+08:00" -> Date. O offset importa: a OLT esta em horario
// da China e ignora-lo daria 11 horas de erro.
function dataDaOlt(valor) {
    const bruto = String(valor || '').trim();
    if (!bruto || bruto === '-') return null;
    const d = new Date(bruto.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? null : d;
}

function classificarCausa(bruta) {
    const chave = String(bruta || '-').trim();
    const conhecida = CAUSAS[chave] || CAUSAS[chave.toUpperCase()];
    if (conhecida) return { causa: chave, ...conhecida };

    // A Huawei manda causa COMBINADA, com barra: 'LOSi/LOBi' aparece de verdade
    // na MA5680T (visto em producao em 07/09/2026). Cada pedaco esta no
    // catalogo, a combinacao nao — entao classifica pelo primeiro reconhecido,
    // que e o que decide a acao. Sem isso, a causa mais comum de problema de
    // fibra cairia no balde de 'nao catalogada' e nao diria nada ao dono.
    for (const parte of chave.split(/[\/,+]/).map(x => x.trim()).filter(Boolean)) {
        const achada = CAUSAS[parte] || CAUSAS[parte.toUpperCase()];
        if (achada) return { causa: chave, ...achada };
    }
    // Causa nova da Huawei: mostra o texto cru em vez de mentir que nao sabe.
    return { causa: chave, rotulo: chave, detalhe: 'Causa nao catalogada — veja o texto da OLT.', acao: 'nenhuma' };
}

// "46 day(s), 20 hour(s), 46 minute(s), 23 second(s)" -> numeros.
// O texto cru continua vindo junto; isto e pra tela poder escrever "6 h 29 min"
// em vez de "0 dias, 6 h, 29 min", que e como estava aparecendo.
function duracaoEmPartes(texto) {
    const t = String(texto || '');
    const pega = re => { const m = t.match(re); return m ? Number(m[1]) : 0; };
    if (!t.trim()) return null;
    const dias = pega(/(\d+)\s*day/i);
    const horas = pega(/(\d+)\s*hour/i);
    const minutos = pega(/(\d+)\s*minute/i);
    return { dias, horas, minutos, totalMin: dias * 1440 + horas * 60 + minutos };
}

// Temperatura da ONU. As que estao em lugar arejado ficam perto de 30 C (a
// primeira que medimos marcava 29). Acima de 50 e sinal de aparelho no sol, em
// armario fechado ou com fonte ruim — costuma vir ANTES do defeito, e por isso
// vale dizer, nao esconder num canto da tela.
const TEMP_ATENCAO = 50;
const TEMP_CRITICA = 60;

function classificarTemperatura(c) {
    if (c === null || c === undefined) return null;
    if (c >= TEMP_CRITICA) return { valor: c, nivel: 'critico', texto: 'ONU muito quente — risco de falhar' };
    if (c >= TEMP_ATENCAO) return { valor: c, nivel: 'atencao', texto: 'ONU quente — veja onde ela esta instalada' };
    return { valor: c, nivel: 'ok', texto: null };
}

/**
 * O QUE FAZER — que nao e a mesma coisa que a causa da queda.
 *
 * A primeira versao disto mandava tecnico so por ver 'LOSi/LOBi' no campo de
 * causa. So que a causa e HISTORICA: pode ser de uma queda de UM MINUTO que
 * aconteceu de madrugada e se resolveu sozinha, com a ONU online desde entao.
 * Mandar tecnico nesse caso e queimar uma visita a toa — foi o que o dono
 * apontou olhando a primeira tela pronta, em 07/09/2026.
 *
 * Entao a recomendacao olha o estado AGORA, e nao so o rotulo do passado:
 *   - offline agora                    -> agir, e a causa diz por onde comecar
 *   - online com sinal ruim            -> tecnico mesmo sem queda: vai cair
 *   - online, queda curta e ja passada -> nada a fazer
 */
function recomendar({ online, acaoDaCausa, duracaoQuedaS, minutosOnline, rx }) {
    if (!online) {
        return {
            acao: acaoDaCausa === 'nenhuma' ? 'tecnico' : acaoDaCausa,
            texto: acaoDaCausa === 'cliente' ? 'Ligue para o cliente' : 'Provavelmente precisa de tecnico',
            motivo: 'A ONU esta fora do ar agora.',
        };
    }

    // Sinal ruim com a ONU de pe e o caso que mais justifica visita: ela ainda
    // nao caiu, mas vai. Independe da causa da ultima queda.
    if (rx !== null && rx !== undefined && rx < SINAL_CRITICO) {
        return { acao: 'tecnico', texto: 'Precisa de tecnico', motivo: `Sinal em ${rx} dBm com a ONU de pe — vai cair.` };
    }
    if (rx !== null && rx !== undefined && rx < SINAL_OK) {
        return { acao: 'olhar', texto: 'Vale acompanhar', motivo: `Sinal em ${rx} dBm, ja fora da faixa boa.` };
    }

    const curta = duracaoQuedaS !== null && duracaoQuedaS <= 300;      // ate 5 min
    const estavel = minutosOnline !== null && minutosOnline >= 60;     // de pe ha 1h+

    if (curta && estavel) {
        return {
            acao: 'nenhuma',
            texto: 'Nada a fazer',
            motivo: 'A queda durou pouco e a ONU voltou sozinha — sinal e estado normais desde entao.',
        };
    }
    if (estavel) {
        return { acao: 'nenhuma', texto: 'Nada a fazer', motivo: 'A ONU esta estavel e o sinal esta na faixa boa.' };
    }
    return {
        acao: 'olhar',
        texto: 'Vale acompanhar',
        motivo: 'A ONU voltou faz pouco tempo — se cair de novo, e problema recorrente.',
    };
}

/**
 * O diagnostico de uma ONU. Devolve `null` se o SGP nao responder.
 *
 * `texto` vem junto de proposito: quando a causa nao estiver no catalogo, o
 * dono ainda consegue ler o que a OLT disse.
 */
async function diagnosticar(onuId) {
    const resp = await fttx.chamarFttx(`/api/fttx/onu/${onuId}/info/`);
    if (!resp || resp._httpErro || typeof resp.result !== 'string') return null;

    const p = paresDoTexto(resp.result);
    const caiuEm = dataDaOlt(p.get('Last down time'));
    const voltouEm = dataDaOlt(p.get('Last up time'));
    const runState = (p.get('Run state') || '').toLowerCase();
    const online = runState === 'online';

    const duracao = duracaoEmPartes(p.get('ONT online duration'));
    const causa = classificarCausa(p.get('Last down cause'));
    // Quanto durou a ultima queda: e o numero que separa "piscou e voltou" de
    // "ficou fora a noite toda". Antes os dois tinham o mesmo rotulo.
    const quedaDuracaoS = (caiuEm && voltouEm && voltouEm > caiuEm)
        ? Math.round((voltouEm - caiuEm) / 1000)
        : null;

    // ONU offline reporta potencia ZERO — e zero e um sinal OTIMO. Mostrar
    // "0 dBm" pra quem esta com o cliente na linha diria o contrario da verdade:
    // pareceria a melhor ONU da rede. Offline nao tem leitura, e ponto.
    const potencia = valor => (online ? numeroOuNull(valor) : null);

    const rx = potencia(p.get('Rx optical power(dBm)'));
    const temperatura = online ? classificarTemperatura(numeroOuNull(p.get('Temperature(C)'))) : null;

    return {
        online,
        runState: runState || null,
        configState: p.get('Config state') || null,
        matchState: p.get('Match state') || null,

        ...causa,

        caiuEm: caiuEm ? caiuEm.toISOString() : null,
        voltouEm: voltouEm ? voltouEm.toISOString() : null,
        // "46 day(s), 20 hour(s)..." fica como veio: virar numero perderia a
        // leitura e ninguem faz conta com isso.
        online_ha: p.get('ONT online duration') || null,
        onlineHa: duracao,
        quedaDuracaoS,

        distanciaM: numeroOuNull(p.get('ONT distance(m)')),
        rx,
        tx: potencia(p.get('Tx optical power(dBm)')),
        oltRx: potencia(p.get('OLT Rx ONT optical power(dBm)')),
        temperatura,

        recomendacao: recomendar({
            online,
            acaoDaCausa: causa.acao,
            duracaoQuedaS: quedaDuracaoS,
            minutosOnline: duracao ? duracao.totalMin : null,
            rx,
        }),

        texto: resp.result,
    };
}

/**
 * O historico de sinal, direto do SGP.
 *
 * O SGP mede duas vezes por dia e guarda desde 2025 — sao 957 pontos numa ONU
 * de 17 meses. Ou seja: o "alerta de sinal piorando" que parecia depender de a
 * gente gravar serie temporal ja existe pronto. Nao gravamos nada.
 */
async function historicoSinal(phyAddr, { ultimos = 60 } = {}) {
    const resp = await fttx.chamarFttx(`/api/fttx/onu/history/?phy_addr=${encodeURIComponent(phyAddr)}`);
    const bruto = resp?.data;
    if (!Array.isArray(bruto)) return null;

    const pontos = bruto
        .map(p => ({
            em: p.date_created || p.history?.optical?.date || null,
            rx: numeroOuNull(p.history?.optical?.rx),
            tx: numeroOuNull(p.history?.optical?.tx),
            oltRx: numeroOuNull(p.history?.optical?.olt_rx),
        }))
        .filter(p => p.em && p.rx !== null);

    const recentes = pontos.slice(-ultimos);
    if (!recentes.length) return { total: pontos.length, pontos: [], tendencia: null };

    // Tendencia simples: media da primeira metade contra a segunda. Nao e
    // estatistica, e o suficiente pra dizer "esta piorando" sem inventar
    // significado onde ha ruido de medicao.
    const meio = Math.floor(recentes.length / 2);
    const media = arr => arr.reduce((s, p) => s + p.rx, 0) / arr.length;
    const antes = media(recentes.slice(0, meio || 1));
    const depois = media(recentes.slice(meio));
    const delta = Number((depois - antes).toFixed(2));

    return {
        total: pontos.length,
        pontos: recentes,
        tendencia: { delta, piorando: delta <= -1.5, melhorando: delta >= 1.5 },
    };
}

module.exports = {
    diagnosticar, historicoSinal, paresDoTexto, classificarCausa,
    recomendar, classificarTemperatura, duracaoEmPartes, CAUSAS,
};
