// services/cadastro/documentos.js
// =====================================================
// Fatia A5 (plano cliente-e-contrato, funcao 6 / catalogo CLI-019): documentos
// anexos do cliente — RG, CPF, comprovante de endereco, contrato assinado, foto.
//
//   - Metadado em `cad_clientes/<id>/anexos/<doc>` (o nome `cad_documentos` ja e
//     a reserva de CPF/CNPJ da A2). Arquivo no Firebase Storage
//     (services/armazenamento.js). Sem bucket = 503 e NADA e gravado.
//   - So PDF, JPG e PNG ate 5 MB. O tipo sai dos BYTES (assinatura do arquivo),
//     nunca da extensao nem do `mime` que o navegador manda; o objeto e gravado
//     com o nome nosso e `Content-Disposition: attachment` (nada executa nem abre
//     embutido no painel).
//   - Download so por URL assinada curta, pedida por POST (a porta grava a
//     intencao antes: LGPD, quem viu o RG de quem).
//   - Remover = soft delete do metadado + apaga o objeto do Storage.
//   - Registro de POP de socio (cadastro do SGP) = so leitura (409 registro_do_sgp).
//   - `chave` de idempotencia: o id do anexo nasce dela (upload repetido = mesma resposta).
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const { ErroCadastro } = require('./contratos');
const { exigirChave, registroEditavel, registroDoSgp, clienteRemovido } = require('./operacao');
const armazenamentoPadrao = require('../armazenamento');

const SUB = 'anexos';
const TIPOS_DOCUMENTO = ['rg', 'cpf', 'comprovante_endereco', 'contrato_assinado', 'foto', 'outro'];
const MAX_BYTES = 5 * 1024 * 1024;
const URL_SEGUNDOS = 300;
const ID_DOC = /^d[0-9a-f]{24}$/;

// Assinatura (bytes magicos) -> tipo aceito. Qualquer outra coisa = recusado.
const FORMATOS = [
    { ext: 'pdf', mime: 'application/pdf', bate: (b) => b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-' },
    { ext: 'png', mime: 'image/png', bate: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    { ext: 'jpg', mime: 'image/jpeg', bate: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];
const formatoDe = (buf) => FORMATOS.find((f) => f.bate(buf)) || null;

const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
// Nome so para mostrar: sem caminho, sem caractere de controle/aspas.
const nomeLimpo = (v) => {
    const t = texto(v, 200);
    if (!t) return null;
    return t.split(/[\\/]/).pop().replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120) || null;
};

/**
 * Le o corpo do upload. Devolve { erros, meta, buffer, formato }. O base64 e
 * conferido antes de decodificar (tamanho e alfabeto).
 */
function normalizarUpload(b, { decodificar = true } = {}) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], meta: null };
    for (const k of Object.keys(b)) {
        if (!['chave', 'tipo', 'descricao', 'contrato_id', 'nome_arquivo', 'mime', 'conteudo_base64'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    }
    const tipo = b.tipo;
    if (!TIPOS_DOCUMENTO.includes(tipo)) erros.push({ campo: 'tipo', mensagem: `tipo: ${TIPOS_DOCUMENTO.join('|')}` });
    if (b.descricao !== undefined && b.descricao !== null && typeof b.descricao !== 'string') erros.push({ campo: 'descricao', mensagem: 'texto ate 200' });
    let contratoId = null;
    if (b.contrato_id !== undefined && b.contrato_id !== null && b.contrato_id !== '') {
        contratoId = String(b.contrato_id).trim();
        if (!M.ID_SEGURO.test(contratoId)) erros.push({ campo: 'contrato_id', mensagem: 'contrato invalido' });
    }
    let bruto = typeof b.conteudo_base64 === 'string' ? b.conteudo_base64 : '';
    const prefixo = bruto.match(/^data:[^;,]{0,100};base64,/);
    if (prefixo) bruto = bruto.slice(prefixo[0].length);
    bruto = bruto.replace(/\s+/g, '');
    let buffer = null;
    let formato = null;
    if (!bruto) erros.push({ campo: 'conteudo_base64', mensagem: 'arquivo obrigatorio (base64)' });
    else if (!/^[A-Za-z0-9+/]+={0,2}$/.test(bruto)) erros.push({ campo: 'conteudo_base64', mensagem: 'base64 invalido' });
    else if (Math.floor((bruto.length * 3) / 4) - (bruto.endsWith('==') ? 2 : bruto.endsWith('=') ? 1 : 0) > MAX_BYTES) {
        erros.push({ campo: 'conteudo_base64', mensagem: 'arquivo maior que 5 MB', codigo: 'arquivo_grande' });
    } else if (decodificar) {
        buffer = Buffer.from(bruto, 'base64');
        formato = formatoDe(buffer);
        if (!buffer.length) erros.push({ campo: 'conteudo_base64', mensagem: 'arquivo vazio' });
        else if (!formato) erros.push({ campo: 'conteudo_base64', mensagem: 'so PDF, JPG ou PNG (conferido pelo conteudo do arquivo)', codigo: 'tipo_arquivo' });
    }
    const meta = {
        tipo: TIPOS_DOCUMENTO.includes(tipo) ? tipo : null,
        descricao: texto(b.descricao, 200),
        contrato_id: contratoId,
        nome_arquivo: nomeLimpo(b.nome_arquivo),
        tamanho_bytes: buffer ? buffer.length : null,
        sha256: buffer ? crypto.createHash('sha256').update(buffer).digest('hex') : null,
        formato: formato ? formato.ext : null,
    };
    return { erros, meta, buffer, formato };
}

/** Corpo que a auditoria grava: so o metadado (nunca o base64). */
function corpoParaAuditoria(corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    // Revisao 2 do PR #83, item 1: a porta NAO decodifica o arquivo (so confere o
    // formato do corpo); o tamanho sai da conta do base64.
    const n = normalizarUpload(b, { decodificar: false });
    const bruto = typeof b.conteudo_base64 === 'string' ? b.conteudo_base64.replace(/^data:[^;,]{0,100};base64,/, '').replace(/s+/g, '') : '';
    if (n.meta) n.meta.tamanho_bytes = bruto ? Math.max(0, Math.floor((bruto.length * 3) / 4) - (bruto.endsWith('==') ? 2 : bruto.endsWith('=') ? 1 : 0)) : null;
    return { chave: typeof b.chave === 'string' ? b.chave.slice(0, 100) : null, documento: n.meta, erros: n.erros.map((e) => e.campo) };
}

const idDoAnexo = (ator, clienteId, chave) => `d${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${clienteId}|${chave}`).digest('hex').slice(0, 24)}`;

/** Visao publica do anexo (sem o caminho no bucket nem o hash do corpo). */
function visao(id, d = {}) {
    const { caminho: _c, corpo_hash: _h, ...resto } = d;
    return { id, ...resto };
}

/** deps: { db, armazenamento?, agora? }. */
function criarDocumentos({ db, armazenamento = null, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const arm = () => armazenamento || armazenamentoPadrao.obter();
    const indisponivel = () => new ErroCadastro(503, {
        erro: 'Armazenamento de arquivos nao configurado (FIREBASE_STORAGE_BUCKET): o documento nao foi gravado.',
        codigo: 'armazenamento_indisponivel',
    });

    async function lerCliente(clienteId) {
        if (!M.ID_SEGURO.test(String(clienteId ?? ''))) return null;
        const d = await col(M.COLECOES.clientes).doc(String(clienteId)).get();
        return d.exists ? { id: d.id, ...d.data() } : null;
    }

    async function contratosDo(clienteId) {
        const snap = await col(M.COLECOES.contratos).where('cliente_id', '==', String(clienteId)).limit(20).get();
        return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    }

    async function listar(clienteId, { removidos = false, limite = 50 } = {}) {
        const cli = await lerCliente(clienteId);
        if (!cli) return null;
        const lim = Math.min(Math.max(parseInt(limite, 10) || 50, 1), 100);
        const snap = await col(M.COLECOES.clientes).doc(String(clienteId)).collection(SUB).orderBy('criado_em', 'desc').limit(lim).get();
        const itens = snap.docs.map((d) => visao(d.id, d.data()))
            .filter((x) => removidos || !x.removido)
            .sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
        return { itens, armazenamento_disponivel: Boolean(arm().disponivel) };
    }

    async function enviar(clienteId, corpo = {}, ator = null) {
        exigirChave(corpo);
        const n = normalizarUpload(corpo);
        if (n.erros.length) throw new ErroCadastro(400, { erro: 'Arquivo invalido', codigo: n.erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros: n.erros });
        const a = arm();
        if (!a.disponivel) throw indisponivel();
        const cli = await lerCliente(clienteId);
        if (!cli) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        if (cli.removido) throw clienteRemovido();
        const contratos = await contratosDo(clienteId);
        if (!registroEditavel(cli, contratos)) throw registroDoSgp();
        if (n.meta.contrato_id && !contratos.some((c) => c.id === n.meta.contrato_id)) {
            throw new ErroCadastro(400, { erro: 'O contrato nao e deste cliente', codigo: 'contrato_de_outro_cliente' });
        }
        const id = idDoAnexo(ator, clienteId, corpo.chave);
        const corpoHash = crypto.createHash('sha256').update(JSON.stringify(n.meta)).digest('hex').slice(0, 32);
        const ref = col(M.COLECOES.clientes).doc(String(clienteId)).collection(SUB).doc(id);
        const ja = await ref.get();
        if (ja.exists) {
            if (ja.data()?.corpo_hash !== corpoHash) throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outro arquivo: gere uma chave nova.', codigo: 'chave_reusada' });
            return { ok: true, repetido: true, documento: visao(id, ja.data()) };
        }
        // Revisao 2 do PR #83, item 2: o sha256 do conteudo entra no caminho — dois
        // envios simultaneos com a mesma chave e arquivos diferentes nunca gravam no
        // mesmo objeto; quem perde a corrida apaga o proprio arquivo.
        const caminho = `cadastro/clientes/${clienteId}/${id}-${n.meta.sha256.slice(0, 16)}.${n.formato.ext}`;
        const nomeDownload = `${n.meta.tipo}-${clienteId}.${n.formato.ext}`;
        try {
            await a.salvar(caminho, n.buffer, { contentType: n.formato.mime, nomeDownload });
        } catch (e) {
            console.error('⚠️ documento (salvar no storage):', e?.message);
            throw new ErroCadastro(503, { erro: 'Nao consegui gravar o arquivo no armazenamento. Tente de novo.', codigo: 'armazenamento_falhou' });
        }
        const quando = agoraISO();
        const dados = {
            ...n.meta, mime: n.formato.mime, caminho, nome_download: nomeDownload, corpo_hash: corpoHash,
            cliente_id: String(clienteId), removido: null,
            criado_em: quando, usuario_id: ator?.id ?? null, usuario_nome: quem(ator),
        };
        const r = await db.runTransaction(async (tx) => {
            const d = await tx.get(ref);
            if (d.exists) return { repetido: true, dados: d.data(), conflito: d.data()?.corpo_hash !== corpoHash };
            tx.set(ref, dados);
            return { repetido: false, dados };
        });
        if (r.conflito) {
            // Outro envio com a mesma chave ganhou (arquivo diferente): o nosso objeto sai.
            if (r.dados?.caminho !== caminho) {
                try { await a.apagar(caminho); } catch (e) { console.error('⚠️ documento (apagar upload perdido):', e?.message); }
            }
            throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outro arquivo: gere uma chave nova.', codigo: 'chave_reusada' });
        }
        return { ok: true, repetido: r.repetido, documento: visao(id, r.dados) };
    }

    async function lerAnexo(clienteId, docId) {
        if (!M.ID_SEGURO.test(String(clienteId ?? '')) || !ID_DOC.test(String(docId ?? ''))) return null;
        const ref = col(M.COLECOES.clientes).doc(String(clienteId)).collection(SUB).doc(String(docId));
        const d = await ref.get();
        return d.exists ? { ref, dados: d.data() || {} } : null;
    }

    /** URL assinada curta (a porta ja gravou a intencao: quem pediu, de quem, quando). */
    async function baixar(clienteId, docId, ator = null) {
        const a = arm();
        if (!a.disponivel) throw indisponivel();
        const x = await lerAnexo(clienteId, docId);
        if (!x) throw new ErroCadastro(404, { erro: 'Documento nao encontrado' });
        if (x.dados.removido) throw new ErroCadastro(410, { erro: 'Documento removido', codigo: 'documento_removido' });
        let url;
        try {
            url = await a.urlAssinada(x.dados.caminho, { segundos: URL_SEGUNDOS, contentType: x.dados.mime, nomeDownload: x.dados.nome_download });
        } catch (e) {
            console.error('⚠️ documento (url assinada):', e?.message);
            throw new ErroCadastro(503, { erro: 'Nao consegui gerar o link do arquivo. Tente de novo.', codigo: 'armazenamento_falhou' });
        }
        return {
            ok: true, documento: visao(String(docId), x.dados), url, expira_em: new Date(agora() + URL_SEGUNDOS * 1000).toISOString(),
            pedido_por: ator?.nome || ator?.id || null,
        };
    }

    async function remover(clienteId, docId, corpo = {}, ator = null) {
        exigirChave(corpo);
        const motivo = texto(corpo.motivo, 200);
        if (!motivo || motivo.length < 3) throw new ErroCadastro(400, { erro: 'motivo (3 a 200) obrigatorio', codigo: 'motivo_obrigatorio' });
        const cli = await lerCliente(clienteId);
        if (!cli) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        if (!registroEditavel(cli, await contratosDo(clienteId))) throw registroDoSgp();
        const x = await lerAnexo(clienteId, docId);
        if (!x) throw new ErroCadastro(404, { erro: 'Documento nao encontrado' });
        const quando = agoraISO();
        const r = await db.runTransaction(async (tx) => {
            const d = await tx.get(x.ref);
            const atual = d.data() || {};
            if (atual.removido) return { repetido: true, dados: atual };
            const removido = { em: quando, por: quem(ator), usuario_id: ator?.id ?? null, motivo };
            tx.update(x.ref, { removido, arquivo_apagar_pendente: true });
            return { repetido: false, dados: { ...atual, removido, arquivo_apagar_pendente: true } };
        });
        let arquivo = 'ja_removido';
        if (r.dados.arquivo_apagar_pendente) {
            try {
                const a = arm();
                if (!a.disponivel) throw new Error('indisponivel');
                await a.apagar(r.dados.caminho);
                await x.ref.update({ arquivo_apagar_pendente: false, arquivo_apagado_em: agoraISO() });
                r.dados.arquivo_apagar_pendente = false;
                arquivo = 'apagado';
            } catch (e) {
                console.error('⚠️ documento (apagar do storage):', e?.message);
                arquivo = 'apagar_pendente';
            }
        }
        return { ok: true, repetido: r.repetido, documento: visao(String(docId), r.dados), arquivo };
    }

    return { listar, enviar, baixar, remover };
}

module.exports = { criarDocumentos, normalizarUpload, corpoParaAuditoria, formatoDe, TIPOS_DOCUMENTO, MAX_BYTES, SUB };
