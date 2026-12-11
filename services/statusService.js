// services/statusService.js
// =====================================================
// 3 funções separadas por dia de vencimento
// Cada uma com sua lógica isolada para não vazar estado
// =====================================================

// =====================================================
// Ciclo 10 — Vence dia 10, tolerância até dia 15
// Dia  1-15 → ciclo mês anterior (último venc foi dia 10 do mês passado)
// Dia 16+   → ciclo mês atual (último vencimento foi dia 10 deste mês)
// =====================================================
function _ciclo10(hojeBr) {
    const diaHoje  = hojeBr.getUTCDate();
    const mesHoje  = hojeBr.getUTCMonth() + 1;
    const anoHoje  = hojeBr.getUTCFullYear();
    const mesAnt = mesHoje === 1 ? 12 : mesHoje - 1;
    const anoAnt = mesHoje === 1 ? anoHoje - 1 : anoHoje;

    let mesRef, anoRef;
    if (diaHoje > 15) {
        mesRef = mesHoje; anoRef = anoHoje;
    } else {
        mesRef = mesAnt; anoRef = anoAnt;
    }
    const mm = String(mesRef).padStart(2, '0');
    return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
}

function _status10(hojeBr, reg) {
    const diaHoje = hojeBr.getUTCDate();
    if (reg) {
        // CORRIGIDO: Verifica campo 'status' (string)
        if (reg.status === 'pago' || reg.status === 'isento') return 'pago';
        // Registro pendente mas já passou da tolerância → inadimplente
        if (diaHoje > 15) return 'inadimplente';
        return reg.status || 'pendente';
    }
    if (diaHoje > 15) return 'inadimplente';
    return 'em_dia';
}

// =====================================================
// Ciclo 20 — Vence dia 20, tolerância até dia 25
// Dia  1-25 → ciclo mês anterior (último venc foi dia 20 do mês passado)
// Dia 26+   → ciclo mês atual (último vencimento foi dia 20 deste mês)
// =====================================================
function _ciclo20(hojeBr) {
    const diaHoje  = hojeBr.getUTCDate();
    const mesHoje  = hojeBr.getUTCMonth() + 1;
    const anoHoje  = hojeBr.getUTCFullYear();
    const mesAnt = mesHoje === 1 ? 12 : mesHoje - 1;
    const anoAnt = mesHoje === 1 ? anoHoje - 1 : anoHoje;

    let mesRef, anoRef;
    if (diaHoje > 25) {
        mesRef = mesHoje; anoRef = anoHoje;
    } else {
        mesRef = mesAnt; anoRef = anoAnt;
    }
    const mm = String(mesRef).padStart(2, '0');
    return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
}

function _status20(hojeBr, reg) {
    const diaHoje = hojeBr.getUTCDate();
    if (reg) {
        // CORRIGIDO: Verifica campo 'status' (string)
        if (reg.status === 'pago' || reg.status === 'isento') return 'pago';
        if (diaHoje > 25) return 'inadimplente';
        return reg.status || 'pendente';
    }
    if (diaHoje > 25) return 'inadimplente';
    return 'em_dia';
}

// =====================================================
// Ciclo 30 — Vence dia 30, tolerância até dia 5 do seguinte
// Dia 1-5   → ciclo mês anterior (último venc foi dia 30 do mês passado)
// Dia 6-30 → ciclo mês atual (último venc foi dia 30 deste mês)
// =====================================================
function _ciclo30(hojeBr) {
    const diaHoje  = hojeBr.getUTCDate();
    const mesHoje  = hojeBr.getUTCMonth() + 1;
    const anoHoje  = hojeBr.getUTCFullYear();
    const mesAnt = mesHoje === 1 ? 12 : mesHoje - 1;
    const anoAnt = mesHoje === 1 ? anoHoje - 1 : anoHoje;

    let mesRef, anoRef;
    if (diaHoje > 5) {
        // Dia 6-30 → ciclo é o vencimento deste mês (dia 30 deste mês)
        mesRef = mesHoje; anoRef = anoHoje;
    } else {
        // Dia 1-5 → ainda na tolerância do vencimento do mês anterior
        mesRef = mesAnt; anoRef = anoAnt;
    }
    const mm = String(mesRef).padStart(2, '0');
    return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
}

function _status30(hojeBr, reg) {
    const diaHoje = hojeBr.getUTCDate();
    if (reg) {
        // CORRIGIDO: Verifica campo 'status' (string)
        if (reg.status === 'pago' || reg.status === 'isento') return 'pago';
        if (diaHoje > 5) return 'inadimplente';
        return reg.status || 'pendente';
    }
    if (diaHoje > 5) return 'inadimplente';
    return 'em_dia';
}

// =====================================================
// Ciclo de referencia do STATUS (em dia / inadimplente) para o vencimento 30.
//
// `_ciclo30` responde outra pergunta: "qual boleto esta na agenda hoje" — e por
// isso vira pra setembro ja no dia 6 (o titulo de 30/09 existe e esta aberto).
// Essa resposta e a certa pra conferir divergencia com o SGP, e o
// test/divergenciaCiclo.test.js a cravou de proposito.
//
// Para status a pergunta e o inverso: qual foi o ultimo ciclo cujo vencimento
// JA passou. Com vencimento no dia 30 e tolerancia ate o dia 5 do mes seguinte,
// o ciclo do mes corrente NUNCA vence dentro do proprio mes — logo o ciclo que
// manda no status e SEMPRE o mes anterior.
//
// Sem isso, todo cliente de dia 30 com o mes anterior pago virava
// 'inadimplente' entre os dias 6 e 29, porque o ciclo do mes corrente ainda nao
// tem registro nenhum. Em 07/09/2026 eram 13 de 16 clientes do dia 30.
function _cicloStatus30(hojeBr) {
    const mesHoje = hojeBr.getUTCMonth() + 1;
    const anoHoje = hojeBr.getUTCFullYear();
    const mesRef = mesHoje === 1 ? 12 : mesHoje - 1;
    const anoRef = mesHoje === 1 ? anoHoje - 1 : anoHoje;
    const mm = String(mesRef).padStart(2, '0');
    return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
}

// =====================================================
// Ciclo genérico — mesma logica de _ciclo10/_ciclo20/_ciclo30, mas
// parametrizada por dia de vencimento e tolerancia. Usado só por
// clientes com config_cobranca customizada (getCicloParaCliente).
//
// ARMADILHA, pra quem for o primeiro a ligar config_cobranca de verdade:
// a virada aqui e `diaHoje > toleranciaDias`, quando deveria ser
// `diaHoje > diaVenc + toleranciaDias`. Com diaVenc 10 e tolerancia 5 ela vira
// ja no dia 6, cinco dias antes do boleto vencer — e o mesmo erro que fazia 13
// dos 16 clientes de dia 30 aparecerem como inadimplentes em 07/09/2026 (ver
// _cicloStatus30 e test/cicloStatus30.test.js).
//
// Nao foi consertado junto de proposito: em 07/09/2026 a base tinha 0 de 69
// clientes com config_cobranca, entao este caminho e codigo morto e nao havia
// dado real pra provar o conserto contra. Quem ligar a config primeiro,
// conserta isto ANTES — senao herda o bug inteiro.
// =====================================================
function _cicloGenerico(diaVenc, toleranciaDias, hojeBr) {
    const diaHoje  = hojeBr.getUTCDate();
    const mesHoje  = hojeBr.getUTCMonth() + 1;
    const anoHoje  = hojeBr.getUTCFullYear();
    const mesAnt = mesHoje === 1 ? 12 : mesHoje - 1;
    const anoAnt = mesHoje === 1 ? anoHoje - 1 : anoHoje;

    let mesRef, anoRef;
    if (diaHoje > toleranciaDias) {
        mesRef = mesHoje; anoRef = anoHoje;
    } else {
        mesRef = mesAnt; anoRef = anoAnt;
    }
    const mm = String(mesRef).padStart(2, '0');
    return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
}

// =====================================================
// API pública
// =====================================================

function getCicloAtual(diaVencimento, hoje = new Date()) {
    const agoraBR = new Date(hoje.getTime() - 3 * 60 * 60 * 1000);
    switch (diaVencimento) {
        case 10: return _ciclo10(agoraBR);
        case 20: return _ciclo20(agoraBR);
        case 30: return _ciclo30(agoraBR);
        default: return _ciclo10(agoraBR);
    }
}

// Status que tiram o cliente do ciclo de cobranca: ele nao e cobrado, nao
// conta como pendente e nao entra nas estatisticas do mes.
//
// 'bloqueado' e o meio-termo pedido em 05/09/2026: o cliente parou de pagar e
// teve o servico bloqueado, mas ainda NAO foi cancelado (pode voltar). Sem esse
// estado ele ficava eternamente 'pendente', inflando a inadimplencia da tela e
// levando cobranca de um servico que ja esta cortado.
const STATUS_FORA_DO_CICLO = new Set(['cancelado', 'bloqueado']);

// Recebe o cliente inteiro OU a string de status — os dois formatos aparecem
// no codigo (as vezes so o campo esta em maos).
function foraDoCiclo(clienteOuStatus) {
    const status = typeof clienteOuStatus === 'string'
        ? clienteOuStatus
        : clienteOuStatus?.status;
    return STATUS_FORA_DO_CICLO.has(status);
}

// Cancelado e um caso a parte DENTRO do fora-do-ciclo: o bloqueado ainda e
// cliente (conta no total da base, baixa do dono devolve a 'pago'); o
// cancelado saiu. Desde 08/12/2026 o pedido de cancelamento deixa o doc na base
// (antes apagava), entao totais e baixas precisam separar os dois. Reativar
// cancelado e so pela ficha (status) ou pelo "desistiu" do pedido.
function estaCancelado(clienteOuStatus) {
    const status = typeof clienteOuStatus === 'string' ? clienteOuStatus : clienteOuStatus?.status;
    return status === 'cancelado';
}

// `hoje` existe pra o teste conseguir fixar a data. Em producao ninguem passa,
// e o comportamento e o de sempre: agora, em BRT.
function calcularStatusCliente(cliente, _historico = null, hoje = new Date()) {
    if (!cliente) return 'pendente';
    if (cliente.status === 'cancelado') return 'cancelado';
    if (cliente.status === 'bloqueado') return 'bloqueado';
    if (cliente.status === 'promessa')  return 'promessa';

    const diaVencimento = parseInt(cliente.dia_vencimento);
    if (!diaVencimento) return cliente.status || 'pendente';
    if (!_historico) return cliente.status || 'pendente';

    const agoraBR = new Date(hoje.getTime() - 3 * 60 * 60 * 1000);

    let reg;
    switch (diaVencimento) {
        case 10: {
            const ciclo = _ciclo10(agoraBR);
            reg = _historico[ciclo.docId] || _historico[ciclo.chave] || null;
            return _status10(agoraBR, reg);
        }
        case 20: {
            const ciclo = _ciclo20(agoraBR);
            reg = _historico[ciclo.docId] || _historico[ciclo.chave] || null;
            return _status20(agoraBR, reg);
        }
        case 30: {
            const ciclo = _cicloStatus30(agoraBR);
            reg = _historico[ciclo.docId] || _historico[ciclo.chave] || null;
            return _status30(agoraBR, reg);
        }
        default: {
            const ciclo = _ciclo10(agoraBR);
            reg = _historico[ciclo.docId] || _historico[ciclo.chave] || null;
            return _status10(agoraBR, reg);
        }
    }

    
}

function getCicloCobranca(diaVencimento, tipo = null, hoje = new Date()) {
    const agoraBR = new Date(hoje.getTime() - 3 * 60 * 60 * 1000);

    // Lembrete: dia anterior ao vencimento → ciclo é o mês ATUAL
    if (tipo === 'lembrete') {
        const mesRef = agoraBR.getUTCMonth() + 1;
        const anoRef = agoraBR.getUTCFullYear();
        const mm = String(mesRef).padStart(2, '0');
        return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
    }

    // Dia 30: cobranças pós-vencimento ocorrem nos dias 1-7 do mês seguinte
    // Nesses dias, o ciclo de referência é o mês ANTERIOR
    if (diaVencimento === 30) {
        const diaHoje = agoraBR.getUTCDate();
        if (diaHoje <= 10) {
            const mesHoje = agoraBR.getUTCMonth() + 1;
            const anoHoje = agoraBR.getUTCFullYear();
            const mesRef = mesHoje === 1 ? 12 : mesHoje - 1;
            const anoRef = mesHoje === 1 ? anoHoje - 1 : anoHoje;
            const mm = String(mesRef).padStart(2, '0');
            return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
        }
    }

    // Dia 10 e 20: atraso/atraso_final/limite/reconquista/reconquista_final
    // disparam dentro do MESMO mes do vencimento (ex: dia 13 para data 10),
    // entao o ciclo de referencia e sempre o mes atual. getCicloAtual usa uma
    // logica defasada (tolerancia) feita pro status geral do cliente, nao
    // serve pra decidir qual cobranca disparar aqui.
    if (diaVencimento === 10 || diaVencimento === 20) {
        const mesRef = agoraBR.getUTCMonth() + 1;
        const anoRef = agoraBR.getUTCFullYear();
        const mm = String(mesRef).padStart(2, '0');
        return { mesRef, anoRef, chave: `${mm}/${anoRef}`, docId: `${mm}-${anoRef}` };
    }

    // Demais casos: usa a lógica de getCicloAtual
    return getCicloAtual(diaVencimento, agoraBR);
}

// Ciclo de referencia levando em conta config_cobranca customizada do
// cliente (dia_vencimento_customizado + offsets). Cliente sem essa config
// cai direto em getCicloAtual — comportamento legado, intocado.
function getCicloParaCliente(cliente, hoje = new Date()) {
    const agoraBR = new Date(hoje.getTime() - 3 * 60 * 60 * 1000);
    const config = cliente?.config_cobranca;
    if (!config) {
        // `hoje` cru de proposito: getCicloAtual faz a conversao pra BRT por
        // dentro. Passar `agoraBR` aqui descontava 3h DUAS vezes, e entre 03:00Z
        // e 06:00Z o ciclo calculado caia no dia anterior — o bastante pra virar
        // o mes de referencia nas bordas (dia 5 do ciclo 30, dia 15 do ciclo 10).
        return getCicloAtual(parseInt(cliente?.dia_vencimento) || 10, hoje);
    }
    const diaVenc = config.dia_vencimento_customizado || parseInt(cliente.dia_vencimento) || 10;
    const offsetsPositivos = (config.offsets || []).filter(o => o >= 0);
    const tolerancia = offsetsPositivos.length ? Math.max(...offsetsPositivos) : 5;
    return _cicloGenerico(diaVenc, tolerancia, agoraBR);
}

function deveSerCobrado(cliente, registro) {
    if (foraDoCiclo(cliente)) return false;
    if (cliente.status === 'promessa')  return false;
    if (!registro) return true;
    
    // CORRIGIDO: Verifica campo 'status' (string)
    if (registro.status === 'pago' || registro.status === 'isento') return false;
    return true;
}

// Ciclo que decide se o cliente esta em dia. Igual a getCicloAtual no
// vencimento 10 e 20 — nesses o vencimento e a tolerancia cabem no mesmo mes,
// entao "boleto da agenda" e "ultimo vencimento que passou" sao o mesmo ciclo.
// Difere so no 30. Ver o comentario de _cicloStatus30.
function getCicloStatus(diaVencimento, hoje = new Date()) {
    const agoraBR = new Date(hoje.getTime() - 3 * 60 * 60 * 1000);
    if (parseInt(diaVencimento) === 30) return _cicloStatus30(agoraBR);
    return getCicloAtual(diaVencimento, hoje);
}

// Versao que respeita config_cobranca, espelhando getCicloParaCliente.
function getCicloStatusParaCliente(cliente, hoje = new Date()) {
    if (cliente?.config_cobranca) return getCicloParaCliente(cliente, hoje);
    return getCicloStatus(parseInt(cliente?.dia_vencimento) || 10, hoje);
}

// Regua de inadimplencia do alerta do painel (/api/dashboard/alertas), dona unica:
// cliente 'pendente' cujo dia de hoje (BRT) passou de dia_vencimento + 3. A IA
// (services/iaWhatsapp/ferramentasPainel.js) conta pela mesma regua.
const TOLERANCIA_INADIMPLENTE_DIAS = 3;

/** Dias do mes de hoje (BRT) depois do dia de vencimento do cliente (negativo = ainda nao venceu). */
function diasAposVencimento(cliente, diaHojeBr) {
    const diaVenc = parseInt(cliente?.dia_vencimento) || 10;
    return diaHojeBr - diaVenc;
}

/** Inadimplente pela regua do dashboard: mais de 3 dias depois do vencimento. */
const inadimplentePeloDashboard = (cliente, diaHojeBr) => diasAposVencimento(cliente, diaHojeBr) > TOLERANCIA_INADIMPLENTE_DIAS;

module.exports = { diasAposVencimento, inadimplentePeloDashboard, TOLERANCIA_INADIMPLENTE_DIAS, calcularStatusCliente, getCicloAtual, getCicloStatus, getCicloStatusParaCliente, deveSerCobrado, getCicloCobranca, getCicloParaCliente, foraDoCiclo, estaCancelado, STATUS_FORA_DO_CICLO };