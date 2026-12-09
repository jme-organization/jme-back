// services/cadastro/remover.js
// =====================================================
// Fatia A5 (plano cliente-e-contrato, funcao 9 / catalogo CLI-024): remover
// cliente do cadastro.
//
//   - So acesso total (dono/administrador), com o id do cliente digitado.
//   - So cliente SEM contrato, ou com TODOS os contratos cancelados e nada em
//     aberto: registro da lista de cobranca (que segue o contrato) fora de
//     cancelado/pago/isento, carne Efi ativo, efeito de cancelamento pendente,
//     equipamento em comodato com o cliente.
//   - SOFT DELETE: o doc fica, com `removido {em, por, motivo}`; a reserva do
//     CPF/CNPJ (`cad_documentos`) e liberada. Editar/contrato novo = 409
//     `cliente_removido`. Anonimizar (LGPD, LEG-010) e outra fase.
//   - Cadastro de POP de socio = 409 registro_do_sgp. Cliente que o SGP conhece
//     ganha item "Aplicar no SGP" (remover la a mao) — nunca escrevemos no SGP.
// =====================================================
'use strict';

const M = require('./modelo');
const aplicarSgp = require('./aplicarSgp');
const { ErroCadastro } = require('./contratos');
const { comChave, registroEditavel, registroDoSgp } = require('./operacao');
const { FORA } = require('./comodato');

const MAX_CONTRATOS = 20;
const STATUS_COBRANCA_FECHADO =['cancelado', 'pago', 'isento'];
const idsDosContratos = (contratos) => contratos.map((c) => String(c.id));
const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function corpoParaAuditoria(corpo = {}) {
    const b = corpo && typeof corpo === 'object' ? corpo : {};
    return { chave: typeof b.chave === 'string' ? b.chave.slice(0, 100) : null, confirmacao: typeof b.confirmacao === 'string' || typeof b.confirmacao === 'number' ? String(b.confirmacao).slice(0, 64) : null, motivo: texto(b.motivo, 300) };
}

/** deps: { db, agora? }. */
function criarRemocao({ db, agora = () => Date.now() } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';

    /** Le tudo o que decide; `ler` = tx.get na transacao. */
    async function avaliar(ler, clienteId) {
        if (!M.ID_SEGURO.test(String(clienteId ?? ''))) return null;
        const refCliente = col(M.COLECOES.clientes).doc(String(clienteId));
        const d = await ler(refCliente);
        if (!d.exists) return null;
        const cliente = { id: d.id, ...d.data() };
        const contratos = (await ler(col(M.COLECOES.contratos).where('cliente_id', '==', String(clienteId)).limit(MAX_CONTRATOS))).docs.map((x) => ({ id: x.id, ...x.data() }));
        const bloqueios = [];
        // Revisao 2 do PR #83, item 4: consulta cheia = pode haver contrato que nao foi
        // lido (e conferido). Nao remove: o dono resolve olhando a ficha.
        if (contratos.length >= MAX_CONTRATOS) bloqueios.push({ codigo: 'muitos_contratos', mensagem: `O cliente tem ${MAX_CONTRATOS} contratos ou mais: nao da para conferir todos aqui.` });
        for (const c of contratos) {
            if (c.status !== 'cancelado') {
                bloqueios.push({ codigo: 'contrato_nao_cancelado', contrato_id: c.id, status: c.status ?? null, mensagem: `Contrato ${c.id} esta ${c.status || 'sem status'}: cancele antes.` });
                continue;
            }
            const e = c.efeitos_cancelamento || {};
            if (e.efi_pendente || e.onu_pendente || e.recolhimento_pendente) {
                bloqueios.push({ codigo: 'efeito_cancelamento_pendente', contrato_id: c.id, mensagem: `Contrato ${c.id} tem efeito do cancelamento pendente (Efi/ONU/recolhimento).` });
            }
            const cobId = c.cobranca_cliente_id;
            if (cobId && M.ID_SEGURO.test(String(cobId))) {
                const cob = await ler(col(M.COLECOES.cobranca).doc(String(cobId)));
                const dados = cob.exists ? cob.data() || {} : null;
                const segue = dados && (!dados.contrato_id || String(dados.contrato_id) === String(c.id));
                if (segue && !STATUS_COBRANCA_FECHADO.includes(dados.status)) {
                    bloqueios.push({ codigo: 'dinheiro_aberto', contrato_id: c.id, cobranca_cliente_id: String(cobId), status: dados.status ?? null, mensagem: `A lista de cobranca (${cobId}) ainda esta ${dados.status || 'sem status'}.` });
                }
                if (segue) {
                    const carnes = await ler(col('efi_carnes').where('cliente_id', '==', String(cobId)).where('status', '==', 'ativo').limit(1));
                    if (!carnes.empty) bloqueios.push({ codigo: 'carne_ativo', contrato_id: c.id, cobranca_cliente_id: String(cobId), mensagem: 'Ha carne Efi ativo: cancele as parcelas antes.' });
                }
            }
        }
        // Revisao do PR #83, item 5: o comodato e do CONTRATO (o cliente_id do item pode
        // ser de antes de uma troca de titular): procura pelos contratos e pelo cliente.
        const vistos = new Map();
        const consultas = [
            ...idsDosContratos(contratos).map((cid) => col(M.COLECOES.comodato).where('contrato_id', '==', cid).limit(50)),
            col(M.COLECOES.comodato).where('cliente_id', '==', String(clienteId)).limit(50),
        ];
        for (const q of consultas) for (const x of (await ler(q)).docs) vistos.set(x.id, x);
        const comodato = [...vistos.values()].filter((x) => FORA.includes(x.data()?.estado));
        if (comodato.length) bloqueios.push({ codigo: 'comodato_com_cliente', itens: comodato.map((x) => x.id), mensagem: 'Ha equipamento em comodato com o cliente: recolha ou marque devolvido/perdido.' });
        return { refCliente, cliente, contratos, bloqueios, editavel: registroEditavel(cliente, contratos) };
    }

    async function simular(clienteId) {
        const a = await avaliar((x) => x.get(), clienteId);
        if (!a) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        const bloqueios = [...a.bloqueios];
        if (a.cliente.removido) bloqueios.unshift({ codigo: 'ja_removido', mensagem: 'Cliente ja removido.' });
        if (!a.editavel) bloqueios.unshift({ codigo: 'registro_do_sgp', mensagem: 'Cadastro de POP que ainda trabalha no SGP: remova la.' });
        return {
            ok: true, cliente: { id: a.cliente.id, nome: a.cliente.nome ?? null }, confirmacao: a.cliente.id,
            contratos: a.contratos.map((c) => ({ id: c.id, status: c.status ?? null })),
            pode_remover: bloqueios.length === 0, bloqueios,
            aplicar_no_sgp: Boolean(a.cliente.sgp_cliente_id),
        };
    }

    async function remover(clienteId, corpo = {}, ator = null, { acessoTotal = false } = {}) {
        if (!acessoTotal) throw new ErroCadastro(403, { erro: 'Remover cliente e so para dono/administrador.', codigo: 'remover_requer_acesso_total' });
        if (String(corpo?.confirmacao ?? '').trim() !== String(clienteId)) throw new ErroCadastro(400, { erro: 'Digite o numero do cliente para confirmar', codigo: 'confirmacao' });
        const motivo = texto(corpo?.motivo, 300);
        if (!motivo || motivo.length < 3) throw new ErroCadastro(400, { erro: 'motivo (3 a 300) obrigatorio', codigo: 'motivo_obrigatorio' });
        return comChave(db, {
            tipo: 'cliente_remover', alvo: clienteId, corpo, ator, agoraISO, normal: { motivo },
            executar: async ({ ler, quando }) => {
                const a = await avaliar(ler, clienteId);
                if (!a) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
                if (a.cliente.removido) throw new ErroCadastro(409, { erro: 'Cliente ja removido.', codigo: 'ja_removido' });
                if (!a.editavel) throw registroDoSgp();
                if (a.bloqueios.length) throw new ErroCadastro(409, { erro: 'Este cliente ainda tem contrato ou algo em aberto.', codigo: 'cliente_com_pendencias', bloqueios: a.bloqueios });
                const doc = M.normalizarDocumento(a.cliente.cpfcnpj);
                let reserva = null;
                if (doc && M.ID_SEGURO.test(doc)) {
                    const r = col(M.COLECOES.documentos).doc(doc);
                    const rd = await ler(r);
                    if (rd.exists && String(rd.data()?.cliente_id) === String(clienteId)) reserva = r;
                }
                let item = null;
                if (a.cliente.sgp_cliente_id) {
                    const contratoId = `cliente-${clienteId}`;
                    const ri = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'outro'));
                    const di = await ler(ri);
                    const aberto = di.exists && !aplicarSgp.ESTADOS_FIM.includes(di.data()?.estado);
                    item = {
                        ref: ri, aberto,
                        dados: aplicarSgp.dadosItem({
                            contrato_id: contratoId, cliente_id: String(clienteId), pop_id: a.contratos[0]?.pop_id ?? null, tipo: 'outro',
                            campos: { sgp_cliente_id: String(a.cliente.sgp_cliente_id), remover_cliente: true },
                            descricao: `Cliente ${a.cliente.sgp_cliente_id} do SGP removido do painel: remova (ou inative) la, se nao tiver contrato.`, ator, agoraISO: quando,
                        }, { aberto }),
                    };
                }
                const removido = { em: quando, por: quem(ator), usuario_id: ator?.id ?? null, motivo };
                const versao = (Number(a.cliente.versao) || 0) + 1;
                return {
                    campos: [{ campo: 'removido', antes: null, depois: removido }],
                    gravar: (tx) => {
                        tx.update(a.refCliente, { removido, versao, atualizado_em: quando, atualizado_por: quem(ator) });
                        if (reserva) tx.delete(reserva);
                        if (item) (item.aberto ? tx.update(item.ref, item.dados.dados) : tx.set(item.ref, item.dados.dados));
                    },
                    resposta: {
                        cliente_id: String(clienteId), removido, versao, reserva_documento_liberada: Boolean(reserva),
                        aplicar_no_sgp: item ? [{ estado: 'aplicar_no_sgp', pendencia_id: item.dados.id, tipo: 'outro', mensagem: `Mude no SGP: ${item.dados.dados.descricao}` }] : [],
                    },
                };
            },
        });
    }

    return { simular, remover };
}

module.exports = { criarRemocao, corpoParaAuditoria };
