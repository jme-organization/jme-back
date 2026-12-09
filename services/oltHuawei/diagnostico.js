// services/oltHuawei/diagnostico.js
// =====================================================
// Diagnostico de queda/sinal de uma ONU a partir do que a OLT informa.
// Tabela vem de .specs/pesquisa/olt-huawei-ma5680t.md (secoes 2.3 e 4).
//
// Funcao pura: nao fala com a OLT. Quem chama traz a ONU (parseOnuDetalhe) e,
// se ela estiver online, o sinal (parseSinais).
// =====================================================
'use strict';

// Limite critico da casa (-27 dBm): o mesmo da lista de ONUs e da coleta de sinal.
const { SINAL_CRITICO } = require('../fttxLista');

// Limiares do Rx na ONU (dBm). Classe B+ (a mais comum em GPON de provedor).
// confirmado:false = vem da recomendacao G.984.2 / fabricantes, NAO foi
// conferido contra o datasheet do SFP desta OLT. Confirmar antes de alertar.
const LIMIARES_RX = Object.freeze({
    saturado: -8,        // acima disso: perto demais do emissor [a confirmar]
    atencao: -25,        // abaixo disso: aceitavel, monitorar            [a confirmar]
    critico: SINAL_CRITICO, // abaixo disso: critico (padrao da casa, -27 dBm)
    // Abaixo do critico, um degrau a mais: fora do orcamento da classe B+. Fica
    // 1 dB abaixo do critico para continuar distinto dele.
    fora: SINAL_CRITICO - 1,                                               // [a confirmar]
    confirmado: false,
});

// Texto de "Last down cause" -> categoria. O CLI mostra "dying-gasp" no detalhe
// da ONU e "ONT dying-gasp" / "ONT LOSi/LOBi alarm" no historico de registro.
// Strings dos outros casos (LOS, LOFi, reset...) vem do guia e nao foram vistas
// na OLT real: casamos por palavra-chave, sem exigir o texto exato.
function categoriaDaCausa(causa) {
    const c = String(causa || '').toLowerCase();
    if (!c || c === '-') return null;
    if (/dying[-\s]?gasp|\bdgi?\b|power[-\s]?off|power[-\s]?down/.test(c)) return 'dying-gasp';
    if (/rogue/.test(c)) return 'rogue';
    if (/losi|lobi/.test(c)) return 'losi-lobi';
    if (/lofi/.test(c)) return 'lofi';
    if (/\blos\b/.test(c)) return 'los';
    if (/reset|reboot|restart/.test(c)) return 'reset';
    if (/deactivat|admin|disabl|shutdown/.test(c)) return 'desativada';
    if (/auth/.test(c)) return 'autenticacao';
    return 'outra';
}

const OFFLINE = {
    'dying-gasp': {
        causa: 'energia_cliente',
        explicacao: 'A ONU avisou que perdeu energia antes de cair (dying-gasp). Nao e problema de fibra.',
        acao: 'Ligar para o cliente: tomada, fonte ou nobreak. Se varios clientes da mesma regiao cairam juntos, e queda de luz local. So visitar se persistir com energia ok (fonte defeituosa).',
    },
    los: {
        causa: 'fibra_tronco',
        explicacao: 'A OLT deixou de receber sinal (LOS). Se afeta a PON inteira, o problema esta a montante: fibra do tronco, SFP ou porta PON.',
        acao: 'Conferir se as outras ONUs da mesma PON tambem cairam; se sim, acionar a equipe de rede (SFP, tronco, OTDR).',
    },
    'losi-lobi': {
        causa: 'drop_ou_onu',
        explicacao: 'A OLT perdeu o sinal so desta ONU (LOSi/LOBi) sem aviso de energia: fibra de distribuicao/drop partida, conector solto ou sujo, ONU travada ou fonte morta.',
        acao: 'Pedir ao cliente para olhar as luzes da ONU (PON apagada = sem sinal). Visita com power meter, limpar conectores; se o sinal estiver ok, trocar a ONU.',
    },
    lofi: {
        causa: 'atenuacao_ou_onu',
        explicacao: 'O sinal chega mas sem framing valido (LOFi): atenuacao excessiva, conector sujo ou ONU defeituosa. [interpretacao, a confirmar]',
        acao: 'Medir a potencia, limpar conectores; se persistir, trocar a ONU.',
    },
    rogue: {
        causa: 'onu_rogue',
        explicacao: 'ONU transmitindo fora de hora (rogue) e prejudicando a PON.',
        acao: 'URGENTE: isolar esta ONU; ela pode derrubar outros clientes da mesma PON. Avisar um humano, nao agir automaticamente.',
    },
    reset: {
        causa: 'reinicio',
        explicacao: 'A ONU foi reiniciada (comando ou reset local).',
        acao: 'Nenhuma; correlacionar com o log de operacoes.',
    },
    desativada: {
        causa: 'desativada',
        explicacao: 'A ONU foi desativada de proposito na OLT (ex.: bloqueio por inadimplencia).',
        acao: 'Nenhuma.',
    },
    autenticacao: {
        causa: 'autenticacao_invalida',
        explicacao: 'Serial/senha da ONU nao confere com o cadastrado na OLT (ONU trocada sem atualizar o cadastro).',
        acao: 'Conferir o autofind e reautorizar a ONU correta (por um humano).',
    },
};

function classificarRx(rx) {
    if (rx == null) return null;
    if (rx > LIMIARES_RX.saturado) return 'saturado';
    if (rx < LIMIARES_RX.fora) return 'fora_do_orcamento';
    if (rx < LIMIARES_RX.critico) return 'critico';
    if (rx < LIMIARES_RX.atencao) return 'atencao';
    return 'ideal';
}

const SINAL = {
    saturado: {
        causa: 'sinal_saturado',
        explicacao: 'Rx acima do maximo: a ONU esta recebendo luz demais (perto do emissor). [limiar a confirmar]',
        acao: 'Colocar atenuador; a ONU pode errar ou queimar.',
    },
    fora_do_orcamento: {
        causa: 'sinal_critico',
        explicacao: 'Rx abaixo do orcamento optico da classe B+: a ONU esta no limite e tende a cair. [limiar a confirmar]',
        acao: 'Visita: limpar conectores, procurar curva/dobra e medir com power meter.',
    },
    critico: {
        causa: 'sinal_critico',
        explicacao: 'Rx perto do limite de sensibilidade (classe B+). [limiar a confirmar]',
        acao: 'Visita preventiva: limpar conectores e conferir a fibra.',
    },
    atencao: {
        causa: 'sinal_fraco',
        explicacao: 'Rx aceitavel mas baixo; vale monitorar. [limiar a confirmar]',
        acao: 'Monitorar e limpar o conector na proxima visita.',
    },
    ideal: {
        causa: 'ok',
        explicacao: 'ONU online com sinal dentro da faixa ideal.',
        acao: 'Nenhuma.',
    },
};

// onu: { estado, ultimaCausaQueda?, rxDbm?, ... } — rxDbm pode vir de `sinal`.
// Devolve { causa, explicacao, acao, categoria, faixaRx, limiaresConfirmados }.
function diagnosticarQueda(onu, sinal) {
    const base = { limiaresConfirmados: LIMIARES_RX.confirmado };
    if (!onu || !onu.estado) {
        return { ...base, causa: 'indeterminada', categoria: null, faixaRx: null,
            explicacao: 'Sem dados da ONU.', acao: 'Consultar a ONU na OLT e conferir o autofind e os alarmes.' };
    }
    const rx = sinal && sinal.rxDbm != null ? sinal.rxDbm : (onu.rxDbm != null ? onu.rxDbm : null);
    const faixaRx = classificarRx(rx);

    if (String(onu.estado).toLowerCase() === 'online') {
        if (faixaRx) return { ...base, ...SINAL[faixaRx], categoria: null, faixaRx };
        return { ...base, causa: 'online_sem_sinal', categoria: null, faixaRx: null,
            explicacao: 'ONU online, mas a leitura de sinal nao foi feita.', acao: 'Ler o sinal (optical-info) para avaliar.' };
    }

    const categoria = categoriaDaCausa(onu.ultimaCausaQueda);
    const d = categoria ? OFFLINE[categoria] : null;
    if (d) return { ...base, ...d, categoria, faixaRx };
    return { ...base, causa: 'indeterminada', categoria,
        faixaRx,
        explicacao: onu.ultimaCausaQueda
            ? `Causa de queda nao mapeada: "${onu.ultimaCausaQueda}".`
            : 'ONU offline sem causa de queda registrada.',
        acao: 'Checar o autofind e os alarmes ativos da PON.' };
}

module.exports = { diagnosticarQueda, categoriaDaCausa, classificarRx, LIMIARES_RX };
