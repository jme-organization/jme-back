// services/sgpSyncService.js
'use strict';

// =====================================================
// SINCRONIZACAO SGP -> PAINEL
//
// O SGP e a fonte da verdade financeira: e la que o boleto e emitido e que o
// GerenciaNet da baixa sozinho quando o cliente paga. Este servico le os titulos
// por CPF e reflete a baixa aqui — status do cliente + historico do ciclo — pra
// que o painel pare de exigir registro manual nos dois lugares, e pra que a
// cobranca do WhatsApp nao va pra quem ja pagou.
//
// Direcao unica de proposito: SGP -> painel. O caminho inverso (dar baixa no SGP
// a partir do painel) depende do endpoint de liquidacao, que nao esta na doc
// publica; o token ja tem a permissao, falta o contrato da rota.
//
// O que este servico NUNCA faz:
// - nao desmarca pagamento. Se aqui esta pago e o SGP diz aberto, ele so REPORTA
//   a divergencia. Reverter baixa por leitura de API e como o dono descobre, no
//   pior dia do mes, que o painel apagou o registro do dinheiro que entrou em
//   especie e nunca foi lancado no SGP.
// - nao cria cliente. Os 700+ contratos do SGP que o dono nao controla aqui
//   continuam fora; so atualiza quem ja esta cadastrado no painel.
// - nao mexe em cliente cancelado ou bloqueado.
//
// Plano e as tres rodadas de revisao adversarial: .specs/planos/integracao-sgp.md
// =====================================================

const { FieldPath, FieldValue } = require('firebase-admin/firestore');
const { getCicloStatusParaCliente } = require('./statusService');
const sgp = require('./sgpService');
const carne = require('./carneService');
const baixa = require('./baixaService');

const CONCORRENCIA = 4;        // requisicoes simultaneas contra o SGP
const PAGINA = 100;            // clientes por pagina, dentro de cada base
const ESPERA_LOCK_MS = 60000;  // quanto o pre-disparo espera a rodada em curso

// Lock de processo. Timer, pre-disparo e botao manual nunca rodam juntos — mas
// quem chega depois ESPERA a rodada em curso terminar em vez de ser recusado:
// recusar o pre-disparo significaria cobrar com o dado velho que ele existe pra
// evitar.
let rodadaEmCurso = null;

// Mapa contrato do SGP -> cliente do painel, montado pela rodada COMPLETA e usado
// pela rodada RAPIDA. Fica em memoria de proposito: a rodada rapida roda de 3 em
// 3 minutos e nao pode pagar leitura do Firestore toda vez so pra saber de quem e
// o contrato. Some no restart, e a primeira rodada completa reconstroi.
let mapaContratos = new Map();
let mapaEm = null;

function deslocarCiclo(docId, meses) {
    const [mm, aaaa] = String(docId).split('-').map(Number);
    if (!mm || !aaaa) return null;
    const d = new Date(Date.UTC(aaaa, mm - 1 + meses, 1));
    return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

const cicloAnterior = (docId) => deslocarCiclo(docId, -1);
const cicloSeguinte = (docId) => deslocarCiclo(docId, 1);

async function emLotes(itens, tamanho, fn) {
    for (let i = 0; i < itens.length; i += tamanho) {
        await Promise.all(itens.slice(i, i + tamanho).map(fn));
    }
}

// Percorre os clientes por base, com where + limit + cursor. A regra da casa
// proibe `.get()` na colecao inteira, e paginar sem `where` continua sendo
// varredura: e a base que da o recorte.
async function carregarClientes(firebaseDb) {
    const basesSnap = await firebaseDb.collection('bases').get();
    const ids = basesSnap.docs.map(d => parseInt(d.id)).filter(n => !Number.isNaN(n));
    const clientes = [];

    for (const baseId of ids) {
        let cursor = null;
        for (;;) {
            let q = firebaseDb.collection('clientes')
                .where('base_id', '==', baseId)
                .orderBy(FieldPath.documentId())
                .limit(PAGINA);
            if (cursor) q = q.startAfter(cursor);

            const snap = await q.get();
            if (snap.empty) break;
            snap.docs.forEach(d => clientes.push({ id: d.id, ...d.data() }));
            if (snap.size < PAGINA) break;
            cursor = snap.docs[snap.docs.length - 1].id;
        }
    }
    return clientes;
}

async function executarRodada(firebaseDb, { simular }) {
    const inicio = Date.now();
    const agoraISO = new Date().toISOString();

    const relatorio = {
        em: agoraISO, simulado: simular,
        verificados: 0, baixados: 0, semCpf: 0, semCorrespondencia: 0,
        forDoCiclo: 0, erros: 0, cacheGravado: 0,
        divergencias: [], detalhes: [], semMatch: [], suspensos: [],
        conflitosIdentidade: [], cpfDivergente: [],
        // Carne acabando: sai de graca daqui. Os titulos de cada cliente ja
        // foram baixados nesta rodada — contar quantos ainda estao por vencer
        // nao custa nenhuma requisicao nova.
        carneAcabando: [],
    };

    // Base do SGP inteira em ~9 requisicoes, indexada por login PPPoE e por CPF.
    // Sai muito mais barato que consultar cliente a cliente, e e o que permite
    // casar por login — a chave que casa 70 de 70, contra 64 pelo CPF.
    const baseSgp = await sgp.baixarBaseClientes();
    if (!baseSgp) {
        console.error('⚠️ SGP nao devolveu a base de clientes — rodada abortada (nada e marcado como sem match)');
        return { erro: 'SGP nao respondeu a base de clientes', em: agoraISO };
    }
    const indice = sgp.indexarBase(baseSgp);

    const todos = await carregarClientes(firebaseDb);
    const candidatos = [];
    for (const c of todos) {
        if (c.status === 'cancelado' || c.status === 'bloqueado') { relatorio.forDoCiclo++; continue; }

        const identidade = sgp.resolverIdentidade(c, indice);

        // Identidade duvidosa NAO sincroniza e NAO alimenta o cache de cobranca:
        // um cadastro com o CPF de outra pessoa colocaria o boleto alheio na
        // mensagem do cliente. Vai pra tela, pro dono resolver.
        if (!identidade.confiavel) {
            relatorio.semCpf++;
            relatorio.semMatch.push({ id: c.id, nome: c.nome, motivo: identidade.motivo });
            if (identidade.clienteSgpSuspeito) {
                relatorio.conflitosIdentidade.push({
                    id: c.id, nome: c.nome, cpf: c.cpf || null,
                    noSgpEsseCpfEDe: identidade.clienteSgpSuspeito,
                });
            }
            continue;
        }

        // Divergencia de CPF com login casando: o login manda, e o CPF daqui
        // esta errado — reporta pra correcao, sem travar a sincronizacao.
        if (identidade.cpfDivergente) {
            relatorio.cpfDivergente.push({
                id: c.id, nome: c.nome, cpfPainel: c.cpf || null, cpfSgp: identidade.cpfSgp,
                nomeSgp: identidade.cliente.nome,
            });
        }

        if (identidade.contrato?.id) {
            mapaContratos.set(String(identidade.contrato.id), {
                id: c.id, nome: c.nome, dia_vencimento: c.dia_vencimento, status: c.status,
            });
        }
        candidatos.push({ ...c, _sgp: identidade });
    }

    await emLotes(candidatos, CONCORRENCIA, async (cliente) => {
        try {
            // CPF do SGP, nao o do painel: e a identidade ja confirmada por login.
            const titulos = await sgp.listarTitulos(cliente._sgp.cpfSgp || cliente.cpf);
            if (titulos === null) { relatorio.erros++; return; }
            // Carne emitido na Efi: fora das listas de renovacao do SGP (a baixa
            // e o resto da sincronizacao seguem normais).
            const carneNaEfi = carne.carneEmitidoPelaEfi(cliente);
            if (!titulos.length) {
                if (carneNaEfi) return;
                relatorio.semCorrespondencia++;
                relatorio.semMatch.push({ id: cliente.id, nome: cliente.nome, motivo: 'sem titulo no SGP' });
                return;
            }
            relatorio.verificados++;

            // Quantos meses de carne ainda restam? Quem esta acabando vai pra
            // tela — sem boleto futuro nao ha cobranca, nem PIX, nem baixa
            // automatica do GerenciaNet no mes que vem.
            const diagCarne = carne.diagnosticar(titulos);
            const contratoCliente = cliente._sgp.contrato || null;
            if (!carneNaEfi && diagCarne.futuros <= carne.LIMIAR_PADRAO) {
                relatorio.carneAcabando.push({
                    id: cliente.id,
                    nome: cliente.nome,
                    base_id: cliente.base_id ?? null,
                    contrato: cliente._sgp.contrato?.id ?? null,
                    cpf: cliente._sgp.cpfSgp || cliente.cpf || null,
                    futuros: diagCarne.futuros,
                    ultimoVencimento: diagCarne.ultimoVencimento,
                    vencidosEmAberto: diagCarne.vencidosEmAberto,
                    valorPadrao: diagCarne.valorPadrao,
                    // O valor do ULTIMO carne que teve baixa e a referencia que
                    // o dono usa. O do contrato e o que o SGP vai gerar de fato
                    // (mensalidade/avulsa/add nao aceita valor). Guardar os dois
                    // e o que permite a tela avisar quando eles nao batem.
                    valorUltimoPago: diagCarne.valorUltimoPago,
                    valorReferencia: diagCarne.valorReferencia,
                    ultimoPagoEm: diagCarne.ultimoPagoEm,
                    // O valor do plano mora em servicos[0].plano.descricao
                    // ("R$ 50,00 - Cabeado"), nao em contrato.plano — que nem
                    // existe. Enquanto isso estava errado o aviso de valor
                    // divergente nunca aparecia, porque o contrato vinha nulo.
                    valorContrato: carne.valorDoPlano(contratoCliente?.servicos?.[0]?.plano?.descricao),
                    formaCobranca: contratoCliente?.formaCobranca || null,
                });
            }

            // Ciclo de STATUS, nao o da agenda: quem vence dia 30 e pagou o
            // mes anterior tem que sair de 'pendente' no documento. Com
            // getCicloParaCliente o ciclo corrente virava o mes de hoje (ainda
            // a vencer), a baixa entrava so no historico e o documento ficava
            // 'pendente' pra sempre — foi o caso da Viviane em 07/09/2026.
            const cicloAtual = getCicloStatusParaCliente(cliente).docId;
            // Anterior: quem paga com atraso o mes fechado.
            // SEGUINTE: quem paga ADIANTADO. Caso real de 05/09/2026 — a Karen
            // quitou em 05/09 o boleto que vence 10/09, e como o ciclo corrente
            // dela so vira dia 15, o pagamento ficava invisivel pro painel. O
            // ciclo seguinte entra so no historico; `clientes.status` continua
            // mudando apenas pelo ciclo corrente.
            const ciclos = [cicloAtual, cicloAnterior(cicloAtual), cicloSeguinte(cicloAtual)].filter(Boolean);

            for (const docIdCiclo of ciclos) {
                const pagos = sgp.titulosPagosDoCiclo(titulos, docIdCiclo);
                const ehCicloCorrente = docIdCiclo === cicloAtual;

                if (pagos.length) {
                    await aplicarBaixa(firebaseDb, cliente, docIdCiclo, pagos, {
                        ehCicloCorrente, simular, agoraISO, relatorio,
                    });
                    continue;
                }

                // Nada pago neste ciclo. Se aqui consta pago e la esta aberto,
                // reporta — nunca reverte.
                if (!ehCicloCorrente) continue;
                const abertosDoCiclo = sgp.titulosAbertosDoCiclo(titulos, docIdCiclo);
                if (!abertosDoCiclo.length) continue;

                // So e divergencia se o titulo aberto JA VENCEU. Quem vence dia
                // 30 e pagou 30/08 aparece, em 06/09, com o titulo de 30/09
                // aberto — faltando 24 dias. Comparar isso com o 'pago' daqui
                // acusava divergencia em cliente que esta em dia nos DOIS lados,
                // e foi o que encheu a tela do dono em 06/09/2026.
                const vencidosDoCiclo = sgp.abertosVencidos(abertosDoCiclo);
                if (!vencidosDoCiclo.length) continue;

                const histDoc = await firebaseDb.collection('clientes').doc(cliente.id)
                    .collection('historico_pagamentos').doc(docIdCiclo).get().catch(() => null);
                const pagoAqui = cliente.status === 'pago' ||
                    (histDoc?.exists && ['pago', 'isento'].includes(histDoc.data().status));

                if (pagoAqui) {
                    relatorio.divergencias.push({
                        id: cliente.id, nome: cliente.nome, ciclo: docIdCiclo,
                        vencimento: vencidosDoCiclo[0].dataVencimento,
                        aqui: 'pago', noSgp: 'aberto',
                        documento: vencidosDoCiclo[0].numeroDocumento || vencidosDoCiclo[0].id,
                    });
                }
            }

            // Situacao do contrato: ja veio no indice, sem requisicao extra.
            // Suspensao vira AVISO com botao no painel — nunca bloqueio
            // automatico: bloquear e cancelar continuam sendo decisao do dono.
            const contrato = cliente._sgp.contrato;
            if (contrato?.status && contrato.status !== 'Ativo') {
                relatorio.suspensos.push({
                    id: cliente.id, base_id: cliente.base_id ?? null, nome: cliente.nome,
                    statusSgp: contrato.status, motivo: contrato.motivo_status || null,
                    statusAqui: cliente.status || null,
                });
            }

            // Cache do que esta em aberto, pra cobranca nao chamar o SGP no meio
            // do envio. Reescrito a cada rodada com a situacao atual; apagado so
            // quando nao sobrou nenhum aberto — apagar ao ver um titulo pago
            // derrubaria o cache de quem ainda deve outros.
            if (!simular) {
                const refCache = firebaseDb.collection('clientes').doc(cliente.id)
                    .collection('sgp').doc('titulo_aberto');
                const resumo = sgp.resumoAbertos(titulos);
                if (resumo) {
                    await refCache.set({ ...resumo, lido_em: agoraISO });
                    relatorio.cacheGravado++;
                } else {
                    await refCache.delete().catch(() => {});
                }
            }
        } catch (e) {
            relatorio.erros++;
            console.error(`⚠️ SGP sync (cliente ${cliente.id}): ${e.message}`);
        }
    });

    // A lista de carne acabando vira um documento so — o painel le UM doc em vez
    // de varrer a colecao de clientes.
    if (!simular) {
        relatorio.carneAcabando.sort((a, b) => (a.futuros - b.futuros)
            || String(a.ultimoVencimento || '').localeCompare(String(b.ultimoVencimento || '')));
        await carne.gravarRenovacao(firebaseDb, relatorio.carneAcabando)
            .catch(e => console.error(`⚠️ carne: nao consegui gravar a lista de renovacao: ${e.message}`));
    }

    mapaEm = agoraISO;
    relatorio.duracaoMs = Date.now() - inicio;
    console.log(`🔄 SGP sync: ${relatorio.verificados} verificados, ${relatorio.baixados} baixa(s)` +
        `${simular ? ' (simulacao)' : ''}, ${relatorio.divergencias.length} divergencia(s), ` +
        `${relatorio.semMatch.length} sem match, ${relatorio.erros} erro(s) em ` +
        `${Math.round(relatorio.duracaoMs / 1000)}s`);

    // Retrato da rodada, num documento so. A tela do SGP lia isto rodando a
    // sincronizacao INTEIRA de novo a cada abertura — 76 requisicoes e ~40s de
    // espera, toda vez que o dono entrava na pagina. Agora a rodada que ja
    // acontece sozinha deixa o resultado pronto, e a tela abre instantanea.
    if (!simular) {
        await firebaseDb.collection('config').doc('sgp_ultimo_resumo').set({
            em: agoraISO,
            divergencias: relatorio.divergencias.slice(0, 200),
            semMatch: relatorio.semMatch.slice(0, 200),
            suspensos: relatorio.suspensos.slice(0, 200),
            conflitosIdentidade: relatorio.conflitosIdentidade.slice(0, 200),
            cpfDivergente: relatorio.cpfDivergente.slice(0, 200),
            pendentesDeBaixa: relatorio.detalhes.slice(0, 200),
            duracao_ms: relatorio.duracaoMs,
        }).catch(e => console.error(`⚠️ SGP: nao consegui gravar o resumo: ${e.message}`));

        await firebaseDb.collection('sgp_sync_logs').add({
            em: agoraISO,
            duracao_ms: relatorio.duracaoMs,
            verificados: relatorio.verificados,
            baixados: relatorio.baixados,
            divergencias: relatorio.divergencias.length,
            sem_match: relatorio.semMatch.length,
            erros: relatorio.erros,
        }).catch(() => {});
    }

    return relatorio;
}

// Grava a baixa de um ciclo. Idempotente: `arrayUnion` nos ids dos titulos —
// `set(merge)` SUBSTITUI array, e a segunda baixa do mesmo ciclo apagaria a
// primeira (cliente com reemissao ou acordo tem dois titulos pagos no mes).
async function aplicarBaixa(firebaseDb, cliente, docIdCiclo, pagos, ctx) {
    const { ehCicloCorrente, simular, agoraISO, relatorio } = ctx;

    const histRef = firebaseDb.collection('clientes').doc(cliente.id)
        .collection('historico_pagamentos').doc(docIdCiclo);
    const histDoc = await histRef.get().catch(() => null);
    const registro = histDoc?.exists ? histDoc.data() : null;

    const jaRegistrados = new Set(registro?.sgp_titulos || []);
    const novos = pagos.filter(t => !jaRegistrados.has(t.id));
    const jaPagoAqui = registro && ['pago', 'isento'].includes(registro.status);
    const statusJaCerto = !ehCicloCorrente || cliente.status === 'pago';

    if (!novos.length && jaPagoAqui && statusJaCerto) return;   // nada mudou

    const principal = pagos[pagos.length - 1];   // o mais recente do ciclo
    const registrar = () => {
        relatorio.baixados++;
        relatorio.detalhes.push({
            id: cliente.id, nome: cliente.nome, ciclo: docIdCiclo,
            cicloCorrente: ehCicloCorrente,
            vencimento: principal.dataVencimento,
            pagoEm: principal.dataPagamento || null,
            valor: principal.valorPago || principal.valor || null,
            forma: principal.formaPagamento || null,
        });
    };
    if (simular) { registrar(); return; }

    // A escrita mora na baixa comum (services/baixaService.js): historico e
    // status no MESMO commit. `clientes.status` so muda pelo ciclo CORRENTE —
    // titulo antigo pago entra no historico e para por ali, senao o painel diria
    // "pago" com o mes atual em aberto.
    const r = await baixa.aplicarPagamento(firebaseDb, {
        clienteId: cliente.id,
        cicloId: docIdCiclo,
        origem: 'sgp',
        forma: (principal.formaPagamento || 'sgp').toLowerCase(),
        valorPago: principal.valorPago || principal.valor || null,
        pagoEm: principal.dataPagamento
            ? new Date(`${principal.dataPagamento}T12:00:00.000Z`).toISOString()
            : agoraISO,
        referencia: principal.id ?? null,
        ehCicloStatus: ehCicloCorrente,
        extrasHistorico: {
            sgp_titulos: FieldValue.arrayUnion(...pagos.map(t => t.id)),
            sgp_usuario_baixa: principal.usuario_baixa || null,
            sincronizado_em: agoraISO,
        },
        extrasCliente: {
            sgp_contrato: principal.clienteContrato || null,
            sgp_sync_em: agoraISO,
        },
        agoraISO,
    });
    // Ciclo ja pago pela Efi: virou alerta de pago em dobro, nao baixa.
    if (r.resultado === 'aplicado') registrar();
}

/**
 * RODADA RAPIDA — "quem pagou desde ontem?" em UMA requisicao ao SGP.
 *
 * A rodada completa custa 76 requisicoes (a base + os titulos de cada cliente) e
 * por isso roda de 30 em 30 min; nesse intervalo o dono dava baixa no SGP e o
 * painel ficava para tras — aconteceu com a Karen e com a Bruna Barros em
 * 05/09/2026. Esta aqui pergunta so o que mudou: `status: 'pagos'` +
 * `data_pagamento_inicio`, a base inteira de uma vez, e aplica as baixas.
 *
 * Casa pelo ID do CONTRATO, que veio junto com o titulo (`clienteContrato`) e
 * que a rodada completa ja resolveu por login PPPoE — nao repete o casamento por
 * CPF, que foi o que trocou uma cliente por outra.
 */
async function sincronizarPagamentosRecentes(firebaseDb, { horas = 48 } = {}) {
    if (!sgp.sgpAtivo()) return { desligado: true };
    if (!mapaContratos.size) return { semMapa: true, motivo: 'aguardando a primeira rodada completa' };

    const agoraISO = new Date().toISOString();
    const brt = (ms) => new Date(ms - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    const inicio = brt(Date.now() - horas * 3600 * 1000);
    const fim = brt(Date.now() + 24 * 3600 * 1000);      // margem: fuso do SGP

    const titulos = await sgp.listarPagamentosPorData(inicio, fim);
    if (!titulos) return { erro: 'SGP nao respondeu' };

    const relatorio = { em: agoraISO, lidos: titulos.length, baixados: 0, detalhes: [], ignorados: 0 };

    for (const titulo of titulos) {
        const alvo = mapaContratos.get(String(titulo.clienteContrato));
        if (!alvo) { relatorio.ignorados++; continue; }     // contrato que o painel nao controla
        if (titulo.status !== sgp.TITULO_PAGO) continue;
        // Bloqueado e cancelado ficam fora aqui tambem, como na rodada completa:
        // o mapa pode ter ate 30 min de idade, mas quem bloqueou foi o dono e o
        // robo nao desfaz decisao dele por conta propria.
        if (alvo.status === 'bloqueado' || alvo.status === 'cancelado') { relatorio.ignorados++; continue; }

        const docIdCiclo = sgp.cicloDoTitulo(titulo);
        if (!docIdCiclo) continue;

        const cliente = { id: alvo.id, nome: alvo.nome, dia_vencimento: alvo.dia_vencimento, status: alvo.status };
        const cicloCorrente = getCicloStatusParaCliente(cliente).docId;

        await aplicarBaixa(firebaseDb, cliente, docIdCiclo, [titulo], {
            ehCicloCorrente: docIdCiclo === cicloCorrente,
            simular: false, agoraISO, relatorio,
        });
        if (docIdCiclo === cicloCorrente) alvo.status = 'pago';   // mapa acompanha
    }

    if (relatorio.baixados) {
        console.log(`⚡ SGP rapido: ${relatorio.baixados} baixa(s) de ${relatorio.lidos} pagamento(s) lidos`);
    }
    return relatorio;
}

/**
 * Roda a sincronizacao. Se ja houver uma rodada em curso, ESPERA por ela (ate
 * ESPERA_LOCK_MS) e devolve o resultado dela, em vez de recusar.
 */
async function sincronizarBaixas(firebaseDb, { simular = false } = {}) {
    if (!sgp.sgpAtivo()) {
        return { desligado: true, motivo: 'SGP_APP/SGP_TOKEN ausentes ou SGP_URL invalida' };
    }

    if (rodadaEmCurso) {
        const espera = new Promise(r => setTimeout(() => r({ esperaEstourou: true }), ESPERA_LOCK_MS));
        const resultado = await Promise.race([rodadaEmCurso.catch(() => ({ erroNaRodada: true })), espera]);
        if (!resultado?.esperaEstourou) return { ...resultado, reaproveitado: true };
        return { esperaEstourou: true, motivo: 'rodada anterior passou de 60s' };
    }

    rodadaEmCurso = executarRodada(firebaseDb, { simular });
    try {
        return await rodadaEmCurso;
    } finally {
        rodadaEmCurso = null;
    }
}

/**
 * Sobe pro SGP uma baixa que nasceu no painel (dinheiro na mao, PIX na chave da
 * empresa). E a UNICA operacao que escreve no financeiro de producao.
 *
 * Regras que a tornam segura:
 * - so age com identidade confirmada por login PPPoE (CPF sozinho nao basta —
 *   liquidar titulo da pessoa errada e pior que nao liquidar);
 * - so liquida titulo ABERTO do ciclo que o dono baixou;
 * - nunca desfaz a baixa local: falhou aqui, a baixa continua valendo no painel e
 *   vira pendencia com botao de reenviar.
 *
 * @param {string} docIdCiclo  'MM-AAAA' do ciclo que o dono deu baixa
 * @returns {Object} { ok, motivo?, tituloId?, protocolo? }
 */
async function liquidarNoSgp(clienteId, docIdCiclo, formaPagamento) {
    const { db: firebaseDb } = require('../config/firebase');
    if (!sgp.sgpAtivo()) return { ok: false, motivo: 'integracao desligada' };

    const doc = await firebaseDb.collection('clientes').doc(clienteId).get();
    if (!doc.exists) return { ok: false, motivo: 'cliente nao encontrado' };
    const cliente = { id: doc.id, ...doc.data() };

    // O mapa do sync guarda contrato -> cliente; aqui precisamos do caminho
    // inverso, entao resolvemos a identidade na hora (uma chamada, so quando o
    // dono da baixa).
    const baseSgp = await sgp.baixarBaseClientes();
    if (!baseSgp) return { ok: false, motivo: 'SGP nao respondeu a base de clientes' };
    const identidade = sgp.resolverIdentidade(cliente, sgp.indexarBase(baseSgp));
    if (!identidade.confiavel || identidade.via !== 'login') {
        return { ok: false, motivo: identidade.motivo || 'identidade so confirmada por CPF — nao liquido sem login PPPoE' };
    }

    const titulos = await sgp.listarTitulos(identidade.cpfSgp);
    if (!titulos) return { ok: false, motivo: 'nao consegui ler os titulos no SGP' };

    const abertos = sgp.titulosAbertosDoCiclo(titulos, docIdCiclo);
    if (!abertos.length) {
        const jaPago = sgp.titulosPagosDoCiclo(titulos, docIdCiclo);
        return jaPago.length
            ? { ok: true, jaEstavaPago: true, tituloId: jaPago[0].id }
            : { ok: false, motivo: `nenhum titulo em aberto no ciclo ${docIdCiclo}` };
    }
    if (abertos.length > 1) {
        return { ok: false, motivo: `ha ${abertos.length} titulos abertos no ciclo ${docIdCiclo} — liquidar qual e decisao humana` };
    }

    const titulo = abertos[0];
    const r = await sgp.liquidarTitulo(titulo.id, {
        valorPago: titulo.valorCorrigido || titulo.valor,
        formaPagamento,
        observacao: `Baixa pelo painel JME (${cliente.nome})`,
    });
    if (!r.ok) return { ok: false, motivo: r.erro, tituloId: titulo.id };

    return {
        ok: true,
        tituloId: titulo.id,
        documento: titulo.numeroDocumento || null,
        valor: titulo.valorCorrigido || titulo.valor,
        protocolo: r.dados?.protocolo || null,
    };
}

/**
 * Titulo em aberto do cliente pra mensagem de cobranca, lido do CACHE gravado
 * pela sincronizacao — nunca da API, que colocaria ate 20s de espera dentro do
 * laco de envio. Cache com mais de `maxIdadeH` horas e ignorado, e a cobranca
 * cai no texto padrao.
 */
async function tituloParaCobranca(firebaseDb, clienteId, maxIdadeH = 6) {
    try {
        const doc = await firebaseDb.collection('clientes').doc(clienteId)
            .collection('sgp').doc('titulo_aberto').get();
        if (!doc.exists) return null;
        const dados = doc.data();
        const idadeH = (Date.now() - new Date(dados.lido_em).getTime()) / 3600000;
        if (!Number.isFinite(idadeH) || idadeH > maxIdadeH) return null;
        return dados;
    } catch (_) {
        return null;
    }
}

module.exports = { carregarClientes, sincronizarBaixas, sincronizarPagamentosRecentes, liquidarNoSgp, tituloParaCobranca, cicloAnterior, cicloSeguinte };
