// services/sgpService.js
'use strict';

// =====================================================
// SGP (TSMX) — o sistema onde a provedora vive de verdade
//
// O SGP e quem emite boleto, recebe do GerenciaNet e da baixa. Este painel e a
// camada de operacao (cobranca por WhatsApp, promessas, chamados). Ate 05/09/2026
// o dono registrava pagamento NOS DOIS lugares na mao — e as duas bases divergiam
// em silencio: um cliente aparecia `promessa` aqui com o titulo ja pago la.
//
// Autenticacao: `app` + `token` gerados em Administracao > Integracoes > Tokens.
// Vao no CORPO da requisicao (nao em header), junto com os filtros. Sem as duas
// variaveis de ambiente o servico fica desligado e todo mundo que chama recebe
// null — nada quebra, so nao sincroniza.
//
// Endpoints usados (os unicos publicados que interessam aqui):
//   POST /api/ura/clientes/  — cliente + contratos + servicos, filtro por cpfcnpj
//   POST /api/ura/titulos/   — titulos do cliente: status, valor, vencimento,
//                              dataPagamento, formaPagamento, link do boleto,
//                              linha digitavel e PIX copia-e-cola
//
// Plano e revisao adversarial: .specs/planos/integracao-sgp.md
// =====================================================

const sgpGate = require('./sgpGate');

const TIMEOUT_MS = 20000;
const HOST_PERMITIDO = /(^|\.)sgp\.tsmx\.com\.br$/i;

// Estados de titulo que o SGP devolve. So 'pago' vira baixa aqui; 'aberto' e
// divida; qualquer outro (cancelado, e o que aparecer amanha) fica fora dos dois
// caminhos de proposito — pagamento parcial, estorno e renegociacao nao podem
// virar 'pago' cegamente.
const TITULO_PAGO = 'pago';
const TITULO_ABERTO = 'aberto';

let urlValidada = null;   // memoiza o resultado da validacao (e o aviso no log)

// URL so pode ser HTTPS e so pode apontar pro SGP. Sem isso, uma variavel de
// ambiente trocada manda `app`+`token` pra qualquer host que alguem escrever.
function urlBase() {
    if (urlValidada !== null) return urlValidada;

    const bruta = String(process.env.SGP_URL || '').trim().replace(/\/+$/, '');
    if (!bruta) {
        // Sem padrao de proposito: a URL do SGP e do provedor e vai no .env.
        console.error('⚠️ SGP_URL nao definida — integracao com o SGP desligada');
        urlValidada = '';
        return urlValidada;
    }
    try {
        const u = new URL(bruta);
        if (u.protocol !== 'https:') {
            console.error('⚠️ SGP_URL precisa ser https — integracao desligada');
            urlValidada = '';
        } else if (!HOST_PERMITIDO.test(u.hostname)) {
            console.error(`⚠️ SGP_URL aponta pra host fora do SGP (${u.hostname}) — integracao desligada`);
            urlValidada = '';
        } else {
            urlValidada = `${u.origin}`;
        }
    } catch (_) {
        console.error('⚠️ SGP_URL invalida — integracao desligada');
        urlValidada = '';
    }
    return urlValidada;
}

function sgpAtivo() {
    return Boolean(process.env.SGP_APP && process.env.SGP_TOKEN && urlBase());
}

// CPF do nosso banco vem sujo: veio de planilha e tem caso com ':' na frente
// (ex.: ':52998224725'). O SGP aceita so digitos.
// Revisao do PR #79, item 12: CNPJ alfanumerico da Receita fica com as letras
// (mesma regra do cadastro); o resto vira so digitos, como antes.
function normalizarCpf(valor) {
    const doc = require('./cadastro/modelo').normalizarDocumento(valor);
    return (doc.length === 11 || doc.length === 14) ? doc : null;
}

// Nenhum log daqui imprime corpo de requisicao ou resposta: ali moram `app`,
// `token`, CPF, codigo PIX e link de boleto. Log tem caminho, status e o tempo.
async function chamar(caminho, filtros = {}) {
    const base = urlBase();
    const app = process.env.SGP_APP;
    const token = process.env.SGP_TOKEN;
    if (!base || !app || !token) return null;

    // O portao e compartilhado com a operacao de ONU (`services/fttxService.js`),
    // que tem chamada de 13 segundos. Sem isso, uma consulta de FTTH cai em cima
    // da rodada de cobranca usando o mesmo token. Ver `services/sgpGate.js`.
    return sgpGate.entrar(`sgp ${caminho}`, () => chamarSemPortao(caminho, filtros, base, app, token));
}

async function chamarSemPortao(caminho, filtros, base, app, token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const resp = await fetch(`${base}${caminho}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app, token, ...filtros }),
            signal: controller.signal,
        });
        if (!resp.ok) {
            // 401/403 aqui e app/token errado ou token inativo no SGP.
            console.error(`⚠️ SGP ${caminho} respondeu HTTP ${resp.status}`);
            return { _httpErro: resp.status };
        }
        // 202 Accepted da liquidacao vem com corpo VAZIO. Ler json() falhava e o
        // servico tratava como erro — em 05/09/2026 isso fez a primeira baixa real
        // ser reportada como falha DEPOIS de ter sido aplicada no SGP. Corpo vazio
        // com status 2xx e sucesso.
        const texto = await resp.text().catch(() => '');
        if (!texto.trim()) return { _vazio: true, _status: resp.status };
        try { return JSON.parse(texto); } catch (_) { return { _naoJson: true, _status: resp.status }; }
    } catch (e) {
        console.error(`⚠️ SGP ${caminho} falhou: ${e.name === 'AbortError' ? 'timeout' : e.name}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Baixa a base de clientes do SGP inteira (835 hoje), paginando de 100 em 100 —
 * `limit` no corpo faz o endpoint devolver zero, so `offset` funciona.
 *
 * Vale muito mais a pena que consultar cliente a cliente: 9 requisicoes trazem
 * nome, CPF, contrato, status e LOGIN PPPoE de todo mundo.
 */
async function baixarBaseClientes() {
    const todos = [];
    let offset = 0;
    for (let pagina = 0; pagina < 50; pagina++) {          // teto de seguranca
        const dados = await chamar('/api/ura/clientes/', { offset });
        // Erro HTTP nao pode virar "base vazia": sem isso, um SGP fora do ar faria
        // a rodada completa achar que NINGUEM casa e encher a tela de conflito.
        if (!dados || dados._httpErro) return todos.length ? todos : null;
        const lote = dados.clientes || [];
        todos.push(...lote);
        offset += lote.length;
        if (!lote.length || offset >= (dados?.paginacao?.total || 0)) break;
    }
    return todos;
}

/**
 * Indice de busca do SGP: por login PPPoE e por CPF.
 *
 * O login e a chave boa. Medido em 05/09/2026: casa 70 de 70 clientes do painel,
 * contra 64 pelo CPF — e nao depende de digitacao, porque e o mesmo login que
 * autentica a conexao do cliente. No painel ele mora no campo `senha`
 * (heranca da planilha: "marlenec", "diogosilvac").
 */
function indexarBase(clientesSgp) {
    const porLogin = new Map();
    const porCpf = new Map();

    for (const cliente of clientesSgp || []) {
        const cpf = normalizarCpf(cliente.cpfcnpj);
        if (cpf && !porCpf.has(cpf)) porCpf.set(cpf, { cliente, contrato: cliente.contratos?.[0] || null });

        for (const contrato of cliente.contratos || []) {
            const logins = [contrato.contratoCentralLogin, ...(contrato.servicos || []).map(s => s.login)];
            for (const login of logins.filter(Boolean)) {
                const chave = String(login).toLowerCase().replace(/\s+/g, '');
                const jaTem = porLogin.get(chave);
                if (!jaTem) { porLogin.set(chave, { cliente, contrato }); continue; }
                // Mesmo login em clientes DIFERENTES: no SGP existem cinco casos
                // (medido em 05/09/2026, ex.: 'lucianaf' em duas pessoas). Pegar o
                // primeiro em silencio repetiria o erro do CPF — o login vira
                // ambiguo e nao identifica ninguem.
                if (jaTem.cliente?.id !== cliente.id) {
                    porLogin.set(chave, { ambiguo: true, nomes: [jaTem.cliente?.nome, cliente.nome] });
                }
            }
        }
    }
    return { porLogin, porCpf };
}

/**
 * Quem e este cliente do painel dentro do SGP — e da pra confiar na resposta?
 *
 * Ordem: login PPPoE primeiro; CPF so vale se o NOME tambem bater.
 *
 * O motivo esta escrito com sangue: em 05/09/2026 o cadastro da Marlene tinha o
 * CPF da Diana (cliente cancelada), e casar so por CPF encheu o cache de cobranca
 * da Marlene com cinco boletos da Diana. Um disparo teria mandado pra ela o
 * boleto e o PIX de outra pessoa.
 */
function resolverIdentidade(clientePainel, indice) {
    const login = String(clientePainel?.senha || '').toLowerCase().replace(/\s+/g, '');
    const achadoLogin = login ? indice.porLogin.get(login) : null;
    const porLogin = achadoLogin?.ambiguo ? null : achadoLogin;

    if (achadoLogin?.ambiguo) {
        return {
            confiavel: false,
            motivo: `o login "${login}" existe em mais de um cliente no SGP (${achadoLogin.nomes.filter(Boolean).join(' / ')})`,
        };
    }

    if (porLogin) {
        const cpfPainel = normalizarCpf(clientePainel.cpf);
        const cpfSgp = normalizarCpf(porLogin.cliente.cpfcnpj);
        return {
            ...porLogin,
            via: 'login',
            confiavel: true,
            cpfDivergente: Boolean(cpfPainel && cpfSgp && cpfPainel !== cpfSgp),
            cpfSgp,
        };
    }

    const cpf = normalizarCpf(clientePainel?.cpf);
    const porCpf = cpf ? indice.porCpf.get(cpf) : null;
    if (!porCpf) return { confiavel: false, motivo: 'sem login nem CPF que casem no SGP' };

    if (!nomesBatem(clientePainel.nome, porCpf.cliente.nome)) {
        return {
            confiavel: false,
            motivo: `o CPF ${clientePainel.cpf} pertence a "${porCpf.cliente.nome}" no SGP`,
            clienteSgpSuspeito: porCpf.cliente.nome,
        };
    }
    return { ...porCpf, via: 'cpf', confiavel: true, cpfSgp: cpf };
}

/** Cliente do SGP pelo CPF/CNPJ. Devolve o primeiro encontrado ou null. */
async function buscarCliente(cpf) {
    const cpfcnpj = normalizarCpf(cpf);
    if (!cpfcnpj) return null;
    const dados = await chamar('/api/ura/clientes/', { cpfcnpj });
    return dados?.clientes?.[0] || null;
}

/**
 * Titulos (boletos) do cliente. Vem o historico inteiro — um cliente de 2024
 * devolve 43 titulos — entao quem chama filtra o que interessa. Nao ha filtro de
 * periodo documentado; perguntar ao suporte e pendencia do plano.
 */
async function listarTitulos(cpf) {
    const cpfcnpj = normalizarCpf(cpf);
    if (!cpfcnpj) return null;
    const dados = await chamar('/api/ura/titulos/', { cpfcnpj });
    if (!dados || dados._httpErro) return null;
    return Array.isArray(dados.titulos) ? dados.titulos : null;
}

/**
 * Titulos PAGOS num intervalo de datas — a base inteira numa requisicao.
 *
 * Descoberto na coleccao Postman oficial do SGP: `/api/ura/titulos/`
 * aceita `status: 'pagos'` e `data_pagamento_inicio/fim`. Com isso a pergunta
 * "quem pagou desde ontem?" custa UMA chamada, em vez de uma por cliente — e o
 * painel pode saber do pagamento em minutos, nao em meia hora.
 *
 * `limit` maximo e 250; paginamos por `offset` quando passar disso.
 */
async function listarPagamentosPorData(dataInicio, dataFim) {
    const todos = [];
    let offset = 0;
    for (let pagina = 0; pagina < 40; pagina++) {
        const dados = await chamar('/api/ura/titulos/', {
            status: 'pagos',
            data_pagamento_inicio: dataInicio,
            data_pagamento_fim: dataFim,
            limit: 250,
            offset,
        });
        if (!dados || dados._httpErro) return todos.length ? todos : null;   // erro: nao mente
        const lote = dados.titulos || [];
        todos.push(...lote);
        offset += lote.length;
        if (!lote.length || offset >= (dados.paginacao?.total || 0)) break;
    }
    return todos;
}

// Ponto de recebimento onde as baixas do painel entram. E o caixa que o dono usa
// pros clientes dele (`GerenciaNet | cc: 158630-1`, id 2 em /api/ura/pontosrecebimentos/).
const PONTO_RECEBIMENTO_PADRAO = 2;

// O SGP aceita a forma de pagamento como texto livre, mas o painel usa rotulos
// proprios. Traduzimos o que da, e o resto vai como veio.
function formaPagamentoSgp(forma) {
    const f = String(forma || '').toLowerCase();
    if (f.includes('pix')) return 'PIX';
    if (f.includes('dinheiro') || f.includes('especie')) return 'DINHEIRO';
    if (f.includes('cart')) return 'CARTAO';
    if (f.includes('transfer') || f.includes('ted') || f.includes('deposito')) return 'TRANSFERENCIA';
    return forma ? String(forma).toUpperCase().slice(0, 30) : 'DINHEIRO';
}

/**
 * LIQUIDA um titulo no SGP — a unica operacao desta integracao que ESCREVE no
 * financeiro de producao. Usada quando o dinheiro entrou fora do boleto (dinheiro
 * na mao, PIX na chave da empresa) e o dono deu baixa no painel.
 *
 * `valor_pago` vai com o valor CORRIGIDO do titulo, nao com o que o cliente
 * entregou: mandar menos deixaria o resto em aberto como liquidacao parcial, e a
 * decisao do dono foi "baixa e baixa, sem frescura de valor" — o titulo fecha
 * inteiro, como ele ja fazia na mao.
 *
 * Devolve { ok, dados } ou { ok:false, erro }. Nunca lanca.
 */
async function liquidarTitulo(tituloId, { valorPago, dataPagamento, formaPagamento, observacao } = {}) {
    if (!tituloId) return { ok: false, erro: 'titulo sem id' };
    if (!(Number(valorPago) > 0)) return { ok: false, erro: 'valor_pago precisa ser maior que zero' };

    const hojeBRT = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    const corpo = {
        data_pagamento: dataPagamento || hojeBRT,
        valor_pago: Number(Number(valorPago).toFixed(2)),
        forma_pagamento: formaPagamentoSgp(formaPagamento),
        ponto_recebimento: PONTO_RECEBIMENTO_PADRAO,
        observacao: observacao || 'Baixa pelo painel JME',
    };

    const resposta = await chamar(`/api/banco/titulo/${tituloId}/baixar/`, corpo);
    if (!resposta) return { ok: false, erro: 'SGP nao respondeu' };
    if (resposta._httpErro) {
        // 404 aqui quer dizer "esse titulo nao esta aberto" — inclusive quando ele
        // acabou de ser pago. 403 e falta da permissao "Permite Baixar Titulo".
        const mapa = { 404: 'titulo nao esta em aberto no SGP', 403: 'token sem permissao de baixar titulo' };
        return { ok: false, erro: mapa[resposta._httpErro] || `SGP respondeu HTTP ${resposta._httpErro}`, http: resposta._httpErro };
    }

    // O SGP responde formatos diferentes conforme a versao; tratamos como sucesso
    // quando ele nao devolve erro explicito.
    const erro = resposta.erro || resposta.error || resposta.detail ||
        (resposta.status === 0 && resposta.msg ? resposta.msg : null);
    if (erro) return { ok: false, erro: String(erro).slice(0, 200), dados: resposta };
    return { ok: true, dados: resposta };
}

/**
 * Ciclo (docId do historico_pagamentos) a que um titulo pertence — derivado do
 * VENCIMENTO do proprio titulo, nunca da data de hoje. Quem paga o boleto de
 * agosto em setembro tem que cair em '08-2026'; usar a data corrente jogaria a
 * baixa no mes errado.
 *
 * Vale porque os tres ciclos de statusService.js indexam o historico por
 * MM-YYYY do mes de vencimento.
 */
function cicloDoTitulo(titulo) {
    const venc = String(titulo?.dataVencimento || '');
    const m = venc.match(/^(\d{4})-(\d{2})-\d{2}$/);
    return m ? `${m[2]}-${m[1]}` : null;
}

/** Titulos pagos de um ciclo (o SGP pode ter mais de um: reemissao, acordo). */
function titulosPagosDoCiclo(titulos, docIdCiclo) {
    if (!Array.isArray(titulos) || !docIdCiclo) return [];
    return titulos.filter(t => t.status === TITULO_PAGO && cicloDoTitulo(t) === docIdCiclo);
}

/** Titulos em aberto de um ciclo. */
function titulosAbertosDoCiclo(titulos, docIdCiclo) {
    if (!Array.isArray(titulos) || !docIdCiclo) return [];
    return titulos.filter(t => t.status === TITULO_ABERTO && cicloDoTitulo(t) === docIdCiclo);
}

/**
 * Retrato dos titulos em aberto, do jeito que a mensagem de cobranca precisa:
 * quantos sao, quanto somam e qual e o mais antigo (o que quita primeiro).
 * Devolve null quando nao ha nenhum aberto.
 *
 * SO CONTA O QUE JA VENCEU. Descoberto testando contra a base real em
 * 05/09/2026: o SGP emite o carne inteiro de uma vez, e um cliente de carne
 * aparece com 10 titulos "abertos" — com vencimento ate 2027. Somar tudo faria a
 * cobranca dizer "10 mensalidades em aberto, total R$ 500" pra quem nao deve
 * nada. Boleto futuro nao e divida; e agenda.
 *
 * Quando nada venceu, devolve o proximo a vencer com quantidade 1 — e o caso do
 * lembrete, que sai um dia ANTES do vencimento e precisa do boleto na mao.
 */
function resumoAbertos(titulos, hojeISO = null) {
    if (!Array.isArray(titulos)) return null;
    const hoje = hojeISO || new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];

    const abertos = titulos
        .filter(t => t.status === TITULO_ABERTO)
        .sort((a, b) => String(a.dataVencimento).localeCompare(String(b.dataVencimento)));
    if (!abertos.length) return null;

    const vencidos = abertos.filter(t => String(t.dataVencimento) <= hoje);
    const emCobranca = vencidos.length ? vencidos : [abertos[0]];

    const maisAntigo = emCobranca[0];
    const total = emCobranca.reduce((soma, t) => soma + (Number(t.valorCorrigido || t.valor) || 0), 0);

    return {
        quantidade: emCobranca.length,
        vencidos: vencidos.length,
        total: Math.round(total * 100) / 100,
        maisAntigo: {
            id: maisAntigo.id,
            documento: maisAntigo.numeroDocumento || null,
            valor: Number(maisAntigo.valorCorrigido || maisAntigo.valor) || null,
            vencimento: maisAntigo.dataVencimento || null,
            link: maisAntigo.link_cobranca || maisAntigo.link || null,
            pix: maisAntigo.codigoPix || null,
            linhaDigitavel: maisAntigo.linhaDigitavel || null,
        },
    };
}

// Nome do painel e nome do SGP sao a MESMA pessoa?
//
// Existe porque o CPF sozinho nao prova identidade — ele prova o que esta
// digitado. Em 05/09/2026, o cadastro da Marlene no painel tinha o CPF da Diana
// (cliente cancelada), e o sync casou as duas: o cache de cobranca da Marlene
// ficou com CINCO boletos da Diana. Um disparo teria mandado pra Marlene o
// boleto e o PIX de outra pessoa.
//
// Criterio: primeiro nome igual E pelo menos um sobrenome em comum. Passa em
// "Suelany E. Ferreira dos Santos" x "SUELANE E. FERREIRA DOS SANTOS" (grafia) e
// reprova "MARLENE LUIZ DE SOUZA" x "DIANA DA SILVA GOMES". Apelido ("marquinhos"
// x "MARCOS ANTONIO...") tambem reprova — de proposito: reprovar manda pra
// conferencia humana, e o dono confirma uma vez.
function nomesBatem(nomeA, nomeB) {
    const limpa = (v) => String(v || '')
        .toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

    // Particulas e iniciais nao identificam ninguem.
    const partes = (v) => limpa(v).split(' ').filter(x => x.length > 2 &&
        !['de', 'da', 'do', 'das', 'dos'].includes(x));

    const a = partes(nomeA), b = partes(nomeB);
    if (!a.length || !b.length) return false;

    // Primeiro nome: tolera uma letra de diferenca (Suelany/Suelane).
    if (!parecido(a[0], b[0])) return false;
    if (a.length === 1 || b.length === 1) return true;

    return a.slice(1).some(x => b.slice(1).some(y => parecido(x, y)));
}

// Distancia de edicao 1 — troca/insercao/remocao de uma letra.
function parecido(a, b) {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, erros = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i++; j++; continue; }
        if (++erros > 1) return false;
        if (a.length > b.length) i++;
        else if (b.length > a.length) j++;
        else { i++; j++; }
    }
    return erros + (a.length - i) + (b.length - j) <= 1;
}


/**
 * Gera a mensalidade de um mes para um contrato — e o que faz o carne continuar.
 *
 * `POST /api/ura/cliente/mensalidade/avulsa/add/` com { contrato, ano, mes }.
 * O VALOR nao vai na chamada: quem manda e o contrato no SGP, entao a
 * mensalidade nova nasce igual as que ja foram pagas.
 *
 * ESCRITA DE VERDADE: cria documento financeiro no nome do cliente. Nunca usar
 * pra "ver o que acontece" — a licao de 05/09/2026 custou uma liquidacao real.
 */
async function gerarMensalidade(contratoId, ano, mes, { gerarPix = true } = {}) {
    if (!contratoId || !ano || !mes) return { ok: false, erro: 'contrato, ano e mes sao obrigatorios' };

    const dados = await chamar('/api/ura/cliente/mensalidade/avulsa/add/', {
        contrato: contratoId,
        ano: Number(ano),
        mes: Number(mes),
        ignorar_titulos_cancelados: 1,
        ...(gerarPix ? { gerar_pix: 1 } : {}),
    });

    if (!dados) return { ok: false, erro: 'sem resposta do SGP (timeout ou rede)' };
    if (dados._httpErro) return { ok: false, erro: `SGP respondeu HTTP ${dados._httpErro}` };
    // 2xx com corpo vazio e sucesso — mesma armadilha da liquidacao, que em
    // 05/09/2026 fez a primeira baixa real ser reportada como falha DEPOIS de
    // aplicada. Corpo vazio com status 2xx nunca e erro.
    if (dados._vazio) return { ok: true, tituloId: null, respostaVazia: true };
    if (dados.status && String(dados.status).toLowerCase().includes('erro')) {
        return { ok: false, erro: dados.msg || dados.mensagem || 'SGP recusou a geracao' };
    }
    return {
        ok: true,
        tituloId: dados.titulo_id || dados.id || dados.fatura || null,
        resposta: dados.msg || dados.mensagem || null,
    };
}

/**
 * Carne completo do cliente: todos os titulos validos com vencimento, valor,
 * linha digitavel, PIX e link — e o que vai junto das boas-vindas.
 *
 * `faturas_abertas_todas` traz o carne inteiro (nao so o vencido), `link_pdf`
 * faz o link terminar em .pdf, e `nao_gerar_os` evita abrir uma ocorrencia no
 * SGP a cada consulta (senao o historico do cliente enche de "2a via").
 */
async function carneCompleto({ cpf = null, contrato = null }) {
    const filtros = { faturas_abertas_todas: 1, link_pdf: 1, nao_gerar_os: 1, tipo_ordenacao: 'data_vencimento', modo_ordenacao: 'asc' };
    if (contrato) filtros.contrato = contrato;
    else {
        const cpfcnpj = normalizarCpf(cpf);
        if (!cpfcnpj) return null;
        filtros.cpfcnpj = cpfcnpj;
    }

    const dados = await chamar('/api/ura/fatura2via/', filtros);
    if (!dados || dados._httpErro || dados._vazio) return null;

    const bruto = Array.isArray(dados.titulos) ? dados.titulos
        : Array.isArray(dados.faturas) ? dados.faturas
        : Array.isArray(dados) ? dados : [];

    return bruto.map(t => ({
        id: t.id || t.titulo_id || null,
        documento: t.numeroDocumento || t.numero_documento || null,
        valor: Number(t.valorCorrigido || t.valor) || null,
        vencimento: t.dataVencimento || t.data_vencimento || null,
        link: t.link_cobranca || t.link || null,
        pix: t.codigoPix || t.codigo_pix || null,
        linhaDigitavel: t.linhaDigitavel || t.linha_digitavel || null,
        status: t.status || null,
    })).filter(t => t.vencimento);
}


/**
 * Dos titulos em aberto de um ciclo, quais JA VENCERAM.
 *
 * Existe porque "aberto" e "devendo" nao sao a mesma coisa. O SGP emite o carne
 * inteiro: quem tem vencimento dia 30 e pagou 30/08 aparece, em 06/09, com o
 * titulo de 30/09 ABERTO — faltando 24 dias pra vencer. Comparar isso com o
 * status 'pago' do painel produzia a divergencia falsa "pago aqui, aberto no
 * SGP" em cima de cliente que esta em dia nos dois lados.
 *
 * Boleto futuro nao e divida; e agenda. A mesma regra ja valia em resumoAbertos
 * — faltava aqui.
 */
function abertosVencidos(titulos, hojeISO = null) {
    const hoje = hojeISO || new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    if (!Array.isArray(titulos)) return [];
    return titulos.filter(t => String(t.dataVencimento || '') <= hoje);
}

module.exports = {
    nomesBatem,
    chamar,
    abertosVencidos,
    gerarMensalidade,
    carneCompleto,
    baixarBaseClientes,
    listarPagamentosPorData,
    liquidarTitulo,
    formaPagamentoSgp,
    PONTO_RECEBIMENTO_PADRAO,
    indexarBase,
    resolverIdentidade,
    sgpAtivo,
    urlBase,
    normalizarCpf,
    buscarCliente,
    listarTitulos,
    cicloDoTitulo,
    titulosPagosDoCiclo,
    titulosAbertosDoCiclo,
    resumoAbertos,
    TITULO_PAGO,
    TITULO_ABERTO,
};
