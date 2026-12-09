// services/mensagemService.js
'use strict';

// Branding no topo
const BRANDING = `🤖 *JMENET TELECOM* 🤖\n\n`;

// Chaves PIX reais
const CHAVES_PIX =
    `💳 *FORMAS DE PAGAMENTO - PIX*\n\n` +
    `📧 *E-mail:* \`jmetelecomnt@gmail.com\`\n` +
    `📱 *Telefone:* \`+55 81 98750-0456\`\n\n` +
    `_Copie e cole a chave no seu app bancário_`;

const RODAPE = `\n\n📱 Dúvidas? Responda esta mensagem.`;

// Monta o retorno padrao das mensagens de cobranca.
//
// `mensagemCompleta` junta o corpo e as chaves PIX num envio unico. Antes o bot
// mandava DUAS mensagens por cliente (a cobranca, pausa de 3s, e depois as
// chaves), o que dobrava o volume de envios sem ganho nenhum pro cliente e
// dobrava a exposicao do numero a bloqueio.
//
// `mensagem` e `formasPagamento` continuam sendo devolvidos para nao quebrar
// quem ainda consome do jeito antigo.
// Segunda mensagem: as chaves PIX da empresa, sozinhas. So existe quando a
// primeira levou boleto — sem titulo as chaves ja vao no corpo e mandar duas
// seria repeticao.
function chavesEmMensagemPropria(temTitulo) {
    if (!temTitulo) return null;
    return BRANDING +
        `💳 *PREFERE PAGAR POR PIX?*

` +
        `Use uma destas chaves:

` +
        `📧 *E-mail:* \`jmetelecomnt@gmail.com\`
` +
        `📱 *Telefone:* \`+55 81 98750-0456\`

` +
        `_Depois envie o comprovante aqui que damos baixa._`;
}

function montarRetorno(corpo, titulo = null) {
    // Com titulo do SGP, o corpo leva o boleto do proprio cliente e as chaves
    // genericas saem de cena: mandar as duas coisas juntas e o caminho pro
    // cliente pagar na chave avulsa e o titulo seguir aberto no SGP — que e
    // exatamente a divergencia que esta integracao existe pra acabar.
    const bloco = blocoTitulo(titulo);
    const complemento = bloco || (`\n\n` + CHAVES_PIX);

    return {
        mensagem: BRANDING + corpo + RODAPE,
        mensagemCompleta: BRANDING + corpo + complemento + RODAPE,
        pix: CHAVES_PIX,
        formasPagamento: CHAVES_PIX,
        segundaMensagem: chavesEmMensagemPropria(Boolean(bloco)),
        temTitulo: Boolean(bloco),
    };
}

// Nome exibido na saudacao. Antes so o primeiro nome ia pra mensagem; o dono
// pediu nome + sobrenome pra cobranca ficar formal e inconfundivel. A base tem
// nome em CAIXA ALTA (importacao de planilha) e em minuscula, entao o nome e
// normalizado: cada palavra capitalizada, e as particulas (de/da/dos/e...)
// ficam minusculas, como se escreve em portugues.
const PARTICULAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'di', 'du']);

function nomeExibicao(nome) {
    const partes = String(nome || '').trim().split(/\s+/).filter(Boolean);
    if (!partes.length) return 'Cliente';
    return partes
        .map((palavra, i) => {
            const min = palavra.toLocaleLowerCase('pt-BR');
            if (i > 0 && PARTICULAS.has(min)) return min;
            return min.charAt(0).toLocaleUpperCase('pt-BR') + min.slice(1);
        })
        .join(' ');
}

// Bloco do titulo real do SGP. Quando o sync achou boleto em aberto, a cobranca
// deixa de mandar chave PIX generica e passa a mandar valor, vencimento e link do
// boleto DAQUELE cliente — que cai identificado no GerenciaNet e da baixa sozinho
// no SGP, fechando o ciclo sem ninguem digitar nada.
//
// O codigo PIX cru saiu da conversa em 05/09/2026: a pagina do link ja tem o QR
// Code E o copia-e-cola, entao repeti-lo era desperdicio de envio. No lugar dele,
// a segunda mensagem leva as CHAVES PIX da empresa — a saida de quem nao quer
// abrir link nenhum. Esse pagamento cai fora do titulo, entao o dono da a baixa
// na mao (e a integracao com o SGP reporta a divergencia ate ele lancar la).
//
// O texto nunca acusa: diz "consta em aberto". Parte dos titulos abertos no SGP e
// baixa que o dono esqueceu de lancar, nao inadimplencia.
// Dias de atraso REAIS, contados do vencimento do titulo ate hoje (BRT).
//
// Os textos fixos diziam "1", "3" e "5" dias porque o calendario de disparo
// mandava a cobranca nesses dias. Com o titulo do SGP em maos isso virou mentira
// visivel: um boleto vencido em 30/08 chegou em 05/09 dizendo "Dias em atraso: 1"
// — o cliente confere no boleto e o numero nao fecha. Sem titulo, cai no valor
// fixo do tipo, que continua sendo a melhor estimativa que temos.
function diasDeAtraso(titulo, padrao) {
    const venc = titulo && titulo.maisAntigo && titulo.maisAntigo.vencimento;
    if (!venc) return padrao;
    const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    const dias = Math.round((Date.parse(hoje + 'T12:00:00Z') - Date.parse(venc + 'T12:00:00Z')) / 86400000);
    return dias > 0 ? dias : padrao;
}

function blocoTitulo(titulo) {
    if (!titulo?.maisAntigo) return '';

    const t = titulo.maisAntigo;
    const valor = t.valor ? `R$ ${Number(t.valor).toFixed(2).replace('.', ',')}` : null;
    const venc = t.vencimento ? t.vencimento.split('-').reverse().join('/') : null;

    let bloco = `

💳 *SEU BOLETO*`;
    if (valor) bloco += `
💰 Valor: *${valor}*`;
    if (venc)  bloco += `
📅 Vencimento: *${venc}*`;
    // A frase de acumulo so entra quando ha mais de um titulo JA VENCIDO. O SGP
    // emite o carne inteiro de uma vez, e contar boleto futuro faria a cobranca
    // acusar divida inexistente de cliente em dia (visto na base real: 10 titulos
    // "abertos" ate 2027 num cliente sem atraso nenhum).
    if ((titulo.vencidos ?? titulo.quantidade) > 1) {
        const total = `R$ ${Number(titulo.total).toFixed(2).replace('.', ',')}`;
        bloco += `

📌 Constam *${titulo.vencidos ?? titulo.quantidade} mensalidades* em aberto (total ${total}).` +
                 `
O boleto acima é o mais antigo — quitando ele, mandamos o próximo.` +
                 `
Se já pagou alguma, envie o comprovante que acertamos aqui.`;
    }
    if (t.link) bloco += `

🔗 Boleto e QR Code:
${t.link}`;
    bloco += `

📲 No link acima tem o QR Code e o PIX copia e cola.
Se preferir pagar direto na chave PIX, ela vai na próxima mensagem.`;
    return bloco;
}

/**
 * Gera mensagem de cobrança personalizada por tipo
 * @param {string} nome - Nome do cliente
 * @param {string} data - Dia do vencimento (10, 20, 30)
 * @param {string} tipo - Tipo da cobrança (lembrete, atraso, atraso_final, reconquista, reconquista_final)
 * @param {number} valor - Valor do plano (opcional)
 * @param {string} dataVencimentoReal - Data real de vencimento (ex: 10/04/2026)
 * @returns {Object} - { mensagem, pix, formasPagamento }
 */
function gerarMensagemCobranca(nome, data, tipo, valor = null, dataVencimentoReal = null, titulo = null) {
    const nomeCliente = nomeExibicao(nome);
    const valorFormatado = valor ? `R$ ${valor.toFixed(2)}` : 'R$ 79,90';
    // Vencimento do titulo real ganha do calculado: e o que o cliente ve no banco.
    const vencTitulo = titulo?.maisAntigo?.vencimento
        ? titulo.maisAntigo.vencimento.split('-').reverse().join('/')
        : null;
    const dataVenc = vencTitulo || dataVencimentoReal || `dia ${data}`;

    // =====================================================
    // MENSAGENS POR TIPO
    // =====================================================
    
    let mensagem = '';
    
    switch (tipo) {
        case 'lembrete':
            mensagem =
                `🔔 *LEMBRETE DE VENCIMENTO* 🔔\n\n` +
                `Olá ${nomeCliente}, tudo bem?\n\n` +
                `Amanhã vence sua mensalidade da JMENET TELECOM.\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n\n` +
                `Mantenha seu pagamento em dia pra evitar transtornos.\n\n` +
                `Assim que pagar, envie o comprovante aqui mesmo para confirmarmos. 😊`;
            break;

        case 'atraso':
            mensagem =
                `⚠️ *PAGAMENTO ATRASADO* ⚠️\n\n` +
                `Olá ${nomeCliente},\n\n` +
                `Identificamos que sua mensalidade da JMENET TELECOM está atrasada.\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n` +
                `📆 *Dias em atraso:* ${diasDeAtraso(titulo, 1)}\n\n` +
                `Regularize nos próximos dias pra evitar a suspensão do serviço.\n\n` +
                `Realize o pagamento hoje mesmo e envie o comprovante para regularizarmos.`;
            break;

        case 'atraso_final':
            mensagem =
                `🔴 *PAGAMENTO ATRASADO* -  🔴\n\n` +
                `Olá ${nomeCliente},\n\n` +
                `Sua mensalidade da JMENET TELECOM está com ${diasDeAtraso(titulo, 3)} dias de atraso!\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n` +
                `📆 *Dias em atraso:* ${diasDeAtraso(titulo, 3)}\n\n` +
                `⚠️ *Faltam 2 dias pra suspensão do serviço por falta de pagamento.*\n\n` +
                `Se já efetuou o pagamento, envie o comprovante imediatamente pra confirmarmos! ✅\n` +
                `Caso ainda não tenha pago, regularize agora! 🚨`;
            break;

        case 'limite':
            mensagem =
                `⛔ *ÚLTIMO DIA ANTES DA SUSPENSÃO* ⛔\n\n` +
                `Olá ${nomeCliente},\n\n` +
                `Sua mensalidade da JMENET TELECOM venceu em ${dataVenc} e ainda não foi paga.\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n` +
                `📆 *Dias em atraso:* ${diasDeAtraso(titulo, 5)}\n\n` +
                `⚠️ *Seu serviço será SUSPENSO HOJE se não houver pagamento!*\n\n` +
                `Se já realizou o pagamento, envie o comprovante AGORA para cancelarmos a suspensão! ⚡\n` +
                `Caso ainda não tenha pago, realize agora para evitar a suspensão!`;
            break;

        case 'reconquista':
            mensagem =
                `🔴 *SERVIÇO SUSPENSO* 🔴\n\n` +
                `Olá ${nomeCliente},\n\n` +
                `Identificamos uma suspensão no seu serviço da JMENET TELECOM.\n\n` +
                `Houve algum problema com seu pagamento? 🤔\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n\n` +
                `Regularize agora e envie o comprovante que reativamos em até 1 hora! 😊`;
            break;
            
        case 'reconquista_final':
            mensagem =
                `⚠️ *AVISO FINAL* ⚠️\n\n` +
                `Olá ${nomeCliente},\n\n` +
                `Seu serviço da JMENET TELECOM continua suspenso e esta é nossa *última tentativa* de contato.\n\n` +
                `📅 *Vencimento:* ${dataVenc}\n\n` +
                `Caso não haja regularização, o contrato será *encerrado* e uma nova instalação será necessária.\n\n` +
                `Ainda dá tempo! Envie o comprovante e retomamos o serviço imediatamente. 🙏`;
            break;
            
        default:
            mensagem = 
                `📋 *COBRANÇA*\n\n` +
                `Olá ${nomeCliente}!\n\n` +
                `Sua fatura da JMENET TELECOM com vencimento dia *${data}* está disponível.\n\n` +
                `Realize o pagamento e envie o comprovante aqui mesmo para confirmarmos.`;
            break;
    }
    
    return montarRetorno(mensagem, titulo);
}

/**
 * Gera mensagem de cobrança pra clientes com config_cobranca customizada
 * (dia de vencimento + offsets proprios). offset < 0 = lembrete antes do
 * vencimento; offset >= 0 = atraso; so o ULTIMO offset da lista do cliente
 * usa tom de risco de suspensao — os demais sao so informativos, sem
 * ameaca prematura (mesmo criterio aplicado aos tipos fixos).
 * @param {string} nome
 * @param {number} offset - dias relativos ao vencimento (negativo = antes)
 * @param {boolean} isUltimoOffset - se este e o ultimo offset configurado
 * @param {number} valor
 * @param {string} dataVencimentoReal
 * @returns {Object} - { mensagem, pix, formasPagamento }
 */
function gerarMensagemPorOffset(nome, offset, isUltimoOffset = false, valor = null, dataVencimentoReal = null, titulo = null) {
    const nomeCliente = nomeExibicao(nome);
    const vencTitulo = titulo?.maisAntigo?.vencimento
        ? titulo.maisAntigo.vencimento.split('-').reverse().join('/')
        : null;
    const dataVenc = vencTitulo || dataVencimentoReal || 'em breve';

    let mensagem;
    if (offset < 0) {
        mensagem =
            `🔔 *LEMBRETE DE VENCIMENTO* 🔔\n\n` +
            `Olá ${nomeCliente}, tudo bem?\n\n` +
            `Em ${Math.abs(offset)} dia(s) vence sua mensalidade da JMENET TELECOM.\n\n` +
            `📅 *Vencimento:* ${dataVenc}\n\n` +
            `Mantenha seu pagamento em dia pra evitar transtornos.\n\n` +
            `Assim que pagar, envie o comprovante aqui mesmo para confirmarmos. 😊`;
    } else if (isUltimoOffset) {
        mensagem =
            `⛔ *ÚLTIMO AVISO ANTES DA SUSPENSÃO* ⛔\n\n` +
            `Olá ${nomeCliente},\n\n` +
            `Sua mensalidade da JMENET TELECOM venceu em ${dataVenc} e ainda não foi paga.\n\n` +
            `📆 *Dias em atraso:* ${offset}\n\n` +
            `⚠️ *Seu serviço pode ser suspenso a qualquer momento!*\n\n` +
            `Se já realizou o pagamento, envie o comprovante AGORA pra cancelarmos a suspensão! ⚡\n` +
            `Caso ainda não tenha pago, realize agora pra evitar a suspensão!`;
    } else {
        mensagem =
            `⚠️ *PAGAMENTO ATRASADO* ⚠️\n\n` +
            `Olá ${nomeCliente},\n\n` +
            `Identificamos que sua mensalidade da JMENET TELECOM está atrasada.\n\n` +
            `📅 *Vencimento:* ${dataVenc}\n` +
            `📆 *Dias em atraso:* ${offset}\n\n` +
            `Regularize nos próximos dias pra evitar a suspensão do serviço.\n\n` +
            `Realize o pagamento hoje mesmo e envie o comprovante para regularizarmos.`;
    }

    return montarRetorno(mensagem, titulo);
}

/**
 * Aviso de promessa de pagamento que passou da data combinada.
 *
 * Tom: aviso, nao cobranca — o cliente ja falou com a gente e combinou uma
 * data, entao a mensagem lembra o combinado e abre porta, em vez de ameacar
 * corte. Quem quebra promessa e cobrado de novo pelo calendario normal depois.
 *
 * Nao entra em `TIPOS_VALIDOS` de propósito: aquela lista alimenta o calendario
 * automatico e a votacao dos admins em `adminService`, e este aviso so sai no
 * botao do painel, um cliente por vez.
 *
 * @param {string} nome
 * @param {string} dataPromessa - ja normalizada ('YYYY-MM-DD') por promessaService
 * @param {Object} titulo - titulo do SGP, quando houver
 */
function gerarMensagemPromessaQuebrada(nome, dataPromessa, titulo = null) {
    const nomeCliente = nomeExibicao(nome);
    // A data vai pro cliente em dd/mm/aaaa. Sem isso sai "combinamos para
    // 2026-09-25" no WhatsApp, que e formato de banco, nao de conversa.
    const dataCombinada = /^\d{4}-\d{2}-\d{2}$/.test(String(dataPromessa || ''))
        ? String(dataPromessa).split('-').reverse().join('/')
        : (dataPromessa || 'a data combinada');

    const mensagem =
        `📌 *LEMBRETE DE COMBINADO* 📌\n\n` +
        `Olá ${nomeCliente}, tudo bem?\n\n` +
        `Passando para lembrar do que combinamos: ficou acertado o pagamento da sua ` +
        `mensalidade da JMENET TELECOM para o dia ${dataCombinada}.\n\n` +
        `📅 *Data combinada:* ${dataCombinada}\n\n` +
        `Até o momento não identificamos o pagamento por aqui. Se você já pagou, ` +
        `é só enviar o comprovante que confirmamos na hora. ✅\n\n` +
        `Se ainda não conseguiu, sem problema — fala com a gente que encontramos ` +
        `a melhor forma de resolver junto. 😊`;

    return montarRetorno(mensagem, titulo);
}

module.exports = { gerarMensagemCobranca, gerarMensagemPorOffset, gerarMensagemPromessaQuebrada, nomeExibicao, blocoTitulo };