// services/cadastro/titular.js
// =====================================================
// Fatia A5 (plano cliente-e-contrato, funcao 25 / catalogo CTR-015): troca de
// titular do contrato — a conta passa para outra pessoa (nova ou ja cadastrada).
//
//   - So contrato de registro nosso, nao cancelado, com `versao` + `chave`.
//   - Destino: `cliente_id` (pessoa que ja existe) ou `quem` (pessoa nova, o
//     mesmo passo 1 do wizard; endereco = o de instalacao do contrato; reserva
//     `cad_documentos` na mesma transacao). Lista negra / bloqueado / removido = 409.
//   - Historico: `titulares_hist` no contrato + antes/depois em `cad_edicoes`.
//     Servicos e reserva do login acompanham o contrato. Anotacoes e documentos
//     ficam com a pessoa (nao migram).
//   - Lista de cobranca: o MESMO registro segue o contrato (o mes e do contrato,
//     nada de cobrar duas vezes) e passa a ter nome, CPF e telefones do novo
//     titular; o anterior fica em `titular_anterior`. Mes atual em aberto
//     (pendente/promessa) so passa com `confirmar_debito_atual: true`. Novo titular
//     que ja tem registro PROPRIO na lista = 409 (nunca dois registros da mesma
//     pessoa; resolver a mao).
//   - Carne Efi ativo: OFERTA manual (cancelar as parcelas futuras e gerar para o
//     novo pagador pelo fluxo do carne). Nunca automatico.
//   - SGP: contrato que o SGP conhece -> "Aplicar no SGP" tipo `titular`; contrato
//     ainda esperando o "criar login" da A2 -> o item de login e atualizado.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const NC = require('./novoCliente');
const aplicarSgp = require('./aplicarSgp');
const { ErroCadastro } = require('./contratos');
const { comChave, registroDoSgp, registroEditavel } = require('./operacao');
const { FORA: COMODATO_FORA } = require('./comodato');

// Revisao do PR #83, item 7: so estes status do mes NAO pedem confirmacao (qualquer
// outro — pendente, promessa, bloqueado, desconhecido — e divida ou situacao em aberto).
const STATUS_SEM_DEBITO = ['pago', 'isento', 'cancelado'];
const { fonesCobranca } = require('./edicao');
const { camposTelefone } = require('../../database/camposTelefone');
const { nomeNormalizado } = require('../../database/clienteCobranca');
const { getCicloAtual } = require('../statusService');

const MAX_HIST = 20;
const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function normalizar(b, { contrato = null } = {}) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], n: null };
    for (const k of Object.keys(b)) {
        if (!['chave', 'versao', 'motivo', 'novo_titular', 'confirmar_debito_atual'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    }
    const secreto = NC.campoSecreto(b);
    if (secreto) erros.push({ campo: secreto, mensagem: 'senha nao e gravada no nosso banco' });
    const motivo = texto(b.motivo, 300);
    if (!motivo || motivo.length < 3) erros.push({ campo: 'motivo', mensagem: 'motivo (3 a 300) obrigatorio' });
    if (b.confirmar_debito_atual !== undefined && typeof b.confirmar_debito_atual !== 'boolean') erros.push({ campo: 'confirmar_debito_atual', mensagem: 'true/false' });
    const t = ehObj(b.novo_titular) ? b.novo_titular : null;
    let destino = null;
    if (!t) erros.push({ campo: 'novo_titular', mensagem: 'novo_titular: { cliente_id } ou { quem }' });
    else if (t.cliente_id !== undefined && t.quem !== undefined) erros.push({ campo: 'novo_titular', mensagem: 'mande cliente_id OU quem, nao os dois' });
    else if (t.cliente_id !== undefined) {
        const id = String(t.cliente_id ?? '').trim();
        if (!M.ID_SEGURO.test(id)) erros.push({ campo: 'novo_titular.cliente_id', mensagem: 'cliente invalido' });
        else destino = { cliente_id: id };
    } else if (ehObj(t.quem)) {
        // O passo 1 do wizard da A2 (mesma regra de CPF, nome, contatos).
        const e = contrato?.endereco_instalacao || {};
        const w = NC.normalizar({ quem: t.quem, onde: { ...e, pop_id: contrato?.pop_id ?? '0' } });
        for (const x of w.erros) if (String(x.campo).startsWith('quem')) erros.push({ ...x, campo: `novo_titular.${x.campo}` });
        destino = { quem: w.quem };
    } else erros.push({ campo: 'novo_titular', mensagem: 'novo_titular: { cliente_id } ou { quem }' });
    return { erros, n: { motivo, destino, confirmar_debito_atual: b.confirmar_debito_atual === true } };
}

function corpoParaAuditoria(corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    const r = normalizar(b);
    return {
        chave: typeof b.chave === 'string' ? b.chave.slice(0, 100) : null, versao: Number.isInteger(b.versao) ? b.versao : null,
        titular: r.n, erros: r.erros.map((e) => e.campo),
    };
}

/** deps: { db, agora? }. */
function criarTitular({ db, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const nc = () => NC.criarNovoCliente({ db, agora });

    async function lerContrato(ler, id) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const ref = col(M.COLECOES.contratos).doc(String(id));
        const d = await ler(ref);
        if (!d.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        return { ref, contrato: { id: d.id, ...d.data() } };
    }

    /** Ultimos 12 ciclos (do atual para tras) com registro fora de pago/isento. */
    async function mesesAbertos(ler, refCob, dados) {
        const dia = parseInt(dados?.dia_vencimento, 10);
        const atual = getCicloAtual([10, 20, 30].includes(dia) ? dia : 10, new Date(agora()));
        const total = atual.anoRef * 12 + (atual.mesRef - 1);
        const saida = [];
        for (let i = 0; i < 12; i++) {
            const t = total - i;
            const mes = `${String((t % 12) + 1).padStart(2, '0')}-${Math.floor(t / 12)}`;
            const h = await ler(refCob.collection('historico_pagamentos').doc(mes));
            const st = h.exists ? h.data()?.status : null;
            if (h.exists && !['pago', 'isento'].includes(st)) saida.push({ mes, status: st ?? null });
        }
        return saida;
    }

    /** Registro PROPRIO de outra pessoa/contrato na lista de cobranca (nunca dois). */
    // Revisao do PR #83, item 6: a MESMA regra do wizard da A2 (cobrancaExistente):
    // pelos contratos da pessoa, pelo CPF/CNPJ em digitos E formatado, e pelos
    // ultimos 8 digitos de todos os telefones (registro com CPF vazio ou igual).
    // Qualquer registro (inclusive cancelado) que nao seja o deste contrato conta:
    // a troca nunca deixa a mesma pessoa com dois registros na lista.
    async function jaNaLista(ler, { clienteId, cpf, fones = [], cobIdAtual }) {
        const achados = [];
        const fora = (id) => !id || String(id) === String(cobIdAtual) || !M.ID_SEGURO.test(String(id));
        if (clienteId) {
            const ks = (await ler(col(M.COLECOES.contratos).where('cliente_id', '==', String(clienteId)).limit(20))).docs;
            for (const k of ks) {
                const id = k.data()?.cobranca_cliente_id;
                if (fora(id)) continue;
                if ((await ler(col(M.COLECOES.cobranca).doc(String(id)))).exists) achados.push(String(id));
            }
        }
        if (cpf) {
            const rs = (await ler(col(M.COLECOES.cobranca).where('cpf', 'in', [cpf, NC.formatarDocumento(cpf)]).limit(5))).docs;
            for (const r of rs) if (!fora(r.id)) achados.push(r.id);
        }
        const sufixos = [...new Set(fones.map((t) => M.soDigitos(t)).filter((t) => t.length >= 8).map((t) => t.slice(-8)))].slice(0, 10);
        if (sufixos.length) {
            const rs = (await ler(col(M.COLECOES.cobranca).where('telefones_sufixo', 'array-contains-any', sufixos).limit(5))).docs;
            for (const r of rs) {
                if (fora(r.id)) continue;
                const outroDoc = M.normalizarDocumento(r.data()?.cpf);
                if (!outroDoc || !cpf || outroDoc === cpf) achados.push(r.id);
            }
        }
        return [...new Set(achados)];
    }

    /**
     * Le tudo e decide. `simular` = nao confere versao/debito (vira aviso).
     * Devolve { previa, gravar(tx), campos, avisos }.
     */
    async function preparar(ler, contratoId, corpo, ator, quando, { simular = false } = {}) {
        const { ref, contrato } = await lerContrato(ler, contratoId);
        if (contrato.autoridade_registro !== 'nosso') throw registroDoSgp();
        if (contrato.status === 'cancelado') throw new ErroCadastro(409, { erro: 'Contrato cancelado nao troca de titular.', codigo: 'contrato_cancelado' });
        const r = normalizar(corpo, { contrato });
        if (r.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: r.erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros: r.erros });
        const n = r.n;
        if (!simular && Number(corpo.versao) !== Number(contrato.versao ?? 0)) {
            throw new ErroCadastro(409, { erro: 'Alguem mudou este contrato agora. Confira e tente de novo.', codigo: 'versao', atual: contrato });
        }
        const avisos = [];
        const antigoId = String(contrato.cliente_id ?? '');
        const antigoSnap = antigoId && M.ID_SEGURO.test(antigoId) ? await ler(col(M.COLECOES.clientes).doc(antigoId)) : null;
        const antigo = antigoSnap?.exists ? { id: antigoSnap.id, ...antigoSnap.data() } : { id: antigoId };

        // ── destino ──
        let destino;
        let novo = null;
        if (n.destino.cliente_id) {
            if (n.destino.cliente_id === antigoId) throw new ErroCadastro(409, { erro: 'Esta pessoa ja e a titular do contrato.', codigo: 'mesmo_titular' });
            const d = await ler(col(M.COLECOES.clientes).doc(n.destino.cliente_id));
            if (!d.exists) throw new ErroCadastro(404, { erro: 'Novo titular nao encontrado', codigo: 'titular_nao_encontrado' });
            destino = { id: d.id, ...d.data() };
            if (destino.removido) throw new ErroCadastro(409, { erro: 'O novo titular foi removido do cadastro.', codigo: 'cliente_removido' });
            // Revisao do PR #83, item 9 (decisao): so para cadastro NOSSO ou pessoa nova.
            const dk = (await ler(col(M.COLECOES.contratos).where('cliente_id', '==', destino.id).limit(20))).docs.map((x) => ({ id: x.id, ...x.data() }));
            if (!registroEditavel(destino, dk)) {
                throw new ErroCadastro(409, { erro: 'O novo titular e cadastro de um POP que ainda trabalha no SGP: troque para cadastro nosso ou uma pessoa nova.', codigo: 'destino_registro_do_sgp' });
            }
        } else {
            const q = n.destino.quem;
            if (antigo.cpfcnpj && M.normalizarDocumento(antigo.cpfcnpj) === q.cpfcnpj) throw new ErroCadastro(409, { erro: 'Esta pessoa ja e a titular do contrato.', codigo: 'mesmo_titular' });
            const existentes = await nc().duplicados(ler, q.cpfcnpj);
            const reserva = await ler(col(M.COLECOES.documentos).doc(q.cpfcnpj));
            if (reserva.exists && !existentes.some((e) => e.cliente_id === reserva.data()?.cliente_id)) {
                existentes.push({ cliente_id: reserva.data()?.cliente_id ?? null, nome: null, origem: 'nosso', sgp_cliente_id: null, bloqueado_cadastro: false, onde: 'cadastro' });
            }
            if (existentes.length) {
                throw new ErroCadastro(409, { erro: 'Ja existe cadastro com este CPF/CNPJ: troque para ele (novo_titular.cliente_id).', codigo: 'documento_duplicado', existentes });
            }
            const id = `t${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${contratoId}|${String(corpo.chave ?? '')}`).digest('hex').slice(0, 24)}`;
            novo = {
                id, ref: col(M.COLECOES.clientes).doc(id), reserva: col(M.COLECOES.documentos).doc(q.cpfcnpj),
                dados: {
                    tipo: q.tipo, nome: q.nome, nome_social: q.nome_social, cpfcnpj: q.cpfcnpj, rg: q.rg, rg_emissor: q.rg_emissor,
                    nascimento: q.nascimento, sexo: q.sexo, estado_civil: q.estado_civil, mae: q.mae, pai: q.pai, profissao: q.profissao,
                    nacionalidade: q.nacionalidade, naturalidade: q.naturalidade, pj: q.pj, endereco: contrato.endereco_instalacao ?? null,
                    contatos: q.contatos, observacao: q.observacao, midia: null, bloqueado_cadastro: false,
                    origem: 'nosso', sgp_cliente_id: null, versao: 1, criado_em: quando, criado_por: quem(ator), atualizado_em: quando,
                    criacao: { via: 'troca_titular', contrato_id: String(contratoId) },
                },
            };
            destino = { id, ...novo.dados };
        }
        const docDestino = M.normalizarDocumento(destino.cpfcnpj) || null;
        if (destino.bloqueado_cadastro || (docDestino && await nc().naListaNegra(docDestino, ler))) {
            throw new ErroCadastro(409, { erro: 'O novo titular esta bloqueado para cadastro (lista negra).', codigo: 'bloqueado_cadastro' });
        }

        // ── lista de cobranca ──
        let cob = null;
        const cobId = contrato.cobranca_cliente_id && M.ID_SEGURO.test(String(contrato.cobranca_cliente_id)) ? String(contrato.cobranca_cliente_id) : null;
        if (cobId) {
            if (contrato.cobranca_ligacao_em_revisao) throw new ErroCadastro(409, { erro: 'A ligacao deste contrato com a lista de cobranca esta em revisao (veja divergencias): resolva antes.', codigo: 'cobranca_em_revisao' });
            const refCob = col(M.COLECOES.cobranca).doc(cobId);
            const dc = await ler(refCob);
            const dados = dc.exists ? dc.data() || {} : null;
            if (!dados) cob = { cliente_id: cobId, pulado: 'registro_nao_existe' };
            else if (dados.contrato_id && String(dados.contrato_id) !== String(contratoId)) cob = { cliente_id: cobId, pulado: 'cobranca_de_outro_contrato' };
            else cob = { cliente_id: cobId, ref: refCob, dados };
        }
        const fonesDestino = fonesCobranca(M.contatosLista(destino).lista);
        // Revisao 2 do PR #83, item 5: so ha o que duplicar quando o contrato TEM o registro
        // que vai passar para o novo titular.
        const outros = cob?.ref ? await jaNaLista(ler, { clienteId: novo ? null : destino.id, cpf: docDestino, fones: fonesDestino, cobIdAtual: cobId }) : [];
        if (outros.length) {
            throw new ErroCadastro(409, { erro: 'O novo titular ja tem registro proprio na lista de cobranca: nunca dois registros da mesma pessoa. Resolva a mao (fale com o dono).', codigo: 'titular_ja_na_lista', registros: outros });
        }
        let projecao = null;
        let carne = null;
        if (cob?.ref) {
            const fones = fonesDestino;
            if (!fones.length) throw new ErroCadastro(400, { erro: 'O contrato esta na lista de cobranca: o novo titular precisa de um celular com o aviso "cobranca".', codigo: 'sem_contato_cobranca' });
            // Revisao 2 do PR #83, item 6 (decisao): alem do status do mes, os ultimos 12
            // ciclos do historico; mes registrado fora de pago/isento = em aberto. Tudo isso
            // fica no registro que passa ao novo titular: so com confirmacao, listando os meses.
            const mesesEmAberto = await mesesAbertos(ler, cob.ref, cob.dados);
            const statusAberto = !STATUS_SEM_DEBITO.includes(cob.dados.status);
            if (statusAberto || mesesEmAberto.length) {
                if (!n.confirmar_debito_atual && !simular) {
                    throw new ErroCadastro(409, {
                        erro: `O registro de cobranca tem divida em aberto (${[statusAberto ? `mes atual ${cob.dados.status}` : null, mesesEmAberto.length ? `meses ${mesesEmAberto.map((m) => m.mes).join(', ')}` : null].filter(Boolean).join('; ')}): confirme que o novo titular assume (confirmar_debito_atual).`,
                        codigo: 'confirmar_debito_titular', status: cob.dados.status ?? null, meses_em_aberto: mesesEmAberto,
                    });
                }
                avisos.push(`confirmar_debito_titular: passa para o novo titular (status ${cob.dados.status ?? '-'}; meses em aberto: ${mesesEmAberto.map((m) => m.mes).join(', ') || 'nenhum'}).`);
            }
            const t = camposTelefone(fones);
            projecao = {
                nome: destino.nome ?? null, nome_normalizado: nomeNormalizado(destino.nome ?? ''), cpf: docDestino,
                telefone: t.telefone, telefones: t.telefones, telefones_sufixo: t.telefones_sufixo, cad_cliente_id: destino.id,
                titular_anterior: {
                    cad_cliente_id: antigo.id || null, nome: cob.dados.nome ?? null, cpf: cob.dados.cpf ?? null,
                    telefones: Array.isArray(cob.dados.telefones) ? cob.dados.telefones : [], ate: quando,
                },
                atualizado_em: quando,
            };
            const carnes = (await ler(col('efi_carnes').where('cliente_id', '==', cobId).where('status', '==', 'ativo').limit(20))).docs;
            if (carnes.length) {
                carne = {
                    ativos: carnes.map((d) => d.id), automatico: false,
                    mensagem: 'O carne Efi ativo esta no nome do titular anterior. Se o novo titular vai pagar: cancele as parcelas futuras e gere um carne novo pelo fluxo do carne (nunca automatico).',
                    cancelar: { simular: `POST /api/efi/cliente/${cobId}/cancelar-parcelas/simular`, confirmar: `POST /api/efi/cliente/${cobId}/cancelar-parcelas` },
                    gerar: { simular: 'POST /api/efi/carne/simular', confirmar: 'POST /api/efi/carne', corpo: { cliente_id: cobId } },
                };
            }
        }

        // ── SGP (tarefa manual) ──
        let sgp = null;
        const refLogin = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'login'));
        const login = await ler(refLogin);
        const loginAberto = login.exists && !aplicarSgp.ESTADOS_FIM.includes(login.data()?.estado);
        const nomeDoc = docDestino ? NC.formatarDocumento(docDestino) : 'sem documento';
        if (loginAberto) {
            const atual = login.data() || {};
            const nota = `titular agora e ${destino.nome} (${nomeDoc})`;
            sgp = {
                saida: { estado: 'item_login_atualizado', pendencia_id: refLogin.id, mensagem: `O contrato ainda espera ser criado no SGP: o item foi atualizado (${nota}).` },
                gravar: (tx) => tx.update(refLogin, {
                    campos: { ...(atual.campos || {}), cliente_nome: destino.nome ?? null, cpfcnpj: docDestino },
                    descricao: `${String(atual.descricao || '').split(' | Atualizado: ')[0]} | Atualizado: ${nota}`.slice(0, 1500),
                    atualizado_em: quando, atualizado_por: quem(ator),
                }),
            };
        } else if (contrato.sgp_contrato_id || contrato.origem === 'sgp') {
            const ri = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'titular'));
            const di = await ler(ri);
            const aberto = di.exists && !aplicarSgp.ESTADOS_FIM.includes(di.data()?.estado);
            const item = aplicarSgp.dadosItem({
                contrato_id: String(contratoId), cliente_id: destino.id, pop_id: contrato.pop_id ?? null, tipo: 'titular',
                campos: { sgp_contrato_id: contrato.sgp_contrato_id ?? String(contratoId), titular_nome: destino.nome ?? null, titular_cpfcnpj: docDestino },
                descricao: `No contrato ${contrato.sgp_contrato_id || contratoId} do SGP: alterar titular para ${destino.nome} (${nomeDoc}). Nao migre titulos pelo SGP (a cobranca e nossa).`,
                ator, agoraISO: quando,
            }, { aberto });
            sgp = {
                saida: { estado: 'aplicar_no_sgp', pendencia_id: item.id, tipo: 'titular', mensagem: `Mude no SGP: ${item.dados.descricao}` },
                gravar: (tx) => (aberto ? tx.update(ri, item.dados) : tx.set(ri, item.dados)),
            };
        }

        // ── servicos e reserva do login acompanham o contrato ──
        const servicos = (await ler(col(M.COLECOES.servicos).where('contrato_id', '==', String(contratoId)).limit(20))).docs
            .map((d) => ({ ref: d.ref || col(M.COLECOES.servicos).doc(d.id), id: d.id, ...d.data() }));
        const logins = [];
        for (const s of servicos) {
            const l = typeof s.login_min === 'string' ? s.login_min : (typeof s.login === 'string' ? s.login.toLowerCase() : null);
            if (!l || !M.ID_SEGURO.test(l)) continue;
            const rl = col(M.COLECOES.logins).doc(l);
            const dl = await ler(rl);
            if (dl.exists && String(dl.data()?.contrato_id) === String(contratoId)) logins.push(rl);
        }

        // Revisao do PR #83, item 8: o equipamento que ainda esta fora segue o contrato
        // para o novo titular (na mesma transacao); o devolvido/perdido fica na historia.
        const comodato = (await ler(col(M.COLECOES.comodato).where('contrato_id', '==', String(contratoId)).limit(50))).docs
            .filter((d) => COMODATO_FORA.includes(d.data()?.estado))
            .map((d) => ({ ref: d.ref || col(M.COLECOES.comodato).doc(d.id), id: d.id, versao: d.data()?.versao }));

        const versao = (Number(contrato.versao) || 0) + 1;
        const evento = { de: antigo.id || null, de_nome: antigo.nome ?? null, para: destino.id, para_nome: destino.nome ?? null, em: quando, por: quem(ator), usuario_id: ator?.id ?? null, motivo: n.motivo, novo_cadastro: Boolean(novo) };
        const historico = [...(Array.isArray(contrato.titulares_hist) ? contrato.titulares_hist : []), evento].slice(-MAX_HIST);
        return {
            avisos,
            campos: [{ campo: 'cliente_id', antes: antigo.id || null, depois: destino.id }],
            gravar: (tx) => {
                if (novo) { tx.set(novo.ref, novo.dados); tx.set(novo.reserva, { cliente_id: novo.id, criado_em: quando, criado_por: quem(ator) }); }
                tx.update(ref, { cliente_id: destino.id, titulares_hist: historico, versao, atualizado_em: quando, atualizado_por: quem(ator) });
                for (const s of servicos) tx.update(s.ref, { cliente_id: destino.id, atualizado_em: quando });
                for (const rl of logins) tx.update(rl, { cliente_id: destino.id });
                for (const q of comodato) tx.update(q.ref, { cliente_id: destino.id, versao: (Number(q.versao) || 0) + 1, atualizado_em: quando });
                if (projecao) tx.update(cob.ref, projecao);
                if (sgp) sgp.gravar(tx);
            },
            resposta: {
                contrato_id: String(contratoId), versao, de: { cliente_id: antigo.id || null, nome: antigo.nome ?? null },
                para: { cliente_id: destino.id, nome: destino.nome ?? null, novo_cadastro: Boolean(novo) },
                cobranca: cob ? (cob.ref ? { cliente_id: cob.cliente_id, campos: Object.keys(projecao) } : { cliente_id: cob.cliente_id, pulado: cob.pulado }) : null,
                carne, aplicar_no_sgp: sgp ? [sgp.saida] : [],
                comodato_movido: comodato.map((q) => q.id),
                nao_migram: ['anotacoes', 'documentos'],
                avisos,
            },
        };
    }

    async function simular(contratoId, corpo = {}, ator = null) {
        try {
            const p = await preparar((x) => x.get(), contratoId, corpo, ator, agoraISO(), { simular: true });
            const { contrato } = await lerContrato((x) => x.get(), contratoId);
            return { ok: true, pode_trocar: true, versao: contrato.versao ?? null, previa: p.resposta, avisos: p.avisos };
        } catch (e) {
            if (e instanceof ErroCadastro && e.status !== 404) return { ok: true, pode_trocar: false, recusa: e.corpo };
            throw e;
        }
    }

    async function trocar(contratoId, corpo = {}, ator = null) {
        if (!(Number.isInteger(corpo?.versao) && corpo.versao >= 0)) throw new ErroCadastro(400, { erro: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
        const r0 = normalizar(corpo);
        return comChave(db, {
            tipo: 'titular', alvo: contratoId, corpo, ator, agoraISO,
            normal: { ...r0.n, versao: corpo.versao },
            executar: async ({ ler, quando }) => preparar(ler, contratoId, corpo, ator, quando),
        });
    }

    return { simular, trocar };
}

module.exports = { criarTitular, corpoParaAuditoria, normalizar };
