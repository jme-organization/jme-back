// services/atendimentoService.js
'use strict';

const { ehNumeroInterno } = require('./numerosInternos');
const midiaArquivos = require('./midiaAtendimento');

// =====================================================
// CAIXA DE ENTRADA DO WHATSAPP
//
// Ate 06/09/2026 o bot so falava. O cliente respondia "ja paguei", "manda o
// boleto", "ta sem internet" — e a resposta morria no celular do dono: nao
// aparecia no painel, nao virava chamado, nao ficava ao lado da ficha.
//
// ISTO NAO E UM CHATBOT, e a diferenca e a regra mais importante do arquivo:
// nada aqui responde sozinho. Grava, vincula ao cliente e avisa a tela. Quem
// responde e uma pessoa, pelo painel. O atendimento automatico foi removido do
// projeto de proposito (CLAUDE.md) e nao volta por esta porta.
//
// Modelo no Firestore:
//   conversas/{numero}            — o resumo que a lista da tela usa
//     mensagens/{id}              — as falas, em ordem
//
// O documento e por NUMERO, nao por cliente: quem escreve pode nao estar
// cadastrado (numero errado, gente perguntando preco, ex-cliente).
//
// Plano: .specs/planos/atendimento-e-carne.md
// =====================================================

const LIMITE_TEXTO = 2000;          // corta texto gigante antes de gravar
const LIMITE_CONVERSAS = 60;        // teto da listagem — nunca varrer a colecao
const LIMITE_MENSAGENS = 200;       // teto de uma conversa aberta

// Quanto tempo uma mensagem (e o arquivo dela) fica guardada. Regra unica por
// idade: some a mensagem e a midia juntas. "Limpar ao resolver" foi descartado
// pra nao cair na armadilha de reabrir conversa de dois meses atras e encontrar
// ela sem o comprovante que importava.
const RETENCAO_DIAS = 180;

// `retencao_em` e gravado pelo SERVIDOR, na ingestao. `criado_em` vem do
// WhatsApp, e um relogio errado no aparelho do cliente apagaria mensagem
// recem-chegada.
function retencaoEm(agora = Date.now()) {
    return new Date(agora + RETENCAO_DIAS * 24 * 60 * 60 * 1000).toISOString();
}

// O `wa_id` vira o ID DO DOCUMENTO pra matar duplicata: o Baileys reentrega o
// evento depois de reconectar, e com `.add()` isso ja duplicava mensagem de
// texto e estragava a conta de `nao_lidas`. Com midia, duplicaria o arquivo no
// disco tambem. Id fora deste formato nao pode virar nome de documento, entao
// cai no caminho antigo (id automatico) e e contado no log.
function waIdValido(valor) {
    return /^[A-Za-z0-9_.:=-]{1,200}$/.test(String(valor || '')) && !/^\.{1,2}$/.test(String(valor));
}

const ROTULO_TIPO = {
    imagem: '📷 imagem',
    audio: '🎤 áudio',
    audio_arquivo: '🎵 áudio',
    video: '🎬 vídeo',
    documento: '📎 documento',
    figurinha: '💟 figurinha',
    localizacao: '📍 localização',
    contato: '👤 contato',
    outro: '📩 mensagem',
};

/** Resumo de uma linha para a lista de conversas. */
function resumir(texto, tipo) {
    const limpo = String(texto || '').replace(/\s+/g, ' ').trim();
    if (limpo) return limpo.slice(0, 120);
    return ROTULO_TIPO[tipo] || ROTULO_TIPO.outro;
}

/** So digitos, sem o 9 extra nem o 55 — e a chave de comparacao de telefone. */
function chaveTelefone(valor) {
    const d = String(valor || '').replace(/\D/g, '');
    if (!d) return null;
    const semPais = d.startsWith('55') ? d.slice(2) : d;
    // DDD + 8 digitos finais: cobre 819XXXXXXXX e 81XXXXXXXX ao mesmo tempo,
    // que e a diferenca que fazia o mesmo cliente virar duas conversas.
    return semPais.length >= 10 ? semPais.slice(0, 2) + semPais.slice(-8) : semPais;
}

/**
 * Acha o cliente dono deste numero. Le no maximo dois indices e para no primeiro
 * acerto — nunca varre a colecao (regra do CLAUDE.md).
 *
 * `telefones` e array (atual) e `telefone` e string (legado de planilha): quem
 * ler so um dos dois deixa metade da base sem vinculo.
 */
async function acharCliente(db, numero) {
    const chave = chaveTelefone(numero);
    if (!chave) return null;

    const digitos = String(numero).replace(/\D/g, '');
    const candidatos = [...new Set([
        digitos,
        digitos.startsWith('55') ? digitos.slice(2) : `55${digitos}`,
    ])];

    for (const valor of candidatos) {
        const [porArray, porString] = await Promise.all([
            db.collection('clientes').where('telefones', 'array-contains', valor).limit(1).get(),
            db.collection('clientes').where('telefone', '==', valor).limit(1).get(),
        ]);
        const doc = (!porArray.empty && porArray.docs[0]) || (!porString.empty && porString.docs[0]) || null;
        if (doc) {
            const d = doc.data();
            return {
                cliente_id: doc.id,
                cliente_nome: d.nome || null,
                base_id: d.base_id ?? null,
                cliente_status: d.status || null,
            };
        }
    }
    return null;
}

/**
 * Grava uma mensagem RECEBIDA e atualiza o resumo da conversa.
 *
 * Devolve `{ numero, mensagemId, duplicada }`, ou null quando nao gravou. O
 * `mensagemId` e o que permite a fila de midia anexar o arquivo neste mesmo
 * documento depois — a mensagem entra na hora, o anexo chega quando chegar.
 *
 * A criacao da mensagem e o incremento de `nao_lidas` ficam na MESMA transacao:
 * separados, uma queda no meio deixa mensagem com contador errado (se o create
 * vier antes) ou contador sem mensagem (se a escrita da conversa vier antes).
 */
async function registrarRecebida(ctx, msg) {
    const db = ctx.db;
    if (!db || !msg?.numero) return null;

    const numero = String(msg.numero).replace(/\D/g, '');
    if (!numero) return null;

    // Admin e funcionario nao sao atendimento. Sai antes de qualquer escrita:
    // gravar pra esconder depois so paga leitura e enche a colecao.
    if (ehNumeroInterno(numero)) return null;

    const agoraISO = new Date().toISOString();
    const refConversa = db.collection('conversas').doc(numero);
    const texto = String(msg.texto || '').slice(0, LIMITE_TEXTO);
    const usarWaId = waIdValido(msg.id);
    if (msg.id && !usarWaId) {
        console.warn(`⚠️ atendimento: wa_id invalido de ${numero} — mensagem entra sem deduplicacao`);
    }

    try {
        const previa = await refConversa.get();
        // Vinculo com o cliente so na primeira vez (ou quando ainda nao achou):
        // repetir a busca a cada mensagem custaria duas leituras por fala.
        // Conversa que so tem LID nao casa com cliente por telefone: o LID nao
        // e um numero. Nem tenta — a busca so gastaria leitura.
        // Fica FORA da transacao de proposito: e uma consulta, nao um dado que
        // precisa ser consistente com o contador.
        const vinculo = (previa.exists && previa.data()?.cliente_id) || msg.ehLid
            ? null
            : await acharCliente(db, numero);

        const refMensagem = usarWaId
            ? refConversa.collection('mensagens').doc(String(msg.id))
            : refConversa.collection('mensagens').doc();

        const resultado = await db.runTransaction(async (t) => {
            const atual = await t.get(refConversa);
            if (usarWaId) {
                const jaExiste = await t.get(refMensagem);
                // Reentrega do Baileys depois de reconectar: a mensagem ja esta
                // gravada. Sair aqui evita duplicar a fala E o arquivo dela.
                //
                // `temMidia` decide se o anexo ainda precisa ser baixado. O
                // container pode ter caido entre gravar a mensagem e a fila (que
                // vive em memoria) baixar o arquivo — e ai a reentrega e a
                // ULTIMA chance de pegar a midia antes do WhatsApp expirar ela.
                // Sem isso, todo reinicio no meio da fila transformava anexo em
                // etiqueta permanente.
                if (jaExiste.exists) {
                    return { duplicada: true, temMidia: Boolean(jaExiste.data()?.midia_id) };
                }
            }
            const dados = atual.exists ? atual.data() : {};

            t.set(refConversa, {
                numero,
                // `jid` e por onde a RESPOSTA sai. Quando o WhatsApp so mandou
                // LID, e ele que enderaça de volta — responder pelo numero nao
                // chega.
                jid: msg.jid || `${numero}@s.whatsapp.net`,
                eh_lid: Boolean(msg.ehLid),
                nome_contato: msg.nomeContato || dados.nome_contato || null,
                ...(vinculo || {}),
                ultima_mensagem: resumir(texto, msg.tipo),
                ultima_direcao: 'entrada',
                ultima_em: agoraISO,
                nao_lidas: Number(dados.nao_lidas || 0) + 1,
                status: 'aberta',
                atualizado_em: agoraISO,
                ...(atual.exists ? {} : { criado_em: agoraISO }),
            }, { merge: true });

            t.create(refMensagem, {
                direcao: 'entrada',
                texto,
                tipo: msg.tipo || 'texto',
                wa_id: msg.id || null,
                criado_em: msg.recebidoEm ? new Date(msg.recebidoEm).toISOString() : agoraISO,
                ingerido_em: agoraISO,
                retencao_em: retencaoEm(),
            });

            return { duplicada: false, temMidia: false };
        });

        if (resultado.duplicada) {
            return { numero, mensagemId: refMensagem.id, duplicada: true, temMidia: resultado.temMidia };
        }

        ctx.sseService?.notificar('conversas');
        return { numero, mensagemId: refMensagem.id, duplicada: false, temMidia: false };
    } catch (e) {
        console.error(`⚠️ atendimento (receber de ${numero}): ${e.message}`);
        return null;
    }
}

/**
 * Anexa o arquivo baixado a uma mensagem que ja existe. Chamado pela fila de
 * midia, fora do laco de mensagens.
 *
 * `midia_caminho` e o caminho relativo CANONICO e fica persistido: sem ele nem
 * a rota sabe o que servir nem o reconciliador sabe o que e lixo. Derivar o mes
 * do `criado_em` na hora de ler quebraria todo arquivo cuja ingestao virou o mes.
 */
async function anexarMidia(ctx, numero, mensagemId, registro) {
    const db = ctx.db;
    const chave = String(numero || '').replace(/\D/g, '');
    if (!db || !chave || !mensagemId) throw new Error('anexarMidia sem conversa ou mensagem');

    const ref = db.collection('conversas').doc(chave).collection('mensagens').doc(String(mensagemId));
    // So anexa em mensagem que EXISTE e nao foi apagada. `set` com merge criaria um
    // documento fantasma se a mensagem foi apagada enquanto a fila baixava o
    // arquivo — e o arquivo ficaria orfao. Nesse caso o arquivo recem-baixado sai.
    const anexou = await db.runTransaction(async (t) => {
        const doc = await t.get(ref);
        if (!doc.exists || doc.data()?.apagada_em) return false;
        t.update(ref, {
            midia_id: registro.midia_id,
            midia_caminho: registro.midia_caminho,
            midia_mime: registro.midia_mime,
            midia_bytes: registro.midia_bytes,
        });
        return true;
    });
    if (!anexou) {
        await midiaArquivos.apagarArquivo(registro.midia_caminho);
        return false;
    }

    ctx.sseService?.notificar('conversas');
    return true;
}

/**
 * Grava uma mensagem que o painel ENVIOU, para a conversa ficar completa.
 *
 * `waId` e o id que o WhatsApp deu a mensagem. Com ele o documento ganha id
 * DETERMINISTICO (mesmo padrao da recebida): se o eco do celular/outro aparelho
 * chegar de novo, cai em cima do mesmo documento em vez de duplicar a fala.
 */
async function registrarEnviada(ctx, numero, texto, autor = 'painel', waId = null) {
    const db = ctx.db;
    const chave = String(numero || '').replace(/\D/g, '');
    if (!db || !chave) return;

    const agoraISO = new Date().toISOString();
    const refConversa = db.collection('conversas').doc(chave);
    try {
        const atual = await refConversa.get();
        const vinculo = atual.exists && atual.data()?.cliente_id ? null : await acharCliente(db, chave);

        await refConversa.set({
            numero: chave,
            ...(vinculo || {}),
            ultima_mensagem: resumir(texto, 'texto'),
            ultima_direcao: 'saida',
            ultima_em: agoraISO,
            nao_lidas: 0,
            lida_em: agoraISO,
            status: 'aberta',
            atualizado_em: agoraISO,
            ...(atual.exists ? {} : { criado_em: agoraISO }),
        }, { merge: true });

        const colecao = refConversa.collection('mensagens');
        const refMensagem = waIdValido(waId) ? colecao.doc(String(waId)) : colecao.doc();
        await refMensagem.set({
            direcao: 'saida',
            texto: String(texto || '').slice(0, LIMITE_TEXTO),
            tipo: 'texto',
            autor,
            wa_id: waIdValido(waId) ? String(waId) : null,
            criado_em: agoraISO,
            ingerido_em: agoraISO,
            // Tambem tem prazo: sem `retencao_em` a mensagem enviada nunca seria
            // varrida pela limpeza e a conversa envelheceria pela metade.
            retencao_em: retencaoEm(),
        });

        ctx.sseService?.notificar('conversas');
    } catch (e) {
        console.error(`⚠️ atendimento (registrar envio para ${chave}): ${e.message}`);
    }
}

/**
 * Grava uma mensagem que o DONO mandou direto pelo celular (mesmo numero do bot,
 * multi-device). Sem isto a conversa do painel ficava so com a metade do cliente.
 *
 * Diferencas da recebida: direcao 'saida', `autor: 'celular'` (o painel mostra
 * "pelo celular"), nao conta como nao lida — e zera `nao_lidas`, porque se o dono
 * respondeu a conversa ja foi vista. Mesma dedupe por `wa_id` como id do documento.
 * Numero interno (admin/equipe) fica de fora, como na recebida.
 */
async function registrarEnviadaDoCelular(ctx, msg) {
    const db = ctx.db;
    if (!db || !msg?.numero) return null;
    const numero = String(msg.numero).replace(/\D/g, '');
    if (!numero || ehNumeroInterno(numero)) return null;

    const agoraISO = new Date().toISOString();
    const refConversa = db.collection('conversas').doc(numero);
    const texto = String(msg.texto || '').slice(0, LIMITE_TEXTO);
    const usarWaId = waIdValido(msg.id);

    try {
        const previa = await refConversa.get();
        const vinculo = (previa.exists && previa.data()?.cliente_id) || msg.ehLid
            ? null
            : await acharCliente(db, numero);
        const refMensagem = usarWaId
            ? refConversa.collection('mensagens').doc(String(msg.id))
            : refConversa.collection('mensagens').doc();

        const duplicada = await db.runTransaction(async (t) => {
            const atual = await t.get(refConversa);
            if (usarWaId && (await t.get(refMensagem)).exists) return true;
            t.set(refConversa, {
                numero,
                jid: msg.jid || `${numero}@s.whatsapp.net`,
                eh_lid: Boolean(msg.ehLid),
                ...(vinculo || {}),
                ultima_mensagem: resumir(texto, msg.tipo),
                ultima_direcao: 'saida',
                ultima_em: agoraISO,
                nao_lidas: 0,
                lida_em: agoraISO,
                status: 'aberta',
                atualizado_em: agoraISO,
                ...(atual.exists ? {} : { criado_em: agoraISO }),
            }, { merge: true });
            t.create(refMensagem, {
                direcao: 'saida',
                texto,
                tipo: msg.tipo || 'texto',
                autor: 'celular',
                wa_id: msg.id || null,
                criado_em: msg.recebidoEm ? new Date(msg.recebidoEm).toISOString() : agoraISO,
                ingerido_em: agoraISO,
                retencao_em: retencaoEm(),
            });
            return false;
        });

        if (duplicada) return { numero, mensagemId: refMensagem.id, duplicada: true };
        ctx.sseService?.notificar('conversas');
        return { numero, mensagemId: refMensagem.id, duplicada: false };
    } catch (e) {
        console.error(`⚠️ atendimento (mensagem do celular para ${numero}): ${e.message}`);
        return null;
    }
}

/**
 * Apaga UMA mensagem do historico do painel (Firestore + arquivo de midia).
 * NAO apaga no WhatsApp do cliente — so o nosso registro.
 *
 * - Arquivo primeiro, documento depois (como a retencao): se o arquivo nao sair,
 *   aborta com a mensagem intacta.
 * - O documento NAO some: vira um stub `{ apagada_em, retencao_em }` (tombstone).
 *   O Baileys reentrega eventos depois de reconectar e o dedupe e "o documento
 *   existe" — sem o stub a mensagem apagada voltava. O stub nao tem `criado_em`
 *   (fica fora da lista), e a retencao de 180 dias o limpa como qualquer outro.
 * - Resumo da conversa e `nao_lidas` mudam na MESMA transacao da exclusao, senao
 *   uma mensagem recebida no meio perderia a atualizacao dela.
 * - `nao_lidas` so cai se a mensagem ainda era nao lida (`criado_em > lida_em`).
 * Devolve null se a mensagem nao existe (ou ja foi apagada).
 */
async function apagarMensagem(ctx, numero, mensagemId) {
    const db = ctx.db;
    const chave = String(numero || '').replace(/\D/g, '');
    const id = String(mensagemId || '');
    if (!db || !chave || !id) return null;

    const refConversa = db.collection('conversas').doc(chave);
    const refMensagem = refConversa.collection('mensagens').doc(id);
    const previa = await refMensagem.get();
    if (!previa.exists || previa.data()?.apagada_em) return null;

    let arquivoApagado = false;
    const caminho = previa.data()?.midia_caminho;
    if (caminho) {
        if (!await midiaArquivos.apagarArquivo(caminho)) {
            throw new Error('nao foi possivel apagar o arquivo da midia');
        }
        arquivoApagado = true;
    }

    const resultado = await db.runTransaction(async (t) => {
        const doc = await t.get(refMensagem);
        if (!doc.exists || doc.data()?.apagada_em) return null;
        const dados = doc.data() || {};
        const conversa = await t.get(refConversa);
        // limit(2): a propria mensagem pode ser a primeira e precisa ser pulada.
        const ultimas = await t.get(refConversa.collection('mensagens').orderBy('criado_em', 'desc').limit(2));

        const agoraISO = new Date().toISOString();
        const atualizacao = { atualizado_em: agoraISO };
        const restante = ultimas.docs.find(d => d.id !== id && !d.data()?.apagada_em);
        if (restante) {
            const u = restante.data();
            Object.assign(atualizacao, {
                ultima_mensagem: resumir(u.texto, u.tipo),
                ultima_direcao: u.direcao || null,
                ultima_em: u.criado_em || agoraISO,
            });
        } else {
            Object.assign(atualizacao, { ultima_mensagem: '', ultima_direcao: null });
        }
        const c = conversa.exists ? conversa.data() : {};
        const naoLidas = Number(c.nao_lidas || 0);
        const aindaNaoLida = !c.lida_em || Date.parse(dados.criado_em || '') > Date.parse(c.lida_em);
        if (dados.direcao === 'entrada' && naoLidas > 0 && aindaNaoLida) {
            atualizacao.nao_lidas = Math.max(0, naoLidas - 1);
        }

        t.set(refMensagem, { apagada_em: agoraISO, retencao_em: retencaoEm() });
        if (conversa.exists) t.set(refConversa, atualizacao, { merge: true });
        return { direcao: dados.direcao || null, tipo: dados.tipo || null };
    });
    if (!resultado) return null;

    ctx.sseService?.notificar('conversas');
    return { numero: chave, mensagemId: id, ...resultado, arquivoApagado };
}

/** Lista de conversas, mais recente primeiro. Sempre com teto. */
async function listarConversas(db, { limite = LIMITE_CONVERSAS, apenasNaoLidas = false } = {}) {
    let q = db.collection('conversas').orderBy('ultima_em', 'desc').limit(Math.min(limite, LIMITE_CONVERSAS));
    if (apenasNaoLidas) {
        // where + orderBy no mesmo campo exigiria indice composto; filtrar em
        // memoria uma pagina de 60 e mais barato que pedir indice novo.
        const snap = await q.get();
        return snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(c => Number(c.nao_lidas || 0) > 0);
    }
    const snap = await q.get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

/** As mensagens de uma conversa, em ordem cronologica. */
async function listarMensagens(db, numero, limite = LIMITE_MENSAGENS) {
    const chave = String(numero || '').replace(/\D/g, '');
    if (!chave) return [];
    const snap = await db.collection('conversas').doc(chave)
        .collection('mensagens')
        .orderBy('criado_em', 'desc')
        .limit(Math.min(limite, LIMITE_MENSAGENS))
        .get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(m => !m.apagada_em).reverse();
}

async function marcarLida(db, numero) {
    const chave = String(numero || '').replace(/\D/g, '');
    if (!chave) return;
    await db.collection('conversas').doc(chave).set({ nao_lidas: 0, lida_em: new Date().toISOString() }, { merge: true });
}

async function definirStatus(db, numero, status) {
    const chave = String(numero || '').replace(/\D/g, '');
    if (!chave) return;
    await db.collection('conversas').doc(chave).set({
        status: status === 'resolvida' ? 'resolvida' : 'aberta',
        atualizado_em: new Date().toISOString(),
    }, { merge: true });
}

/** Quantas conversas tem mensagem nao lida — alimenta o sino e o menu. */
async function contarNaoLidas(db) {
    const snap = await db.collection('conversas')
        .orderBy('ultima_em', 'desc')
        .limit(LIMITE_CONVERSAS)
        .get();
    return snap.docs.reduce((n, d) => n + (Number(d.data().nao_lidas || 0) > 0 ? 1 : 0), 0);
}

/**
 * Acha a mensagem dona de um `midia_id` DENTRO de uma conversa.
 *
 * A busca ser presa a conversa e o controle de acesso: sem isso, quem esta
 * logado abre midia de qualquer cliente so trocando o id na URL. E por isso que
 * a rota nunca procura o id solto no banco.
 */
async function acharMensagemPorMidia(db, numero, midiaId) {
    const chave = String(numero || '').replace(/\D/g, '');
    if (!chave || !/^[a-f0-9]{32}$/.test(String(midiaId || ''))) return null;
    const snap = await db.collection('conversas').doc(chave)
        .collection('mensagens')
        .where('midia_id', '==', midiaId)
        .limit(1)
        .get();
    if (snap.empty) return null;
    return { id: snap.docs[0].id, ...snap.docs[0].data() };
}

module.exports = {
    registrarRecebida,
    registrarEnviada,
    registrarEnviadaDoCelular,
    apagarMensagem,
    anexarMidia,
    acharMensagemPorMidia,
    RETENCAO_DIAS,
    retencaoEm,
    waIdValido,
    listarConversas,
    listarMensagens,
    marcarLida,
    definirStatus,
    contarNaoLidas,
    // exportados para teste
    chaveTelefone,
    resumir,
};
