// services/cadastro/importar.js
// =====================================================
// Importacao do cadastro a partir da copia `sgp_*` (fatia A1). Uma vez para
// nascer, e de novo sempre que quiser trazer o que os socios mudaram no SGP:
//
//   - IDEMPOTENTE: o id do nosso doc e o id do SGP (cliente, contrato, servico),
//     e cada doc guarda o hash do que veio do SGP (`_hash_sgp`). Rodar duas
//     vezes = mesmos docs, zero escrita na segunda.
//   - NUNCA APAGA: contrato que sumiu da copia so aparece no relatorio.
//   - Autoridade do registro (decisao 1 do dono): contrato `sgp` (POP de socio)
//     e atualizado pela copia; contrato `nosso` (POP JME) NUNCA e sobrescrito —
//     a diferenca entra no relatorio como divergencia.
//   - NAO escreve na lista de cobranca (`clientes`): so aponta para ela
//     (`cobranca_cliente_id`). Nenhum segredo e copiado (senha PPPoE/Wi-Fi ficam
//     no SGP; titulos com boleto/PIX nao entram).
//
// `planejar` e puro (testavel sem banco); `lerFontes` e `gravar` falam com o
// Firestore, sempre paginado por documentId (nunca scan sem limit).
// =====================================================
'use strict';

const crypto = require('node:crypto');
const sgp = require('../sgpService');
const aplicarSgp = require('./aplicarSgp');
const M = require('./modelo');

const LOTE_LEITURA = 300;
const MAX_PAGINAS = 40;          // 12 mil docs por colecao: teto de seguranca
const LOTE_ESCRITA = 400;

const idDe = (obj, chaves = ['id']) => {
    for (const k of chaves) {
        const v = obj?.[k];
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim().replace(/\//g, '_');
    }
    return null;
};

function hashEstavel(valor) {
    const ordenar = (v) => {
        if (Array.isArray(v)) return v.map(ordenar);
        if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordenar(v[k])]));
        return v;
    };
    return crypto.createHash('sha256').update(JSON.stringify(ordenar(valor))).digest('hex').slice(0, 24);
}

const texto = (v, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const numeroOuNull = (v) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : null);

function endereco(e) {
    if (!e || typeof e !== 'object') return null;
    const campos = ['logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'uf', 'cep', 'latitude', 'longitude'];
    const saida = {};
    for (const k of campos) saida[k] = e[k] === undefined || e[k] === '' ? null : e[k];
    return Object.values(saida).some((v) => v !== null) ? saida : null;
}

function tipoPessoa(cliente) {
    const t = M.semAcento(cliente?.tipo);
    if (t.startsWith('j') || M.normalizarDocumento(cliente?.cpfcnpj).length === 14) return 'PJ';
    return 'PF';
}

// ── o que vem do SGP, por doc (so isto entra no hash) ──

function dadosCliente(c) {
    const contatos = c?.contatos && typeof c.contatos === 'object' ? c.contatos : {};
    const lista = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).slice(0, 10) : []);
    return {
        tipo: tipoPessoa(c),
        nome: texto(c?.nome) || '(sem nome)',
        cpfcnpj: M.normalizarDocumento(c?.cpfcnpj) || null,
        sexo: texto(c?.sexo, 20),
        endereco: endereco(c?.endereco),
        // Subcolecao `contatos` com tipo + avisos inscritos e da fatia A3; aqui
        // so guardamos o que o SGP tem, como veio.
        contatos_sgp: { telefones: lista(contatos.telefones), celulares: lista(contatos.celulares), emails: lista(contatos.emails) },
        data_cadastro_sgp: texto(c?.dataCadastro, 40),
    };
}

// So os campos que importam (item 11 da revisao): nada de objeto cru do SGP.
function fidelidade(f) {
    if (!f || typeof f !== 'object') return null;
    const saida = {
        inicio: texto(f.inicio ?? f.data_inicio, 40),
        fim: texto(f.fim ?? f.data_fim, 40),
        meses: numeroOuNull(f.meses ?? f.prazo ?? f.meses_fidelidade),
        multa: numeroOuNull(f.multa ?? f.valor_multa),
    };
    return Object.values(saida).some((v) => v !== null) ? saida : null;
}

/**
 * Ligacao com a lista de cobranca, conferida a cada rodada (item 12). Ligacao
 * nova liga; a mesma limpa a revisao; ligacao que some, troca de cliente ou vira
 * conflito NAO e trocada calada: fica a antiga, marcada `cobranca_ligacao_em_revisao`
 * (o cancelamento com Efi recusa enquanto estiver marcada) e sai como divergencia.
 */
function revisarLigacao(atual, ligacao, id) {
    const achado = ligacao.porContrato.get(id) || null;
    const agora = achado ? achado.id : null;
    const conflito = ligacao.conflitos.includes(id);
    const era = atual?.cobranca_cliente_id ?? null;
    const origem = (c) => (c?.carne_origem === 'efi' ? 'efi' : 'sgp');
    if (!conflito && (era === agora || era === null)) {
        return { dados: { cobranca_cliente_id: agora, cobrado_pelo_painel: Boolean(agora), cobranca_origem: origem(achado), cobranca_ligacao_em_revisao: null } };
    }
    const motivo = conflito ? 'conflito' : (agora ? 'outro_cliente' : 'sem_ligacao');
    const revisao = { era, agora: conflito ? null : agora, motivo };
    return {
        dados: {
            cobranca_cliente_id: era, cobrado_pelo_painel: Boolean(era),
            cobranca_origem: atual?.cobranca_origem ?? 'sgp',
            cobranca_ligacao_em_revisao: revisao,
        },
        divergencia: { campo: 'cobranca_cliente_id', nosso: era, sgp: revisao.agora, motivo },
    };
}

function dadosContrato(k, entrada, planosSgp) {
    const servico0 = (entrada?.servicos || [])[0] || null;
    const planoSgpId = idDe(servico0?.plano) || idDe(k, ['plano_id', 'planointid']);
    const plano = planoSgpId ? planosSgp.get(planoSgpId) : null;
    const preco = numeroOuNull(plano?.preco);
    const status = M.statusDoSgp(k?.status ?? entrada?.status);
    return {
        pop_id: idDe(k, ['pop_id']) || idDe(entrada, ['pop_id']),
        plano_sgp_id: planoSgpId,
        plano_nome: texto(plano?.descricao) || texto(servico0?.plano?.descricao),
        valor_centavos: preco === null ? null : Math.round(preco * 100),
        vencimento_dia: numeroOuNull(entrada?.vencimento ?? k?.vencimento),
        forma_cobranca: texto(entrada?.formaCobranca, 60),
        endereco_instalacao: endereco(entrada?.endereco),
        fidelidade: fidelidade(entrada?.fidelidade),
        // Status que nao reconhecemos fica null (nenhuma transicao sai dele) e
        // conta no relatorio: nunca vira 'ativo' por chute.
        status,
        status_sgp_texto: texto(String(k?.status ?? entrada?.status ?? ''), 40),
        status_desconhecido: status === null,
        status_desde: texto(k?.data_status, 40),
        motivo_status_sgp: texto(k?.motivo_status ?? entrada?.motivo_status),
        data_cadastro_sgp: texto(k?.data_cadastro ?? entrada?.dataCadastro, 40),
    };
}

function dadosServico(s) {
    return {
        tipo: 'internet',
        login: texto(s?.login, 64),
        // Revisao do PR #76, item 6: login minusculo para conferir unicidade sem maiuscula.
        login_min: texto(s?.login, 64)?.toLowerCase() ?? null,
        mac: texto(s?.mac, 32),
        ip: texto(s?.ip, 64),
        grupo: texto(s?.grupo, 64),
        plano_sgp_id: idDe(s?.plano),
        status_sgp: texto(s?.status, 40),
        onu: s?.serial ? { serial: String(s.serial).trim().toUpperCase().slice(0, 32) } : null,
        endereco: endereco(s?.endereco),
    };
}

// Campos que, num contrato `nosso`, sao comparados com a copia (divergencia).
const CAMPOS_DIVERGENCIA = ['status', 'plano_sgp_id', 'vencimento_dia', 'pop_id'];

function divergenciasDe(nosso, doSgp) {
    const saida = [];
    for (const campo of CAMPOS_DIVERGENCIA) {
        const a = nosso?.[campo] ?? null;
        const b = doSgp?.[campo] ?? null;
        if (String(a ?? '') !== String(b ?? '')) saida.push({ campo, nosso: a, sgp: b });
    }
    return saida;
}

/**
 * Cliente da lista de cobranca -> contrato do SGP. Mesma regra da cobranca
 * (`resolverIdentidade`: login PPPoE primeiro, CPF so com o nome batendo) e
 * `sgp_contrato` gravado na baixa quando for do mesmo cliente. Dois clientes do
 * painel no mesmo contrato = nenhum dos dois liga (relatorio).
 */
function ligarCobranca(clientesPainel, sgpClientes) {
    const indice = sgp.indexarBase(sgpClientes);
    const porContrato = new Map();
    const conflitos = new Set();
    const semLigacao = [];
    for (const c of clientesPainel) {
        // Revisao 2 do PR #76, item 5: registro nascido/reaproveitado no cadastro
        // proprio ja e ligado pelo NOSSO contrato (contrato_id / vinculo_sgp). Casar
        // pelo SGP aqui poderia amarra-lo a um contrato antigo da mesma pessoa.
        if (c.contrato_id || c.origem === 'cadastro_proprio') continue;
        let contratoId = null;
        const ident = sgp.resolverIdentidade(c, indice);
        if (ident.confiavel && ident.cliente) {
            const doCliente = (ident.cliente.contratos || []).map((k) => idDe(k, ['id_contrato', 'id']));
            if (c.sgp_contrato && doCliente.includes(String(c.sgp_contrato))) contratoId = String(c.sgp_contrato);
            else if (ident.via === 'login') contratoId = idDe(ident.contrato, ['id_contrato', 'id']);
            else if (doCliente.length === 1) contratoId = doCliente[0];
        }
        if (!contratoId) { semLigacao.push({ id: c.id, nome: c.nome || null, motivo: ident.motivo || 'contrato ambiguo' }); continue; }
        if (porContrato.has(contratoId)) { conflitos.add(contratoId); continue; }
        porContrato.set(contratoId, c);
    }
    for (const k of conflitos) porContrato.delete(k);
    return { porContrato, conflitos: [...conflitos], semLigacao };
}

/**
 * Contratos nascidos no nosso painel (fatia A2, `origem:'nosso'`). O SGP so
 * fica sabendo deles quando alguem cria o login la (item "Aplicar no SGP"); a
 * copia entao mostra um contrato NOVO, com outro id. Aqui ele e LIGADO ao nosso
 * (CPF/CNPJ + login PPPoE), nunca vira um segundo contrato:
 *   - ligados: sgp_contrato_id -> nosso id (rodadas seguintes);
 *   - aguardando: 'cpf|login' -> { contratoId, servicoId, clienteId }.
 * Cliente nosso por CPF/CNPJ: o cliente do SGP com o mesmo documento nao vira
 * outro cad_cliente (so ganha o `sgp_cliente_id`).
 */
function indiceDosNossos(cad) {
    const ligados = new Map();
    const aguardando = new Map();
    const clientePorDoc = new Map();
    for (const [id, c] of cad.clientes) {
        const doc = M.normalizarDocumento(c?.cpfcnpj);
        if (c?.origem === 'nosso' && doc) clientePorDoc.set(doc, { id, ...c });
    }
    const servicosPorContrato = new Map();
    for (const [sid, s] of cad.servicos) {
        if (s?.origem !== 'nosso' || !s.contrato_id) continue;
        const k = String(s.contrato_id);
        if (!servicosPorContrato.has(k)) servicosPorContrato.set(k, []);
        servicosPorContrato.get(k).push({ id: sid, ...s });
    }
    // Revisao 2 do PR #76, itens 6 e 7: fora da espera o que saiu (cancelado,
    // inviavel, servico inativo); cliente sem CPF casa por sgp_cliente_id|login; a
    // mesma chave em dois contratos e ambigua (nenhum liga; vai para o relatorio).
    const aguardandoPorCliente = new Map();
    const porLogin = new Map();
    const duplicados = [];
    const ambiguas = new Set();
    const por = (mapa, chave, v, tipo) => {
        if (ambiguas.has(`${tipo}:${chave}`)) return;
        const ja = mapa.get(chave);
        if (ja && ja.contratoId !== v.contratoId) {
            duplicados.push({ chave, tipo, contratos: [ja.contratoId, v.contratoId] });
            ambiguas.add(`${tipo}:${chave}`);
            mapa.delete(chave);
            return;
        }
        mapa.set(chave, v);
    };
    for (const [id, c] of cad.contratos) {
        if (c?.origem !== 'nosso') continue;
        if (c.sgp_contrato_id) { ligados.set(String(c.sgp_contrato_id), id); continue; }
        if (c.status === 'cancelado' || c.status === 'inviavel') continue;
        const cli = cad.clientes.get(String(c.cliente_id));
        const doc = M.normalizarDocumento(cli?.cpfcnpj);
        const sgpCli = cli?.sgp_cliente_id ? String(cli.sgp_cliente_id) : null;
        for (const s of servicosPorContrato.get(id) || []) {
            if (!s.login || s.ativo === false) continue;
            const login = String(s.login).toLowerCase();
            const v = { contratoId: id, servicoId: s.id, clienteId: String(c.cliente_id), login };
            if (doc) por(aguardando, `${doc}|${login}`, v, 'documento');
            if (sgpCli) por(aguardandoPorCliente, `${sgpCli}|${login}`, v, 'cliente');
            por(porLogin, login, v, 'login');
        }
    }
    return { ligados, aguardando, aguardandoPorCliente, porLogin, clientePorDoc, duplicados };
}

/**
 * Plano da importacao, sem tocar no banco.
 * fontes: { sgpClientes[], sgpContratos[], sgpPlanos[], clientesPainel[], planosNossos[],
 *           cad: { clientes: Map, contratos: Map, servicos: Map } } (Maps id -> doc atual)
 * Devolve { escritas: [{ colecao, id, dados, sub? }], relatorio }.
 */
function planejar(fontes, { agoraISO = new Date().toISOString() } = {}) {
    const cad = fontes.cad || { clientes: new Map(), contratos: new Map(), servicos: new Map() };
    const planosSgp = new Map((fontes.sgpPlanos || []).map((p) => [idDe(p), p]));
    const planoNosso = new Map();
    for (const p of fontes.planosNossos || []) if (p.origem_sgp_id !== undefined && p.origem_sgp_id !== null) planoNosso.set(String(p.origem_sgp_id), p.id);
    const clientesSgp = new Map((fontes.sgpClientes || []).map((c) => [idDe(c), c]));
    const nossos = indiceDosNossos(cad);
    // Itens "Aplicar no SGP" de login ainda abertos (id -> item), para fechar ao ligar.
    const itensLogin = fontes.itensLoginAbertos || new Map();
    // Cliente do SGP que e a mesma pessoa de um cliente do painel: sgp id -> nosso id.
    const clienteMesclado = new Map();
    const clientesNossos = new Set([...cad.contratos.values()].filter((k) => k?.autoridade_registro === 'nosso' && k.cliente_id !== undefined && k.cliente_id !== null).map((k) => String(k.cliente_id)));
    const ligacao = ligarCobranca(fontes.clientesPainel || [], fontes.sgpClientes || []);

    const escritas = [];
    const rel = {
        clientes: { criar: 0, atualizar: 0, iguais: 0 },
        contratos: { criar: 0, atualizar: 0, iguais: 0, nosso: 0, sgp: 0 },
        servicos: { criar: 0, atualizar: 0, iguais: 0 },
        historico_sgp: 0,
        cobranca: { ligados: ligacao.porContrato.size, conflitos: ligacao.conflitos, sem_ligacao: ligacao.semLigacao.length },
        divergencias: [],
        pulados: [],
        sumiram_da_copia: [],
        status_desconhecido: 0,
        // Fatia A2: contratos do nosso painel ligados ao contrato que o SGP criou.
        vinculados: [],
        vinculados_iguais: 0,
        // Mesmo CPF/CNPJ de um cliente do painel, sem o login esperado: revisar.
        conflitos_documento: [],
        // Login que o nosso espera, num contrato do SGP de OUTRA pessoa: revisar (nao importa).
        conflitos_login: [],
        // Mesma chave de espera em dois contratos nossos (nenhum liga sozinho).
        aguardando_duplicados: nossos.duplicados,
    };

    const meta = (atual) => ({
        versao: (Number(atual?.versao) || 0) + 1,
        atualizado_em: agoraISO,
        ...(atual ? {} : { criado_em: agoraISO, origem: 'sgp' }),
    });

    // Clientes (inclusive quem nao tem contrato: o cadastro e da pessoa).
    for (const [id, c] of clientesSgp) {
        if (!id) continue;
        const dados = dadosCliente(c);
        const hash = hashEstavel(dados);
        const atual = cad.clientes.get(id);
        // Fatia A2: mesmo documento de um cliente nascido no nosso painel = e ele
        // (o SGP so ganhou a copia porque alguem aplicou la). Nao duplica.
        // Revisao do PR #76, item 7: so e a MESMA pessoa se o cliente do SGP tem um
        // contrato com o login que o nosso espera (ou ja ligado). Mesmo documento sem
        // esse login = conflito para revisar; o cliente do SGP entra normalmente
        // (cliente real nunca some calado).
        const porDoc = dados.cpfcnpj ? nossos.clientePorDoc.get(dados.cpfcnpj) : null;
        const loginsCli = (c.contratos || []).flatMap((k) => [k?.contratoCentralLogin, ...(k?.servicos || []).map((s) => s?.login)])
            .filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim().toLowerCase());
        const casaLogin = Boolean(porDoc) && (loginsCli.some((l) => nossos.aguardando.has(`${dados.cpfcnpj}|${l}`))
            || (c.contratos || []).some((k) => nossos.ligados.has(idDe(k, ['id_contrato', 'id']))));
        if (porDoc && !casaLogin) {
            rel.conflitos_documento.push({ sgp_cliente_id: id, cliente_id: porDoc.id, cpfcnpj: dados.cpfcnpj, motivo: 'mesmo_documento_sem_login_igual' });
            if (porDoc.conflito_documento?.sgp_cliente_id !== id) {
                escritas.push({ colecao: M.COLECOES.clientes, id: porDoc.id, merge: true, dados: { conflito_documento: { sgp_cliente_id: id, motivo: 'mesmo_documento_sem_login_igual', em: agoraISO }, atualizado_em: agoraISO } });
            }
        }
        const nossoDoc = !atual && casaLogin ? porDoc : null;
        if (nossoDoc) {
            clienteMesclado.set(id, nossoDoc.id);
            rel.clientes.iguais++;
            if (!nossoDoc.sgp_cliente_id) {
                escritas.push({ colecao: M.COLECOES.clientes, id: nossoDoc.id, merge: true, dados: { sgp_cliente_id: id, atualizado_em: agoraISO } });
                nossoDoc.sgp_cliente_id = id;
            }
            continue;
        }
        // Cliente com algum contrato `nosso` nao e sobrescrito.
        const doNosso = (c.contratos || []).some((k) => M.autoridadeRegistro(idDe(k, ['pop_id'])) === 'nosso');
        if (atual && atual._hash_sgp === hash) { rel.clientes.iguais++; continue; }
        // Revisao do PR #79, item 1: cliente com contrato de registro NOSSO no
        // nosso banco (nao so pela copia) tambem nao e sobrescrito — o painel pode
        // ter editado nome/CPF/contatos. O que o SGP mudou vira divergencia.
        if (atual && (doNosso || clientesNossos.has(String(id)))) {
            if (atual._hash_sgp && atual._hash_sgp !== hash) rel.divergencias.push({ cliente_id: id, campo: 'cliente', motivo: 'sgp_mudou_cliente_de_registro_nosso' });
            rel.clientes.iguais++;
            continue;
        }
        rel.clientes[atual ? 'atualizar' : 'criar']++;
        escritas.push({ colecao: M.COLECOES.clientes, id, merge: true, dados: { ...dados, sgp_cliente_id: id, _hash_sgp: hash, ...meta(atual) } });
    }

    const vistos = new Set();
    for (const k of fontes.sgpContratos || []) {
        const id = idDe(k, ['id_contrato', 'id']);
        if (!id) { rel.pulados.push({ id: null, motivo: 'sem_id' }); continue; }
        vistos.add(id);
        const idCliente = idDe(k, ['id_cliente']);
        const cliente = idCliente ? clientesSgp.get(idCliente) : null;
        if (!cliente) { rel.pulados.push({ id, motivo: 'cliente_fora_da_copia' }); continue; }
        const entrada = (cliente.contratos || []).find((x) => idDe(x, ['id_contrato', 'id']) === id) || null;
        const doSgp = dadosContrato(k, entrada, planosSgp);
        if (doSgp.status_desconhecido) rel.status_desconhecido++;

        // Fatia A2: contrato do nosso painel ja ligado a este do SGP. O nosso manda:
        // so a diferenca sai como divergencia; nada e escrito, nem servico.
        const ligadoA = nossos.ligados.get(id);
        if (ligadoA) {
            const nosso = cad.contratos.get(ligadoA);
            for (const d of divergenciasDe(nosso, doSgp)) rel.divergencias.push({ contrato_id: ligadoA, sgp_contrato_id: id, ...d });
            rel.vinculados_iguais++;
            continue;
        }
        if (!cad.contratos.has(id)) {
            const doc = M.normalizarDocumento(cliente.cpfcnpj);
            const logins = [entrada?.contratoCentralLogin, k?.contratoCentralLogin, ...(entrada?.servicos || []).map((s) => s?.login)]
                .filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim().toLowerCase());
            const achado = (doc ? logins.map((l) => nossos.aguardando.get(`${doc}|${l}`)).find(Boolean) : null)
                || logins.map((l) => nossos.aguardandoPorCliente.get(`${idCliente}|${l}`)).find(Boolean) || null;
            // Login de um contrato nosso em espera, mas outra pessoa (CPF e cliente nao
            // batem): conflito para revisar, nunca um contrato duplicado.
            const deOutro = achado ? null : logins.map((l) => nossos.porLogin.get(l)).find(Boolean);
            if (deOutro) {
                rel.conflitos_login.push({ sgp_contrato_id: id, sgp_cliente_id: idCliente, contrato_id: deOutro.contratoId, login: deOutro.login });
                continue;
            }
            if (achado) {
                const nosso = cad.contratos.get(achado.contratoId);
                const servicoSgp = (entrada?.servicos || []).find((s) => String(s?.login || '').trim().toLowerCase() === achado.login) || null;
                const grupoNosso = { grupo: achado.contratoId, base: nosso?.versao ?? null };
                escritas.push({
                    colecao: M.COLECOES.contratos, id: achado.contratoId, merge: true, ...grupoNosso,
                    dados: {
                        sgp_contrato_id: id,
                        vinculo_sgp: { estado: 'vinculado', sgp_contrato_id: id, sgp_cliente_id: idCliente, pendencia_id: nosso?.vinculo_sgp?.pendencia_id ?? null, em: agoraISO },
                        versao: (Number(nosso?.versao) || 0) + 1, atualizado_em: agoraISO,
                    },
                });
                escritas.push({
                    colecao: M.COLECOES.servicos, id: achado.servicoId, merge: true, ...grupoNosso,
                    dados: { sgp_servico_id: idDe(servicoSgp), atualizado_em: agoraISO },
                });
                const itemId = aplicarSgp.idDoItem(achado.contratoId, 'login');
                if (itensLogin.has(itemId)) {
                    escritas.push({
                        colecao: aplicarSgp.COLECAO, id: itemId, merge: true, ...grupoNosso,
                        dados: { estado: 'fechada_auto', concluido_em: agoraISO, concluido_por: 'copia do SGP', nota: `A copia do SGP mostra o contrato ${id} com este CPF/CNPJ e login: ligado.` },
                    });
                }
                for (const d of divergenciasDe(nosso, doSgp)) rel.divergencias.push({ contrato_id: achado.contratoId, sgp_contrato_id: id, ...d });
                rel.vinculados.push({ contrato_id: achado.contratoId, sgp_contrato_id: id, login: achado.login, item_fechado: itensLogin.has(itemId) ? itemId : null });
                // Nao liga duas vezes o mesmo nosso contrato na mesma rodada.
                for (const mapa of [nossos.aguardando, nossos.aguardandoPorCliente, nossos.porLogin]) {
                    for (const [chave, v] of mapa) if (v.contratoId === achado.contratoId) mapa.delete(chave);
                }
                nossos.ligados.set(id, achado.contratoId);
                continue;
            }
        }
        const hash = hashEstavel(doSgp);
        const atual = cad.contratos.get(id);
        // Grupo do contrato: contrato + historico + servicos numa transacao, com a
        // `versao` lida agora como condicao (item 8 da revisao do PR #74).
        const grupo = { grupo: id, base: atual ? (atual.versao ?? null) : null };

        // Item 9: 'nosso' nunca e rebaixado calado; 'sgp' recalcula do POP atual
        // e da config (POP que passou a ser nosso e adotado).
        const autCalc = M.autoridadeRegistro(doSgp.pop_id);
        const autReg = atual?.autoridade_registro === 'nosso' ? 'nosso' : autCalc;
        if (atual?.autoridade_registro === 'nosso' && autCalc !== 'nosso') {
            rel.divergencias.push({ contrato_id: id, campo: 'autoridade_registro', nosso: 'nosso', sgp: autCalc });
        }
        rel.contratos[autReg]++;

        // Item 12: a ligacao com a cobranca e conferida a cada rodada.
        const lig = revisarLigacao(atual, ligacao, id);
        if (lig.divergencia) rel.divergencias.push({ contrato_id: id, ...lig.divergencia });
        const ligacaoMudou = !atual
            || (atual.cobranca_cliente_id ?? null) !== lig.dados.cobranca_cliente_id
            || JSON.stringify(atual.cobranca_ligacao_em_revisao ?? null) !== JSON.stringify(lig.dados.cobranca_ligacao_em_revisao);

        // Item 8: mudanca de status do PAINEL mais nova que a da copia nao e
        // desfeita (ex.: suspenso pela ponte, a copia ainda nao viu).
        // Revisao 2, item 7: datas normalizadas para Brasilia antes de comparar;
        // EMPATE = SGP vence. A marca `divergencia_painel` deixa isso visivel e
        // resolvivel na tela de divergencias tambem para contrato do socio.
        const painelMaisNovo = Boolean(atual) && autReg !== 'nosso' && atual.status_origem === 'painel' && atual.status !== doSgp.status
            && M.painelMaisNovo(atual.status_desde, doSgp.status_desde);
        const marcaPainel = painelMaisNovo ? { painel: atual.status, sgp: doSgp.status, sgp_desde: doSgp.status_desde ?? null } : null;
        const marcaMudou = Boolean(atual) && autReg !== 'nosso' && JSON.stringify(atual.divergencia_painel ?? null) !== JSON.stringify(marcaPainel);
        if (painelMaisNovo) rel.divergencias.push({ contrato_id: id, campo: 'status', nosso: atual.status, sgp: doSgp.status, motivo: 'painel_mais_novo' });

        if (atual && autReg === 'nosso') {
            // Nosso banco manda: so registra a diferenca (e mexe so na ligacao).
            for (const d of divergenciasDe(atual, doSgp)) rel.divergencias.push({ contrato_id: id, ...d });
            if (ligacaoMudou || atual.autoridade_registro !== 'nosso') {
                escritas.push({ colecao: M.COLECOES.contratos, id, merge: true, ...grupo, dados: { ...lig.dados, autoridade_registro: 'nosso', versao: (Number(atual.versao) || 0) + 1, atualizado_em: agoraISO } });
                rel.contratos.atualizar++;
            } else rel.contratos.iguais++;
        } else if (atual && atual._hash_sgp === hash && !ligacaoMudou && !marcaMudou && atual.autoridade_registro === autReg) {
            rel.contratos.iguais++;
        } else {
            rel.contratos[atual ? 'atualizar' : 'criar']++;
            const planoId = doSgp.plano_sgp_id ? planoNosso.get(doSgp.plano_sgp_id) || null : null;
            const { status_desconhecido, ...semFlag } = doSgp;
            const statusCampos = painelMaisNovo
                ? { status: atual.status, status_desde: atual.status_desde ?? null, status_origem: 'painel' }
                : { status: doSgp.status, status_desde: doSgp.status_desde, status_origem: 'sgp' };
            escritas.push({
                colecao: M.COLECOES.contratos, id, merge: true, ...grupo,
                dados: {
                    ...semFlag, ...statusCampos, ...lig.dados, divergencia_painel: marcaPainel,
                    status_desconhecido: status_desconhecido || false,
                    cliente_id: clienteMesclado.get(idCliente) || idCliente, plano_id: planoId, sgp_contrato_id: id,
                    autoridade_registro: autReg, autoridade_rede: atual?.autoridade_rede || 'sgp',
                    _hash_sgp: hash, ...meta(atual),
                },
            });
            // Historico: o nascimento, e a mudanca de status que veio do SGP (modo 'sgp').
            const de = atual?.status ?? null;
            if (!atual || (!painelMaisNovo && de !== doSgp.status)) {
                const idHist = atual ? `sgp-${hashEstavel([de, doSgp.status, doSgp.status_desde])}` : 'importacao';
                escritas.push({
                    colecao: M.COLECOES.contratos, id, sub: M.SUB_HISTORICO, subId: idHist, ...grupo,
                    dados: {
                        de, para: doSgp.status, motivo_id: null, motivo: doSgp.motivo_status_sgp,
                        modo: atual ? 'sgp' : 'importacao', usuario_id: null, usuario_nome: 'importacao do SGP',
                        quando: agoraISO, observacao: null,
                    },
                });
                if (atual) rel.historico_sgp++;
            }
        }

        // Servicos do contrato.
        for (const s of entrada?.servicos || []) {
            const sid = idDe(s);
            if (!sid) continue;
            const dados = dadosServico(s);
            const h = hashEstavel(dados);
            const at = cad.servicos.get(sid);
            if (at && autReg === 'nosso' && at._hash_sgp !== h && dados.login_min && at.login_min !== dados.login_min && String(at.login || '').toLowerCase() === dados.login_min) {
                // Registro nosso nao e sobrescrito; so ganha o campo minusculo (uma vez).
                escritas.push({ colecao: M.COLECOES.servicos, id: sid, merge: true, grupo: id, base: atual ? (atual.versao ?? null) : null, dados: { login_min: dados.login_min } });
                rel.servicos.atualizar++;
                continue;
            }
            if (at && (at._hash_sgp === h || autReg === 'nosso')) { rel.servicos.iguais++; continue; }
            rel.servicos[at ? 'atualizar' : 'criar']++;
            escritas.push({
                colecao: M.COLECOES.servicos, id: sid, merge: true, grupo: id, base: atual ? (atual.versao ?? null) : null,
                dados: {
                    ...dados, contrato_id: id, cliente_id: clienteMesclado.get(idCliente) || idCliente, nas_id: at?.nas_id ?? null,
                    origem: at?.origem || 'sgp', autoridade_rede: 'sgp', sgp_servico_id: sid,
                    _hash_sgp: h, ...meta(at),
                },
            });
        }
    }
    for (const id of cad.contratos.keys()) if (!vistos.has(id) && cad.contratos.get(id)?.origem === 'sgp') rel.sumiram_da_copia.push(id);

    return { escritas, relatorio: rel };
}

// ── banco ──

async function lerTudo(db, colecao, { campos = null } = {}) {
    const saida = [];
    let cursor = null;
    for (let i = 0; i < MAX_PAGINAS; i++) {
        let q = db.collection(colecao).orderBy('__name__');
        if (campos) q = q.select(...campos);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.limit(LOTE_LEITURA).get();
        for (const d of snap.docs) saida.push({ id: d.id, ...(d.data() || {}) });
        if (snap.docs.length < LOTE_LEITURA) return saida;
        cursor = snap.docs[snap.docs.length - 1].id;
    }
    throw new Error(`${colecao}: passou de ${MAX_PAGINAS * LOTE_LEITURA} docs (teto da importacao)`);
}

async function lerFontes(db) {
    const [sgpClientes, sgpContratos, sgpPlanos, clientesPainel, planosNossos, cadClientes, cadContratos, cadServicos] = await Promise.all([
        lerTudo(db, 'sgp_clientes'), lerTudo(db, 'sgp_contratos'), lerTudo(db, 'sgp_planos'),
        lerTudo(db, M.COLECOES.cobranca), lerTudo(db, 'planos'),
        lerTudo(db, M.COLECOES.clientes), lerTudo(db, M.COLECOES.contratos), lerTudo(db, M.COLECOES.servicos),
    ]);
    const mapa = (lista) => new Map(lista.map((d) => [d.id, d]));
    // Itens "Aplicar no SGP" de login abertos (fatia A2): poucos; consulta com limit.
    const itens = await db.collection(aplicarSgp.COLECAO).where('tipo', '==', 'login').where('estado', '==', 'aberta').limit(500).get();
    return {
        sgpClientes, sgpContratos, sgpPlanos, clientesPainel, planosNossos,
        cad: { clientes: mapa(cadClientes), contratos: mapa(cadContratos), servicos: mapa(cadServicos) },
        itensLoginAbertos: new Map(itens.docs.map((d) => [d.id, { id: d.id, ...d.data() }])),
    };
}

/** Motivos padrao que ainda nao existem em `cad_motivos` (nunca sobrescreve o editado). */
async function escritasDeMotivos(db, agoraISO) {
    const atuais = new Set((await lerTudo(db, M.COLECOES.motivos, { campos: ['descricao'] })).map((d) => d.id));
    return M.MOTIVOS_PADRAO.filter((m) => !atuais.has(m.id)).map((m) => ({
        colecao: M.COLECOES.motivos, id: m.id, dados: { descricao: m.descricao, para: m.para, ativo: true, origem: 'padrao', criado_em: agoraISO },
    }));
}

const refDe = (db, e) => (e.sub
    ? db.collection(e.colecao).doc(e.id).collection(e.sub).doc(e.subId)
    : db.collection(e.colecao).doc(e.id));

/**
 * Grava. Fora de grupo (clientes, motivos): lote com merge. Cada contrato (com
 * historico e servicos) vai numa TRANSACAO que confere a `versao` lida no plano
 * (item 8 da revisao): se o painel mexeu no meio, nada daquele contrato e
 * gravado e ele volta em `conflitos` para ser replanejado.
 */
async function gravar(db, escritas) {
    let feitas = 0;
    const soltas = escritas.filter((e) => !e.grupo);
    for (let i = 0; i < soltas.length; i += LOTE_ESCRITA) {
        const batch = db.batch();
        for (const e of soltas.slice(i, i + LOTE_ESCRITA)) batch.set(refDe(db, e), e.dados, e.merge ? { merge: true } : undefined);
        await batch.commit();
        feitas += Math.min(LOTE_ESCRITA, soltas.length - i);
    }
    const grupos = new Map();
    for (const e of escritas) if (e.grupo) { if (!grupos.has(e.grupo)) grupos.set(e.grupo, []); grupos.get(e.grupo).push(e); }
    const conflitos = [];
    for (const [id, lista] of grupos) {
        const base = lista[0].base ?? null;
        const ok = await db.runTransaction(async (tx) => {
            const s = await tx.get(db.collection(M.COLECOES.contratos).doc(id));
            const agora = s.exists ? (s.data()?.versao ?? null) : null;
            if (agora !== base) return false;
            for (const e of lista) tx.set(refDe(db, e), e.dados, e.merge ? { merge: true } : undefined);
            return true;
        });
        if (ok) feitas += lista.length; else conflitos.push(id);
    }
    return { feitas, conflitos };
}

/** Roda a importacao. `gravar:false` (padrao) so devolve o relatorio. */
async function importar(db, { gravar: escrever = false, agoraISO = new Date().toISOString() } = {}) {
    const fontes = await lerFontes(db);
    const { escritas, relatorio } = planejar(fontes, { agoraISO });
    const motivos = await escritasDeMotivos(db, agoraISO);
    const todas = [...escritas, ...motivos];
    relatorio.motivos_novos = motivos.length;
    relatorio.lidos = {
        sgp_clientes: fontes.sgpClientes.length, sgp_contratos: fontes.sgpContratos.length,
        sgp_planos: fontes.sgpPlanos.length, clientes_cobranca: fontes.clientesPainel.length,
    };
    relatorio.escritas_planejadas = todas.length;
    relatorio.gravou = false;
    relatorio.conflitos_replanejados = [];
    relatorio.conflitos_nao_resolvidos = [];
    if (escrever) {
        let r = await gravar(db, todas);
        let feitas = r.feitas;
        // Replaneja so os contratos em conflito, com o doc de agora (uma vez).
        if (r.conflitos.length) {
            relatorio.conflitos_replanejados = r.conflitos;
            for (const id of r.conflitos) {
                const d = await db.collection(M.COLECOES.contratos).doc(id).get();
                if (d.exists) fontes.cad.contratos.set(id, { id, ...d.data() }); else fontes.cad.contratos.delete(id);
            }
            const alvo = new Set(r.conflitos);
            const novo = planejar(fontes, { agoraISO }).escritas.filter((e) => e.grupo && alvo.has(e.grupo));
            r = await gravar(db, novo);
            feitas += r.feitas;
            relatorio.conflitos_nao_resolvidos = r.conflitos;
        }
        relatorio.escritas_feitas = feitas;
        relatorio.gravou = true;
    }
    return relatorio;
}

module.exports = { planejar, importar, lerFontes, lerTudo, ligarCobranca, divergenciasDe, dadosContrato, hashEstavel, CAMPOS_DIVERGENCIA };
