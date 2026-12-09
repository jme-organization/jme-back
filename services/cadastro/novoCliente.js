// services/cadastro/novoCliente.js
// =====================================================
// Fatia A2 do plano .specs/planos/cliente-e-contrato.md: wizard de cliente novo
// (e de contrato novo para cliente que ja existe), funcoes 1, 2, 11 e 28.
//
// Arquitetura (decisao do dono, 06/12/2026): sistema independente. Cliente novo
// nasce SO no nosso banco. NADA e criado no SGP pela API — o cadastro de
// contrato do SGP pode gerar boleto de verdade. Enquanto a rede do servico e do
// SGP (NAS nao migrado: todos hoje), o login PPPoE/ONU e criado A MAO no SGP:
// o cadastro abre o item "Aplicar no SGP" com tudo o que o operador precisa. Quando
// a copia do SGP mostrar um contrato com o mesmo CPF/CNPJ + login, a importacao
// LIGA esse contrato ao nosso (guarda `sgp_contrato_id`, fecha o item) em vez de
// criar outro (services/cadastro/importar.js).
//
// Regras:
//   - Tudo numa transacao: cliente + contrato (+ historico) + servico + reserva
//     do login (`cad_logins/<login>`) + doc da lista de cobranca + item "Aplicar
//     no SGP". Ou tudo, ou nada.
//   - Idempotente: os ids nascem da chave do pedido (`chave`, uma por wizard) e de
//     quem pede. Clique duplo = mesma resposta (`repetido: true`), nada em dobro.
//   - CPF/CNPJ conferido (digito) e procurado no nosso cadastro e na copia do SGP:
//     ja existe = 409 com os ids, e o caminho e "novo contrato para ele".
//   - Login PPPoE unico contra o nosso cadastro (inclusive os importados) e a copia.
//   - Senha PPPoE/Wi-Fi NAO entra no nosso banco (fatia B: so no Postgres do RADIUS).
//   - Carne Efi e opcional e reusa o fluxo que existe (services/efi/carneFluxo.js).
//   - Toda consulta com limit.
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const aplicarSgp = require('./aplicarSgp');
const { ErroCadastro } = require('./contratos');
const { docClienteCobranca } = require('../../database/clienteCobranca');
// Mesmo conferidor de CPF do carne Efi (um so lugar decide o digito).
const { cpfValido } = require('../efi/carneFluxo');

const LOGIN_OK = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const SERIAL_OK = /^[A-Z0-9]{8,16}$/;
const MAC_OK = /^([0-9A-F]{2}[:-]){5}[0-9A-F]{2}$/;
const IPV4_OK = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const DATA_OK = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;
const MAX_FONES = 5;
const PALAVRAS_FRACAS = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
// Segredo nunca entra por aqui (a auditoria grava o corpo da intencao).
// Mesma regra da porta (config/permissoesRotas.js, revisao do PR #76 item 11).
const CAMPOS_SECRETOS = /senha|pass|secret|token/i;

// ── documento (CPF/CNPJ) ──

// CNPJ alfanumerico (Receita Federal, valido desde 07/2026): as 12 primeiras
// posicoes podem ter letra A-Z, os 2 digitos verificadores sao numeros. Valor de
// cada caractere = codigo ASCII - 48 ('0'..'9' = 0..9, 'A' = 17...), mesmos pesos
// do modulo 11 do CNPJ numerico (que segue igual).
function cnpjValido(cnpj) {
    return M.cnpjValido(M.normalizarDocumento(cnpj));
}

/** { tipo: 'PF'|'PJ', digitos } ou null (invalido). */
function lerDocumento(valor) {
    const d = M.normalizarDocumento(valor);
    if (/^\d{11}$/.test(d) && cpfValido(d)) return { tipo: 'PF', digitos: d };
    if (d.length === 14 && cnpjValido(d)) return { tipo: 'PJ', digitos: d };
    return null;
}

function formatarDocumento(d) {
    if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
    if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
    return d;
}

// ── login PPPoE ──

/** `nome.sobrenome` sem acento, minusculo (plano §3). Sem nome util = null. */
function baseDoLogin(nome) {
    const partes = M.semAcento(nome).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((p) => p && !PALAVRAS_FRACAS.has(p));
    if (!partes.length) return null;
    const base = partes.length > 1 ? `${partes[0]}.${partes[partes.length - 1]}` : partes[0];
    const limpo = base.slice(0, 40).replace(/[._-]+$/, '');
    return LOGIN_OK.test(limpo) ? limpo : null;
}

/** Formas comuns de um login (minusculo) na copia do SGP, que nao tem campo minusculo. */
const formasDoLogin = (l) => [l, l.toUpperCase(), l.replace(/(^|[._-])([a-z])/g, (_, s, c) => s + c.toUpperCase())];

const candidatos = (base, de, ate) => {
    const lista = [];
    for (let i = de; i <= ate; i++) lista.push(i === 1 ? base : `${base}${i}`);
    return lista;
};

// ── formato do corpo ──

const texto = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const lista = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]));
const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Algum campo secreto em qualquer nivel do corpo? Devolve o caminho. */
function campoSecreto(obj, caminho = '') {
    if (!obj || typeof obj !== 'object') return null;
    for (const [k, v] of Object.entries(obj)) {
        if (CAMPOS_SECRETOS.test(k)) return `${caminho}${k}`;
        const dentro = campoSecreto(v, `${caminho}${k}.`);
        if (dentro) return dentro;
    }
    return null;
}

function lerEndereco(o, erros, prefixo, { obrigatorio = true } = {}) {
    if (!ehObj(o)) {
        if (obrigatorio) erros.push({ campo: `${prefixo}`, mensagem: 'endereco obrigatorio' });
        return null;
    }
    const cep = M.soDigitos(o.cep);
    const e = {
        cep: cep || null,
        logradouro: texto(o.logradouro, 120), numero: texto(String(o.numero ?? ''), 10) || 'S/N',
        complemento: texto(o.complemento, 60), bairro: texto(o.bairro, 60), cidade: texto(o.cidade, 60),
        uf: texto(o.uf, 2)?.toUpperCase() || null,
    };
    if (cep.length !== 8) erros.push({ campo: `${prefixo}.cep`, mensagem: 'CEP com 8 digitos' });
    for (const k of ['logradouro', 'bairro', 'cidade']) if (!e[k]) erros.push({ campo: `${prefixo}.${k}`, mensagem: `${k} obrigatorio` });
    if (e.uf && !/^[A-Z]{2}$/.test(e.uf)) erros.push({ campo: `${prefixo}.uf`, mensagem: 'UF com 2 letras' });
    return e;
}

function numeroEntre(v, min, max) {
    if (v === undefined || v === null || v === '') return { ok: true, valor: null };
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? { ok: true, valor: n } : { ok: false };
}

/**
 * Le e confere o corpo do wizard. `semQuem` = contrato novo para cliente que ja
 * existe (o passo ① nao vem). Devolve { erros, quem, onde, plano, avancado }.
 */
function normalizar(corpo = {}, { semQuem = false } = {}) {
    const erros = [];
    const b = ehObj(corpo) ? corpo : {};
    const secreto = campoSecreto(b);
    if (secreto) erros.push({ campo: secreto, mensagem: 'senha nao e gravada no nosso banco: defina-a no SGP (ou no RADIUS proprio, fatia B)' });
    if (b.chave !== undefined && (typeof b.chave !== 'string' || !CHAVE_OK.test(b.chave))) erros.push({ campo: 'chave', mensagem: 'chave: 8 a 100 caracteres (letras, numeros, _.:-)' });

    // ① Quem
    let quem = null;
    if (!semQuem) {
        const q = ehObj(b.quem) ? b.quem : {};
        const av = ehObj(q.avancado) ? q.avancado : {};
        const doc = lerDocumento(q.cpfcnpj);
        let tipo = q.tipo === 'PJ' || q.tipo === 'PF' ? q.tipo : (doc?.tipo || 'PF');
        if (!doc) erros.push({ campo: 'quem.cpfcnpj', mensagem: 'CPF/CNPJ invalido (digito verificador)' });
        else if (q.tipo && q.tipo !== doc.tipo) erros.push({ campo: 'quem.cpfcnpj', mensagem: `${q.tipo} pede ${q.tipo === 'PF' ? 'CPF (11 digitos)' : 'CNPJ (14 digitos)'}` });
        else tipo = doc.tipo;
        const nome = texto(q.nome, 120);
        if (!nome || nome.length < 3) erros.push({ campo: 'quem.nome', mensagem: 'nome obrigatorio (3 a 120)' });
        const celulares = [...new Set([...lista(q.celulares), ...lista(q.celular)].map((t) => M.soDigitos(t)).filter(Boolean))];
        if (!celulares.length) erros.push({ campo: 'quem.celulares', mensagem: 'ao menos um celular' });
        if (celulares.length > MAX_FONES) erros.push({ campo: 'quem.celulares', mensagem: `ate ${MAX_FONES} celulares` });
        if (celulares.some((t) => t.length < 10 || t.length > 13)) erros.push({ campo: 'quem.celulares', mensagem: 'celular com DDD (10 a 13 digitos)' });
        const telefones = [...new Set(lista(q.telefones).map((t) => M.soDigitos(t)).filter(Boolean))];
        if (telefones.length > MAX_FONES) erros.push({ campo: 'quem.telefones', mensagem: `ate ${MAX_FONES} telefones` });
        if (telefones.some((t) => t.length < 10 || t.length > 13)) erros.push({ campo: 'quem.telefones', mensagem: 'telefone com DDD (10 a 13 digitos)' });
        const emails = [...new Set([...lista(q.emails), ...lista(q.email)].map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
        if (emails.length > 3 || emails.some((e) => e.length > 120 || !EMAIL_OK.test(e))) erros.push({ campo: 'quem.emails', mensagem: 'e-mail invalido (ate 3)' });
        const nascimento = texto(av.nascimento, 10);
        if (nascimento && !DATA_OK.test(nascimento)) erros.push({ campo: 'quem.avancado.nascimento', mensagem: 'AAAA-MM-DD' });
        const respCpf = M.soDigitos(av.responsavel_cpf);
        if (respCpf && !cpfValido(respCpf)) erros.push({ campo: 'quem.avancado.responsavel_cpf', mensagem: 'CPF do responsavel invalido' });
        quem = {
            tipo, nome, nome_social: texto(av.nome_social, 120), cpfcnpj: doc?.digitos || null,
            contatos: { celulares, telefones, emails },
            rg: texto(av.rg, 20), rg_emissor: texto(av.rg_emissor, 20), nascimento, sexo: texto(av.sexo, 20),
            estado_civil: texto(av.estado_civil, 30), mae: texto(av.mae, 120), pai: texto(av.pai, 120),
            profissao: texto(av.profissao, 60), nacionalidade: texto(av.nacionalidade, 40), naturalidade: texto(av.naturalidade, 60),
            pj: tipo === 'PJ' ? {
                nome_fantasia: texto(av.nome_fantasia, 120), responsavel_nome: texto(av.responsavel_nome, 120),
                responsavel_cpf: respCpf || null, inscricao_estadual: texto(av.inscricao_estadual, 30), inscricao_municipal: texto(av.inscricao_municipal, 30),
            } : null,
            observacao: texto(av.observacao, 500),
        };
    }

    // ② Onde
    const o = ehObj(b.onde) ? b.onde : {};
    const oav = ehObj(o.avancado) ? o.avancado : {};
    const endereco = lerEndereco(o, erros, 'onde');
    const popId = o.pop_id === undefined || o.pop_id === null ? '' : String(o.pop_id).trim();
    if (!M.ID_SEGURO.test(popId)) erros.push({ campo: 'onde.pop_id', mensagem: 'POP obrigatorio' });
    const lat = numeroEntre(oav.latitude, -90, 90);
    const lon = numeroEntre(oav.longitude, -180, 180);
    if (!lat.ok || !lon.ok) erros.push({ campo: 'onde.avancado', mensagem: 'latitude/longitude invalidas' });
    const cobrancaDiferente = ehObj(oav.endereco_cobranca) ? lerEndereco(oav.endereco_cobranca, erros, 'onde.avancado.endereco_cobranca') : null;
    const onde = {
        endereco: endereco ? { ...endereco, referencia: texto(oav.referencia, 120), condominio: texto(oav.condominio, 80), latitude: lat.valor, longitude: lon.valor } : null,
        endereco_cobranca: cobrancaDiferente,
        pop_id: popId || null,
    };

    // ③ Plano e rede
    const p = ehObj(b.plano) ? b.plano : {};
    const pav = ehObj(p.avancado) ? p.avancado : {};
    const planoId = p.plano_id === undefined || p.plano_id === null ? '' : String(p.plano_id).trim();
    if (!M.ID_SEGURO.test(planoId)) erros.push({ campo: 'plano.plano_id', mensagem: 'plano obrigatorio' });
    const venc = Number(p.vencimento_dia);
    if (!Number.isInteger(venc) || venc < 1 || venc > 31) erros.push({ campo: 'plano.vencimento_dia', mensagem: 'dia de vencimento obrigatorio' });
    const forma = p.forma_cobranca === undefined || p.forma_cobranca === null || p.forma_cobranca === '' ? 'boleto_pix' : p.forma_cobranca;
    if (!M.FORMAS_COBRANCA.includes(forma)) erros.push({ campo: 'plano.forma_cobranca', mensagem: `forma: ${M.FORMAS_COBRANCA.join('|')}` });
    if (p.cobrar_pelo_painel !== undefined && typeof p.cobrar_pelo_painel !== 'boolean') erros.push({ campo: 'plano.cobrar_pelo_painel', mensagem: 'true/false' });
    const cobrar = p.cobrar_pelo_painel === true;
    const baseId = M.soDigitos(p.base_id);
    if (cobrar && !baseId) erros.push({ campo: 'plano.base_id', mensagem: 'base da lista de cobranca obrigatoria quando "Cobrar pelo painel"' });
    const login = p.login === undefined || p.login === null || p.login === '' ? null : String(p.login).trim().toLowerCase();
    if (login !== null && !LOGIN_OK.test(login)) erros.push({ campo: 'plano.login', mensagem: 'login: 3 a 64, letras minusculas, numeros e ._-' });
    const serial = p.onu_serial === undefined || p.onu_serial === null || p.onu_serial === '' ? null : String(p.onu_serial).trim().toUpperCase();
    if (serial !== null && !SERIAL_OK.test(serial)) erros.push({ campo: 'plano.onu_serial', mensagem: 'serial da ONU: 8 a 16 letras/numeros' });
    const nasId = p.nas_id === undefined || p.nas_id === null || p.nas_id === '' ? null : String(p.nas_id).trim();
    if (nasId !== null && !M.ID_SEGURO.test(nasId)) erros.push({ campo: 'plano.nas_id', mensagem: 'NAS invalido' });
    if (p.instalado !== undefined && typeof p.instalado !== 'boolean') erros.push({ campo: 'plano.instalado', mensagem: 'true/false' });

    const ip = texto(pav.ip_fixo, 15);
    if (ip && !IPV4_OK.test(ip)) erros.push({ campo: 'plano.avancado.ip_fixo', mensagem: 'IPv4 invalido' });
    const mac = texto(pav.mac, 17)?.toUpperCase() || null;
    if (mac && !MAC_OK.test(mac)) erros.push({ campo: 'plano.avancado.mac', mensagem: 'MAC invalido' });
    const porta = numeroEntre(pav.cto_porta, 1, 256);
    const fid = numeroEntre(pav.fidelidade_meses, 0, 36);
    const isento = numeroEntre(pav.isento_pct, 0, 100);
    const comissao = numeroEntre(pav.vendedor_comissao_pct, 0, 100);
    for (const [k, r] of [['cto_porta', porta], ['fidelidade_meses', fid], ['isento_pct', isento], ['vendedor_comissao_pct', comissao]]) {
        if (!r.ok) erros.push({ campo: `plano.avancado.${k}`, mensagem: `${k} fora da faixa` });
    }
    const tags = lista(pav.tags).map((t) => texto(String(t), 30)).filter(Boolean);
    if (tags.length > 10) erros.push({ campo: 'plano.avancado.tags', mensagem: 'ate 10 tags' });
    const deb = ehObj(pav.debito) ? pav.debito : null;
    const plano = {
        plano_id: planoId || null, vencimento_dia: Number.isInteger(venc) ? venc : null, forma_cobranca: forma,
        cobrar_pelo_painel: cobrar, base_id: baseId ? Number(baseId) : null, login, onu_serial: serial, nas_id: nasId,
        instalado: p.instalado === true,
    };
    const avancado = {
        ip_fixo: ip, pool: texto(pav.pool, 40), mac, cto: texto(pav.cto, 40), cto_porta: porta.valor,
        fidelidade_meses: fid.valor, vendedor: texto(pav.vendedor, 80), vendedor_comissao_pct: comissao.valor,
        midia: texto(pav.midia, 60), isento_pct: isento.valor, autocobranca: pav.autocobranca === true,
        debito: deb ? { banco: texto(deb.banco, 20), agencia: texto(deb.agencia, 10), conta: texto(deb.conta, 20) } : null,
        tags: [...new Set(tags)].slice(0, 10), wifi_ssid: texto(pav.wifi_ssid, 32), observacao: texto(pav.observacao, 500),
    };

    // Carne (opcional, so com "Cobrar pelo painel")
    let carne = null;
    if (b.carne !== undefined && b.carne !== null) {
        const c = ehObj(b.carne) ? b.carne : {};
        if (!Number.isInteger(c.parcelas) || c.parcelas < 2 || c.parcelas > 12) erros.push({ campo: 'carne.parcelas', mensagem: 'parcelas de 2 a 12' });
        if (c.gerar !== undefined && typeof c.gerar !== 'boolean') erros.push({ campo: 'carne.gerar', mensagem: 'true/false' });
        if (c.gerar === true && (typeof c.chave !== 'string' || !UUID.test(c.chave))) erros.push({ campo: 'carne.chave', mensagem: 'gerar o carne pede uma chave uuid' });
        if (!cobrar) erros.push({ campo: 'carne', mensagem: 'carne Efi so com "Cobrar pelo painel"' });
        // Revisao do PR #76, item 2: carne so depois da instalacao (pela ficha/fluxo do carne).
        if (p.instalado !== true) erros.push({ campo: 'carne', mensagem: 'carne so depois da instalacao: gere pela ficha quando o contrato ficar ativo', codigo: 'carne_antes_instalacao' });
        carne = { parcelas: c.parcelas, gerar: c.gerar === true, chave: c.chave ?? null };
    }
    return { erros, quem, onde, plano, avancado, carne };
}

/** Hash do corpo JA normalizado (sem a chave): identifica o pedido. */
const hashDoCorpo = (n) => crypto.createHash('sha256')
    .update(JSON.stringify({ quem: n.quem, onde: n.onde, plano: n.plano, avancado: n.avancado, carne: n.carne })).digest('hex').slice(0, 32);

const enderecoEmLinha = (e) => (e
    ? `${e.logradouro || ''}, ${e.numero || 'S/N'}${e.complemento ? ` ${e.complemento}` : ''} - ${e.bairro || ''}, ${e.cidade || ''}${e.uf ? `/${e.uf}` : ''} CEP ${e.cep || ''}`
    : null);

// ── servico ──

/**
 * deps: { db, efi?, criarFluxo?, agora?, sse? }. `efi` e `criarFluxo` (do
 * carneFluxo) so sao usados quando o pedido traz `carne`.
 */
function criarNovoCliente({ db, efi = null, criarFluxo = null, agora = () => Date.now(), sse = null } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const avisar = () => { try { sse?.notificar('clientes'); } catch (_) { /* aviso nunca derruba */ } };

    /**
     * Logins (minusculos) ja usados, entre os pedidos. `ler(refOuConsulta)`.
     * Revisao do PR #76, item 6: sem diferenca de maiuscula. Nosso cadastro tem
     * `login_min` (servico novo e importacao); doc antigo sem ele e a copia do SGP
     * (sem campo minusculo) sao consultados pelas formas comuns (minusculo,
     * MAIUSCULO, Cada.Parte) e o resultado e comparado em minusculo.
     */
    async function loginsOcupados(ler, pedidos) {
        const unicos = [...new Set(pedidos.filter(Boolean).map((l) => String(l).toLowerCase()))].slice(0, 30);
        if (!unicos.length) return new Set();
        const formas = [...new Set(unicos.flatMap(formasDoLogin))];
        const blocos = (lista) => { const b = []; for (let i = 0; i < lista.length; i += 30) b.push(lista.slice(i, i + 30)); return b; };
        const consulta = async (c, campo, valores) => ({ c, snap: await ler(col(c).where(campo, 'in', valores).limit(valores.length * 3 + 1)) });
        const [reservas, ...snaps] = await Promise.all([
            Promise.all(unicos.map((l) => ler(col(M.COLECOES.logins).doc(l)))),
            ...blocos(unicos).flatMap((b) => [
                consulta(M.COLECOES.servicos, 'login_min', b),
                // Revisao 2 do PR #76, item 8: a copia ganhou `login_min` no espelho.
                consulta('sgp_contratos', 'login_min', b),
                consulta('sgp_onus', 'login_min', b),
            ]),
            ...blocos(formas).flatMap((b) => [
                consulta(M.COLECOES.servicos, 'login', b),
                consulta('sgp_contratos', 'contratoCentralLogin', b),
                consulta('sgp_onus', 'login', b),
            ]),
        ]);
        const ocupados = new Set();
        reservas.forEach((d, i) => { if (d.exists) ocupados.add(unicos[i]); });
        for (const { c, snap } of snaps) {
            for (const d of snap.docs) {
                const x = d.data() || {};
                // Servico nosso desativado (contrato cancelado/inviavel) liberou o login.
                if (c === M.COLECOES.servicos && x.ativo === false && x.login_liberado_em) continue;
                for (const v of [x.login_min, x.login, x.contratoCentralLogin]) if (typeof v === 'string' && v) ocupados.add(v.toLowerCase());
            }
        }
        return ocupados;
    }

    /** Primeiro login livre a partir do nome (`nome.sobrenome`, depois 2, 3...). */
    async function sugerirLogin(nome, ler = (q) => q.get()) {
        const base = baseDoLogin(nome);
        if (!base) return { sugestao: null, base: null, motivo: 'nome sem letras para montar o login' };
        for (const [de, ate] of [[1, 10], [11, 20], [21, 30], [31, 40], [41, 50], [51, 60]]) {
            const lista = candidatos(base, de, ate);
            const ocupados = await loginsOcupados(ler, lista);
            const livre = lista.find((l) => !ocupados.has(l));
            if (livre) return { sugestao: livre, base };
        }
        return { sugestao: null, base, motivo: 'todas as variacoes deste nome estao em uso: digite um login' };
    }

    /** Cadastros com este documento: o nosso e a copia do SGP. */
    async function duplicados(ler, digitos) {
        const [cad, copia] = await Promise.all([
            ler(col(M.COLECOES.clientes).where('cpfcnpj', '==', digitos).limit(5)),
            ler(col('sgp_clientes').where('cpfcnpj', 'in', [digitos, formatarDocumento(digitos)]).limit(5)),
        ]);
        const saida = [];
        const vistos = new Set();
        for (const d of cad.docs) {
            const c = d.data() || {};
            vistos.add(d.id);
            if (c.sgp_cliente_id) vistos.add(String(c.sgp_cliente_id));
            // Fatia A5: cliente removido (soft delete) nao conta como cadastro existente.
            if (c.removido) continue;
            saida.push({ cliente_id: d.id, nome: c.nome ?? null, origem: c.origem ?? null, sgp_cliente_id: c.sgp_cliente_id ?? null, bloqueado_cadastro: c.bloqueado_cadastro === true, onde: 'cadastro' });
        }
        for (const d of copia.docs) {
            const id = String(d.data()?.id ?? d.id);
            if (vistos.has(id) || vistos.has(d.id)) continue;
            // A importacao usa o id do SGP como id do nosso doc: a ficha e cad_clientes/<id>.
            saida.push({ cliente_id: null, nome: d.data()?.nome ?? null, origem: 'sgp', sgp_cliente_id: id, bloqueado_cadastro: false, onde: 'copia_sgp' });
        }
        return saida;
    }

    /**
     * Fatia A5: documento na lista negra (`cad_lista_negra/<doc>` ativo). A lista e
     * a fonte; o `bloqueado_cadastro` do cliente e o espelho dela. `ler` = tx.get
     * dentro da transacao do criar (adicionar agora barra o cadastro de agora).
     */
    async function naListaNegra(documento, ler = (x) => x.get()) {
        const d = M.normalizarDocumento(documento);
        if (!d || !M.ID_SEGURO.test(d)) return false;
        const s = await ler(col(M.COLECOES.listaNegra).doc(d));
        return s.exists && s.data()?.ativo === true;
    }

    async function verificarDocumento(valor) {
        const doc = lerDocumento(valor);
        if (!doc) return { valido: false, tipo: null, existentes: [], bloqueado: false, lista_negra: false };
        const [existentes, listaNegra] = await Promise.all([duplicados((q) => q.get(), doc.digitos), naListaNegra(doc.digitos)]);
        return {
            valido: true, tipo: doc.tipo, cpfcnpj: doc.digitos, existentes, lista_negra: listaNegra,
            bloqueado: listaNegra || existentes.some((e) => e.bloqueado_cadastro),
        };
    }

    /**
     * Fatia A5 (item 43): modelos de fidelidade ativos (`cad_fidelidades`). Vazio =
     * fidelidade livre (0 a 36 meses), como antes.
     */
    async function fidelidadesOfertadas(ler = (x) => x.get()) {
        const snap = await ler(col(M.COLECOES.fidelidades).limit(50));
        return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((f) => f.ativo !== false && Number.isInteger(f.meses));
    }

    async function vencimentosPermitidos() {
        const snap = await col(M.COLECOES.vencimentos).limit(31).get();
        const dias = snap.docs.filter((d) => d.data()?.ativo !== false).map((d) => Number(d.data()?.dia ?? d.id)).filter((n) => Number.isInteger(n));
        return dias.length ? [...new Set(dias)].sort((a, b) => a - b) : M.VENCIMENTOS_PADRAO;
    }

    /** O que o corpo aponta e precisa existir: POP, plano, NAS, base, dia. */
    async function contexto(n) {
        const erros = [];
        const ler = async (c, id) => {
            if (!id) return null;
            const d = await col(c).doc(String(id)).get();
            return d.exists ? { id: d.id, ...d.data() } : null;
        };
        const [pop, plano, nas, base, dias, fidelidades] = await Promise.all([
            ler('sgp_pops', n.onde.pop_id), ler('planos', n.plano.plano_id), ler(M.COLECOES.nas, n.plano.nas_id),
            n.plano.cobrar_pelo_painel ? ler('bases', n.plano.base_id) : null, vencimentosPermitidos(), fidelidadesOfertadas(),
        ]);
        // Fatia A5 (item 43): com modelo de fidelidade cadastrado, so os meses ofertados.
        let fidelidade = null;
        if (n.avancado.fidelidade_meses && fidelidades.length) {
            fidelidade = fidelidades.find((f) => f.meses === n.avancado.fidelidade_meses) || null;
            if (!fidelidade) erros.push({ campo: 'plano.avancado.fidelidade_meses', mensagem: `fidelidade: ${[...new Set(fidelidades.map((f) => f.meses))].sort((a, b) => a - b).join(', ')} meses` });
        }
        if (!pop && n.onde.pop_id) erros.push({ campo: 'onde.pop_id', mensagem: 'POP nao existe' });
        if (!plano) { if (n.plano.plano_id) erros.push({ campo: 'plano.plano_id', mensagem: 'plano nao existe' }); } else {
            if (plano.ativo === false) erros.push({ campo: 'plano.plano_id', mensagem: 'plano desativado (nao vende mais)' });
            if (Array.isArray(plano.pops) && plano.pops.length && !plano.pops.map(String).includes(String(n.onde.pop_id))) {
                erros.push({ campo: 'plano.plano_id', mensagem: 'plano nao e vendido neste POP' });
            }
            if (!Number.isInteger(plano.valor_centavos) || plano.valor_centavos <= 0) erros.push({ campo: 'plano.plano_id', mensagem: 'plano sem valor' });
        }
        if (n.plano.nas_id && !nas) erros.push({ campo: 'plano.nas_id', mensagem: 'NAS nao existe' });
        if (nas && Array.isArray(nas.pops) && nas.pops.length && !nas.pops.map(String).includes(String(n.onde.pop_id))) {
            erros.push({ campo: 'plano.nas_id', mensagem: 'NAS nao atende este POP' });
        }
        if (n.plano.cobrar_pelo_painel && n.plano.base_id !== null && !base) erros.push({ campo: 'plano.base_id', mensagem: 'base da lista de cobranca nao existe' });
        if (n.plano.vencimento_dia !== null && !dias.includes(n.plano.vencimento_dia)) {
            erros.push({ campo: 'plano.vencimento_dia', mensagem: `dia de vencimento: ${dias.join(', ')}` });
        }
        // Autoridade de rede: calculada aqui, nunca do painel (servico nasce `origem:'nosso'`).
        const autoridadeRede = M.autoridadeRedeServico({ origem: 'nosso' }, nas);
        return { erros, pop, plano, nas, dias, autoridadeRede, fidelidade };
    }

    /** Doc do cliente (pessoa) para o cadastro novo. */
    function docCliente(n, agora, ator, chaveHash) {
        const q = n.quem;
        return {
            tipo: q.tipo, nome: q.nome, nome_social: q.nome_social, cpfcnpj: q.cpfcnpj,
            rg: q.rg, rg_emissor: q.rg_emissor, nascimento: q.nascimento, sexo: q.sexo, estado_civil: q.estado_civil,
            mae: q.mae, pai: q.pai, profissao: q.profissao, nacionalidade: q.nacionalidade, naturalidade: q.naturalidade,
            pj: q.pj, endereco: n.onde.endereco, contatos: q.contatos, observacao: q.observacao,
            midia: n.avancado.midia, bloqueado_cadastro: false,
            origem: 'nosso', sgp_cliente_id: null, versao: 1,
            criado_em: agora, criado_por: quem(ator), atualizado_em: agora, criacao_chave: chaveHash,
        };
    }

    /** Contatos de um cliente que ja existe (importado: `contatos_sgp`; nosso: `contatos`). */
    function contatosDe(cli) {
        // Fatia A3: lista editada no painel manda sozinha (o que foi removido la
        // nao volta pela copia do SGP).
        if (Array.isArray(cli?.contatos_lista)) {
            const c = cli.contatos || {};
            return { celulares: lista(c.celulares).map(String), telefones: lista(c.telefones).map(String), emails: lista(c.emails).map(String) };
        }
        const a = cli?.contatos || {};
        const b = cli?.contatos_sgp || {};
        const junta = (k) => [...new Set([...lista(a[k]), ...lista(b[k])].map((t) => String(t)).filter(Boolean))];
        return { celulares: junta('celulares'), telefones: junta('telefones'), emails: junta('emails') };
    }

    /** Monta tudo o que vai ser gravado (sem gravar). */
    function montar(n, ctx, { cliente, clienteId, contratoId, servicoId, cobrancaId, login, ator, agora, chaveHash, novoCliente }) {
        const status = n.plano.instalado ? 'ativo' : 'novo';
        const contatos = novoCliente ? n.quem.contatos : contatosDe(cliente);
        const nome = novoCliente ? n.quem.nome : (cliente?.nome || '(sem nome)');
        const doc = novoCliente ? n.quem.cpfcnpj : (M.normalizarDocumento(cliente?.cpfcnpj) || null);
        const fones = [...contatos.celulares, ...contatos.telefones];
        const contrato = {
            cliente_id: clienteId, pop_id: String(n.onde.pop_id), plano_id: ctx.plano.id,
            plano_sgp_id: ctx.plano.origem_sgp_id !== undefined && ctx.plano.origem_sgp_id !== null ? String(ctx.plano.origem_sgp_id) : null,
            plano_nome: ctx.plano.nome ?? null, valor_centavos: ctx.plano.valor_centavos,
            vencimento_dia: n.plano.vencimento_dia, forma_cobranca: n.plano.forma_cobranca,
            endereco_instalacao: n.onde.endereco, endereco_cobranca: n.onde.endereco_cobranca,
            fidelidade: n.avancado.fidelidade_meses ? {
                meses: n.avancado.fidelidade_meses, inicio: null, fim: null,
                multa: Number.isInteger(ctx.fidelidade?.multa_centavos) ? ctx.fidelidade.multa_centavos : null,
                ...(ctx.fidelidade ? { modelo_id: ctx.fidelidade.id } : {}),
            } : null,
            vendedor: n.avancado.vendedor ? { nome: n.avancado.vendedor, comissao_pct: n.avancado.vendedor_comissao_pct } : null,
            midia: n.avancado.midia, isento_pct: n.avancado.isento_pct, autocobranca: n.avancado.autocobranca,
            debito: n.avancado.debito, tags: n.avancado.tags, observacao: n.avancado.observacao,
            status, status_desde: agora, status_origem: 'painel', motivo_id: n.plano.instalado ? 'instalacao_concluida' : null,
            motivo_status: n.plano.instalado ? 'Instalação concluída' : 'Cadastro novo (aguardando instalação)',
            cobrado_pelo_painel: n.plano.cobrar_pelo_painel, cobranca_cliente_id: n.plano.cobrar_pelo_painel ? cobrancaId : null,
            cobranca_origem: n.plano.cobrar_pelo_painel ? 'efi' : 'sgp', cobranca_ligacao_em_revisao: null,
            // Nasceu no nosso painel: o registro e nosso (a importacao nunca o sobrescreve).
            autoridade_registro: 'nosso', autoridade_rede: ctx.autoridadeRede,
            origem: 'nosso', sgp_contrato_id: null,
            vinculo_sgp: ctx.autoridadeRede === 'sgp' ? { estado: 'aguardando', pendencia_id: aplicarSgp.idDoItem(contratoId, 'login') } : null,
            divergencia_painel: null, versao: 1,
            criado_em: agora, criado_por: quem(ator), atualizado_em: agora, atualizado_por: quem(ator),
            criacao: { chave: chaveHash, servico_id: servicoId, cliente_novo: novoCliente },
        };
        const servico = {
            contrato_id: contratoId, cliente_id: clienteId, tipo: 'internet', login, login_min: login,
            nas_id: n.plano.nas_id, ip_fixo: n.avancado.ip_fixo, pool: n.avancado.pool, mac: n.avancado.mac,
            onu: n.plano.onu_serial ? { serial: n.plano.onu_serial } : null,
            cto: n.avancado.cto, cto_porta: n.avancado.cto_porta, wifi_ssid: n.avancado.wifi_ssid,
            ativo: true, origem: 'nosso', autoridade_rede: ctx.autoridadeRede, sgp_servico_id: null, versao: 1,
            criado_em: agora, criado_por: quem(ator), atualizado_em: agora,
        };
        const cobranca = n.plano.cobrar_pelo_painel ? docClienteCobranca({
            base_id: n.plano.base_id, nome, cpf: doc, telefone: fones,
            endereco: n.onde.endereco ? `${n.onde.endereco.logradouro}${n.onde.endereco.bairro ? ` - ${n.onde.endereco.bairro}` : ''}` : null,
            numero: n.onde.endereco?.numero || null,
            // `senha` na lista de cobranca e o login PPPoE (formato da planilha):
            // e por ele que a cobranca acha o contrato no SGP (resolverIdentidade).
            senha: login, plano: ctx.plano.nome ?? null, dia_vencimento: n.plano.vencimento_dia,
            forma_pagamento: n.plano.forma_cobranca, observacao: null,
        }, {
            agoraISO: agora,
            extras: {
                email: (novoCliente ? n.quem.contatos.emails : contatos.emails)[0] || null,
                plano_id: ctx.plano.id, valor_centavos: ctx.plano.valor_centavos,
                cad_cliente_id: clienteId, contrato_id: contratoId, origem: 'cadastro_proprio',
                // Revisao do PR #76, item 1: antes da instalacao o bot NAO cobra. Nasce
                // bloqueado PELA PROJECAO deste contrato (mesma marca da A1): novo->ativo
                // ('recalcular') solta e entra no ciclo; inviavel/cancelado cancelam.
                ...(status === 'novo' ? {
                    status: 'bloqueado', status_antes_bloqueio: 'pendente', bloqueado_em: agora,
                    motivo_bloqueio: 'Aguardando instalacao', contrato_status: 'novo',
                    projecao_cadastro: { contrato_id: String(contratoId), efeito: 'bloqueado', em: agora },
                } : { contrato_status: status }),
            },
        }) : null;
        const pop = ctx.pop?.pop ?? ctx.pop?.nome ?? String(n.onde.pop_id);
        const nas = ctx.nas ? (ctx.nas.nome ?? ctx.nas.id) : null;
        const itemSgp = ctx.autoridadeRede === 'sgp' ? {
            contrato_id: contratoId, cliente_id: clienteId, pop_id: String(n.onde.pop_id), tipo: 'login',
            campos: {
                acao: novoCliente || !cliente?.sgp_cliente_id ? 'criar_cliente_contrato_login' : 'criar_contrato_login',
                nome, cpfcnpj: doc, tipo_pessoa: novoCliente ? n.quem.tipo : (cliente?.tipo ?? null),
                celular: contatos.celulares[0] || null, email: contatos.emails[0] || null,
                sgp_cliente_id: cliente?.sgp_cliente_id ?? null,
                pop, pop_id: String(n.onde.pop_id),
                plano: ctx.plano.nome ?? null, plano_sgp_id: contrato.plano_sgp_id,
                vencimento_dia: n.plano.vencimento_dia, endereco: enderecoEmLinha(n.onde.endereco),
                login, nas, nas_id: n.plano.nas_id, onu_serial: n.plano.onu_serial,
                cobranca_no_sgp: n.plano.cobrar_pelo_painel ? 'isenta (cobrado pelo painel/Efi)' : 'pelo SGP',
            },
            descricao: `Criar no SGP${novoCliente || !cliente?.sgp_cliente_id ? ` o cliente ${nome} (${doc ? formatarDocumento(doc) : 'sem documento'}) e` : ''} o contrato no POP ${pop}, plano ${ctx.plano.nome ?? ctx.plano.id}, login PPPoE ${login}${nas ? ` no NAS ${nas}` : ''}${n.plano.onu_serial ? `, ONU ${n.plano.onu_serial}` : ''}. `
                + `${n.plano.cobrar_pelo_painel ? 'Cobranca ISENTA no SGP: quem cobra e o painel (Efi). ' : ''}`
                + 'Nao gerar boleto pelo SGP. Quando a copia do SGP mostrar este CPF/CNPJ com o login, o contrato e ligado sozinho.',
            ator, agoraISO: agora,
        } : null;
        return { status, contrato, servico, cobranca, itemSgp, nome, doc };
    }

    /** Resposta comum ao criar e ao repetir. */
    function resposta({ clienteId, contratoId, servicoId, contrato, servico, itemId, repetido }) {
        const rede = contrato.autoridade_rede === 'sgp'
            ? { estado: 'aplicar_no_sgp', pendencia_id: itemId, mensagem: 'O login ainda nao autentica: crie-o no SGP pelo item "Aplicar no SGP" (feito a mao, sem boleto). O contrato e ligado sozinho quando a copia mostrar.' }
            : { estado: 'radius_pendente', mensagem: 'A rede deste servico e nossa, mas o RADIUS proprio ainda nao existe (fatia B): o login sera publicado por ele.' };
        return {
            ok: true, repetido, cliente_id: clienteId, contrato_id: contratoId, servico_id: servicoId,
            login: servico?.login ?? null, status: contrato.status, versao: contrato.versao ?? 1,
            autoridade_registro: contrato.autoridade_registro, autoridade_rede: contrato.autoridade_rede,
            cobranca: contrato.cobranca_cliente_id ? { cliente_id: contrato.cobranca_cliente_id, criado: !repetido } : null,
            rede,
        };
    }

    // Id pela chave + quem pede + o alvo (cliente novo ou o existente): a mesma
    // chave num pedido diferente nao devolve o resultado de outro.
    const idsDaChave = (ator, chave, alvo) => {
        const h = crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${alvo || 'novo'}|${chave}`).digest('hex').slice(0, 20);
        return { hash: h, id: `n${h}` };
    };

    /** Carne Efi depois de criado (nunca derruba o cadastro: ele ja existe). */
    async function carneDepois(n, cobrancaId, { podeEmitir, ator, novoCliente }) {
        if (!n.carne) return null;
        if (!efi || typeof efi.habilitada !== 'function' || !efi.habilitada()) {
            return { estado: 'pulado', codigo: 'efi_desligada', mensagem: 'Efi desligada (EFI_ENABLED): o carne nao foi gerado. Gere depois pela ficha (Gerar carne).' };
        }
        if (typeof criarFluxo !== 'function') return { estado: 'pulado', codigo: 'efi_indisponivel', mensagem: 'Fluxo do carne indisponivel: gere pela ficha.' };
        const corpoCarne = { cliente_id: cobrancaId, parcelas: n.carne.parcelas, plano_id: n.plano.plano_id, motivo: 'novo' };
        // Revisao do PR #76, item 8: nunca confirmamos sozinhos que nao ha carne do SGP;
        // a pendencia 'sgp_contrato' do fluxo fica para o dono confirmar.
        const fluxo = criarFluxo({ db, efi, agora });
        try {
            if (n.carne.gerar && podeEmitir) {
                const r = await fluxo.gerarCarne({ ...corpoCarne, chave: n.carne.chave }, { criadoPor: quem(ator) });
                return { estado: 'gerado', carne_id: r?.id ?? n.carne.chave, link: r?.link ?? r?.carne?.link ?? null };
            }
            const simulacao = await fluxo.simular(corpoCarne);
            return {
                estado: 'simulado', simulacao,
                gerar: { rota: 'POST /api/efi/carne', permissao: 'carne.emitir', corpo: { ...corpoCarne, chave: '<uuid novo>' } },
                mensagem: n.carne.gerar ? 'Sem a permissao carne.emitir: o carne nao foi gerado. Quem tem a permissao gera pela ficha.' : 'Previa do carne; gere pela ficha.',
            };
        } catch (e) {
            return { estado: 'erro', codigo: e?.corpo?.codigo ?? e?.codigo ?? null, erro: e?.corpo?.erro || e?.message || 'falhou', pendencias: e?.corpo?.pendencias ?? null };
        }
    }

    /**
     * Registro da MESMA pessoa na lista de cobranca (revisao 2 do PR #76, item 10):
     * o ligado aos contratos do cliente, ou pelo CPF/CNPJ, ou pelo telefone (sufixo
     * de 8) desde que o CPF do registro seja vazio ou o mesmo. Devolve { id, dados } ou null.
     */
    async function cobrancaExistente(ler, { cliente = null, doc = null, fones = [] }) {
        const achados = [];
        if (cliente?.id) {
            const ks = await ler(col(M.COLECOES.contratos).where('cliente_id', '==', String(cliente.id)).limit(20));
            for (const k of ks.docs) { const id = k.data()?.cobranca_cliente_id; if (id && M.ID_SEGURO.test(String(id))) achados.push(String(id)); }
        }
        const porDoc = doc ? await ler(col(M.COLECOES.cobranca).where('cpf', 'in', [doc, formatarDocumento(doc)]).limit(5)) : { docs: [] };
        for (const d of porDoc.docs) achados.push(d.id);
        const sufixos = [...new Set(fones.map((t) => M.soDigitos(t)).filter((t) => t.length >= 8).map((t) => t.slice(-8)))].slice(0, 10);
        if (sufixos.length) {
            const porFone = await ler(col(M.COLECOES.cobranca).where('telefones_sufixo', 'array-contains-any', sufixos).limit(5));
            for (const d of porFone.docs) {
                const outroDoc = M.normalizarDocumento(d.data()?.cpf);
                if (!outroDoc || !doc || outroDoc === doc) achados.push(d.id);
            }
        }
        for (const id of [...new Set(achados)]) {
            const d = await ler(col(M.COLECOES.cobranca).doc(id));
            if (d.exists) return { id, dados: d.data() || {} };
        }
        return null;
    }

    /**
     * Previa sem gravar: o mesmo caminho do criar, ate a porta da transacao.
     * `clienteExistenteId` = contrato novo para cliente que ja existe.
     */
    async function simular(corpo = {}, { clienteExistenteId = null, acessoTotal = false } = {}) {
        const novoCliente = !clienteExistenteId;
        const n = normalizar(corpo, { semQuem: !novoCliente });
        const avisos = [];
        let cliente = null;
        if (!novoCliente) {
            cliente = M.ID_SEGURO.test(String(clienteExistenteId)) ? await col(M.COLECOES.clientes).doc(String(clienteExistenteId)).get() : null;
            if (!cliente?.exists) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
            cliente = { id: cliente.id, ...cliente.data() };
            if (cliente.removido) n.erros.push({ campo: 'cliente', mensagem: 'cliente removido do cadastro', codigo: 'cliente_removido' });
            if (cliente.bloqueado_cadastro || await naListaNegra(cliente.cpfcnpj)) n.erros.push({ campo: 'cliente', mensagem: 'cliente bloqueado para novo cadastro (blacklist)', codigo: 'bloqueado_cadastro' });
        } else if (n.quem?.cpfcnpj && await naListaNegra(n.quem.cpfcnpj)) {
            n.erros.push({ campo: 'quem.cpfcnpj', mensagem: 'CPF/CNPJ bloqueado para novo cadastro (lista negra)', codigo: 'bloqueado_cadastro' });
        }
        const ctx = await contexto(n);
        const erros = [...n.erros, ...ctx.erros];
        if (n.plano.instalado && !acessoTotal) erros.push({ campo: 'plano.instalado', mensagem: 'cadastrar ja instalado e so para dono/administrador', codigo: 'instalado_requer_acesso_total' });
        let existentes = [];
        if (novoCliente && n.quem?.cpfcnpj) {
            existentes = await duplicados((q) => q.get(), n.quem.cpfcnpj);
            if (existentes.length) erros.push({ campo: 'quem.cpfcnpj', mensagem: 'ja existe cadastro com este CPF/CNPJ: abra a ficha ou faca um contrato novo para ele', codigo: 'documento_duplicado' });
        }
        const nomeLogin = novoCliente ? n.quem?.nome : cliente?.nome;
        const sug = await sugerirLogin(nomeLogin || '');
        let login = { pedido: n.plano.login, sugestao: sug.sugestao, disponivel: null };
        if (n.plano.login) {
            login.disponivel = !(await loginsOcupados((q) => q.get(), [n.plano.login])).has(n.plano.login);
            if (!login.disponivel) erros.push({ campo: 'plano.login', mensagem: 'login ja em uso', codigo: 'login_em_uso' });
        } else if (!sug.sugestao) erros.push({ campo: 'plano.login', mensagem: sug.motivo || 'sem sugestao de login: digite um' });
        if (!corpo?.chave) avisos.push('Mande `chave` (uma por wizard) ao criar: clique duplo nao duplica.');
        if (n.plano.cobrar_pelo_painel && !n.plano.instalado) avisos.push('Cobrar pelo painel: o cliente entra na lista de cobranca bloqueado ate a instalacao (novo -> ativo).');
        let reaproveitar = null;
        if (n.plano.cobrar_pelo_painel) {
            const docP = novoCliente ? n.quem?.cpfcnpj : M.normalizarDocumento(cliente?.cpfcnpj);
            const cont = novoCliente ? n.quem?.contatos : contatosDe(cliente);
            reaproveitar = await cobrancaExistente((q) => q.get(), { cliente, doc: docP, fones: [...(cont?.celulares || []), ...(cont?.telefones || [])] });
            if (reaproveitar) avisos.push(`Ja existe registro desta pessoa na lista de cobranca (${reaproveitar.id}): o contrato novo aponta para ele (cobranca_existente_reaproveitada).`);
        }
        let previa = null;
        if (ctx.plano && ctx.pop) {
            const m = montar(n, ctx, {
                cliente, clienteId: cliente?.id ?? '(novo)', contratoId: '(novo)', servicoId: '(novo)', cobrancaId: '(novo)',
                login: n.plano.login || sug.sugestao, ator: null, agora: agoraISO(), chaveHash: null, novoCliente,
            });
            previa = {
                cliente: novoCliente ? docCliente(n, agoraISO(), null, null) : { id: cliente.id, nome: cliente.nome ?? null },
                contrato: m.contrato, servico: m.servico,
                cobranca: reaproveitar ? { reaproveitada: true, cliente_id: reaproveitar.id } : m.cobranca,
                rede: ctx.autoridadeRede === 'sgp'
                    ? { autoridade_rede: 'sgp', aplicar_no_sgp: { campos: m.itemSgp.campos, descricao: m.itemSgp.descricao } }
                    : { autoridade_rede: ctx.autoridadeRede, aplicar_no_sgp: null },
            };
        }
        return {
            ok: true, pode_criar: erros.length === 0, erros, avisos,
            duplicados: existentes, login, vencimentos: ctx.dias, previa,
        };
    }

    /**
     * Cria. `clienteExistenteId` = POST /clientes/:id/contratos. extra:
     * { podeEmitirCarne }.
     */
    async function criar(corpo = {}, ator = null, { clienteExistenteId = null, podeEmitirCarne = false, acessoTotal = false } = {}) {
        const novoCliente = !clienteExistenteId;
        if (typeof corpo?.chave !== 'string' || !CHAVE_OK.test(corpo.chave)) {
            throw new ErroCadastro(400, { erro: 'chave obrigatoria (uma por wizard: clique duplo nao duplica)', codigo: 'chave_obrigatoria' });
        }
        const n = normalizar(corpo, { semQuem: !novoCliente });
        if (n.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: n.erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros: n.erros });
        // Revisao 2 do PR #76, item 9: "ja instalado" no cadastro e so para acesso total.
        if (n.plano.instalado && !acessoTotal) {
            throw new ErroCadastro(403, { erro: 'Cadastrar ja instalado e so para dono/administrador: cadastre como novo e ative na instalacao.', codigo: 'instalado_requer_acesso_total' });
        }
        const { hash, id } = idsDaChave(ator, corpo.chave, clienteExistenteId);
        const corpoHash = hashDoCorpo(n);
        const contratoId = id;
        const servicoId = id;
        const cobrancaId = id;
        const clienteId = novoCliente ? id : String(clienteExistenteId);
        if (!M.ID_SEGURO.test(clienteId)) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        const refContrato = col(M.COLECOES.contratos).doc(contratoId);

        // Repetido (clique duplo / rede caiu na resposta): mesma resposta, nada novo.
        const ja = await refContrato.get();
        if (ja.exists) return repetir(ja, corpoHash);

        const ctx = await contexto(n);
        if (ctx.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: 'dados_invalidos', erros: ctx.erros });

        // Login: o pedido, ou a sugestao (conferida de novo dentro da transacao).
        let nomeParaLogin = n.quem?.nome;
        if (!novoCliente) {
            const c = await col(M.COLECOES.clientes).doc(clienteId).get();
            if (!c.exists) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
            nomeParaLogin = c.data()?.nome;
        }
        const login = n.plano.login || (await sugerirLogin(nomeParaLogin || '')).sugestao;
        if (!login) throw new ErroCadastro(400, { erro: 'Nao deu para sugerir um login: digite um', codigo: 'login_obrigatorio' });

        const agora = agoraISO();
        const r = await db.runTransaction(async (tx) => {
            const ler = (x) => tx.get(x);
            const snap = await tx.get(refContrato);
            if (snap.exists) return { repetido: snap };
            let cliente = null;
            const refCliente = col(M.COLECOES.clientes).doc(clienteId);
            const cs = await tx.get(refCliente);
            if (novoCliente) {
                if (cs.exists) throw new ErroCadastro(409, { erro: 'Ja existe cliente com este id', codigo: 'conflito' });
                // Fatia A5: lista negra lida NA transacao (quem entrou agora ja barra).
                if (await naListaNegra(n.quem.cpfcnpj, ler)) throw new ErroCadastro(409, { erro: 'CPF/CNPJ bloqueado para novo cadastro (lista negra). Fale com o dono.', codigo: 'bloqueado_cadastro' });
                const reservaDoc = await tx.get(col(M.COLECOES.documentos).doc(n.quem.cpfcnpj));
                const existentes = await duplicados(ler, n.quem.cpfcnpj);
                if (reservaDoc.exists && !existentes.some((e) => e.cliente_id === reservaDoc.data()?.cliente_id)) {
                    existentes.push({ cliente_id: reservaDoc.data()?.cliente_id ?? null, nome: null, origem: 'nosso', sgp_cliente_id: null, bloqueado_cadastro: false, onde: 'cadastro' });
                }
                if (existentes.length) {
                    throw new ErroCadastro(409, {
                        erro: 'Ja existe cadastro com este CPF/CNPJ. Abra a ficha ou faca um contrato novo para ele (POST /api/cadastro/clientes/:id/contratos).',
                        codigo: 'documento_duplicado', existentes,
                    });
                }
            } else {
                if (!cs.exists) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
                cliente = { id: cs.id, ...cs.data() };
                if (cliente.removido) throw new ErroCadastro(409, { erro: 'Este cliente foi removido do cadastro.', codigo: 'cliente_removido' });
                if (cliente.bloqueado_cadastro || await naListaNegra(cliente.cpfcnpj, ler)) throw new ErroCadastro(409, { erro: 'Cliente bloqueado para novo cadastro (blacklist)', codigo: 'bloqueado_cadastro' });
            }
            const ocupados = await loginsOcupados(ler, [login]);
            if (ocupados.has(login)) {
                throw new ErroCadastro(409, { erro: `O login ${login} ja esta em uso`, codigo: 'login_em_uso', login });
            }
            // Revisao 2 do PR #76, item 10: a pessoa ja tem registro na lista de cobranca?
            // Nunca dois: o contrato novo aponta para o que existe.
            let reaproveitar = null;
            let anteriores = [];
            if (n.plano.cobrar_pelo_painel) {
                const docP = novoCliente ? n.quem.cpfcnpj : M.normalizarDocumento(cliente?.cpfcnpj);
                const cont = novoCliente ? n.quem.contatos : contatosDe(cliente);
                reaproveitar = await cobrancaExistente(ler, { cliente, doc: docP, fones: [...cont.celulares, ...cont.telefones] });
                if (reaproveitar) {
                    const ant = await tx.get(col(M.COLECOES.contratos).where('cobranca_cliente_id', '==', reaproveitar.id).limit(10));
                    anteriores = ant.docs.map((d) => ({ ref: d.ref || col(M.COLECOES.contratos).doc(d.id), id: d.id, versao: d.data()?.versao }));
                }
            }
            const m = montar(n, ctx, { cliente, clienteId, contratoId, servicoId, cobrancaId, login, ator, agora, chaveHash: hash, novoCliente });
            m.contrato.criacao.corpo_hash = corpoHash;
            if (reaproveitar) {
                m.cobranca = null;
                m.contrato.cobranca_cliente_id = reaproveitar.id;
                m.contrato.criacao.cobranca_reaproveitada = reaproveitar.id;
            }
            if (novoCliente) {
                tx.set(refCliente, docCliente(n, agora, ator, hash));
                tx.set(col(M.COLECOES.documentos).doc(n.quem.cpfcnpj), { cliente_id: clienteId, criado_em: agora, criado_por: quem(ator) });
            }
            tx.set(refContrato, m.contrato);
            tx.set(refContrato.collection(M.SUB_HISTORICO).doc('cadastro'), {
                de: null, para: m.status, motivo_id: m.contrato.motivo_id, motivo: m.contrato.motivo_status, modo: 'cadastro',
                usuario_id: ator?.id ?? null, usuario_nome: quem(ator), quando: agora, observacao: null,
            });
            tx.set(col(M.COLECOES.servicos).doc(servicoId), m.servico);
            tx.set(col(M.COLECOES.logins).doc(login), { login, servico_id: servicoId, contrato_id: contratoId, cliente_id: clienteId, criado_em: agora, criado_por: quem(ator) });
            if (m.cobranca) tx.set(col(M.COLECOES.cobranca).doc(cobrancaId), m.cobranca);
            if (reaproveitar) {
                // O registro passa a seguir o contrato novo. Cancelado volta como cadastro
                // novo (bloqueado ate instalar); ativo fica como esta (cliente que ja paga).
                const volta = reaproveitar.dados.status === 'cancelado'
                    ? (m.status === 'novo'
                        ? { status: 'bloqueado', status_antes_bloqueio: 'pendente', bloqueado_em: agora, motivo_bloqueio: 'Aguardando instalacao', cancelado_em: null, status_antes_cancelamento: null, projecao_cadastro: { contrato_id: String(contratoId), efeito: 'bloqueado', em: agora } }
                        : { status: 'pendente', cancelado_em: null, status_antes_cancelamento: null, projecao_cadastro: null })
                    : {};
                tx.set(col(M.COLECOES.cobranca).doc(reaproveitar.id), {
                    contrato_id: contratoId, cad_cliente_id: clienteId, contrato_status: m.status, atualizado_em: agora,
                    cobranca_reaproveitada: { contrato_id: contratoId, anteriores: anteriores.map((a) => a.id), em: agora, por: quem(ator) },
                    ...volta,
                }, { merge: true });
                // Contrato antigo que apontava para ele deixa de projetar nele (mudanca de endereco).
                for (const a of anteriores) {
                    if (a.id === contratoId) continue;
                    tx.set(a.ref, { cobranca_cliente_id: null, cobrado_pelo_painel: false, cobranca_transferida_para: contratoId, versao: (Number(a.versao) || 0) + 1, atualizado_em: agora }, { merge: true });
                }
            }
            let itemId = null;
            if (m.itemSgp) {
                const item = aplicarSgp.dadosItem(m.itemSgp);
                itemId = item.id;
                tx.set(col(aplicarSgp.COLECAO).doc(item.id), item.dados);
            }
            return { m, itemId, reaproveitada: reaproveitar ? reaproveitar.id : null };
        });
        if (r.repetido) return repetir(r.repetido, corpoHash);
        avisar();
        const saida = resposta({ clienteId, contratoId, servicoId, contrato: r.m.contrato, servico: r.m.servico, itemId: r.itemId, repetido: false });
        if (r.reaproveitada) {
            saida.cobranca = { cliente_id: r.reaproveitada, criado: false, aviso: 'cobranca_existente_reaproveitada' };
            saida.avisos = ['cobranca_existente_reaproveitada: a pessoa ja estava na lista de cobranca; o contrato novo aponta para esse registro (plano/vencimento da lista nao mudaram).'];
        }
        saida.carne = await carneDepois(n, cobrancaId, { podeEmitir: podeEmitirCarne, ator, novoCliente });
        return saida;
    }

    async function repetir(snapContrato, corpoHash) {
        const c = snapContrato.data();
        // Revisao do PR #76, item 9: mesma chave com OUTRO corpo nao devolve o resultado antigo.
        if (c.criacao?.corpo_hash && c.criacao.corpo_hash !== corpoHash) {
            throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outros dados: gere uma chave nova para outro cadastro.', codigo: 'chave_reusada', contrato_id: snapContrato.id });
        }
        const servicoId = c.criacao?.servico_id ?? snapContrato.id;
        const s = await col(M.COLECOES.servicos).doc(String(servicoId)).get();
        const out = resposta({
            clienteId: c.cliente_id, contratoId: snapContrato.id, servicoId, contrato: c, servico: s.exists ? s.data() : null,
            itemId: c.vinculo_sgp?.pendencia_id ?? null, repetido: true,
        });
        out.carne = null;
        return out;
    }

    return { simular, criar, sugerirLogin, loginsOcupados, verificarDocumento, vencimentosPermitidos, duplicados, naListaNegra, fidelidadesOfertadas };
}

/**
 * Corpo que a auditoria grava (revisao 2 do PR #76, item 1): so os campos
 * conhecidos, ja normalizados — nunca o corpo cru.
 */
function corpoParaAuditoria(corpo = {}) {
    const semQuem = !(corpo && typeof corpo === 'object' && corpo.quem);
    const n = normalizar(corpo, { semQuem });
    return {
        chave: typeof corpo?.chave === 'string' ? corpo.chave.slice(0, 100) : null,
        quem: n.quem, onde: n.onde, plano: n.plano, avancado: n.avancado, carne: n.carne,
        erros: n.erros.map((e) => e.campo),
    };
}

module.exports = {
    corpoParaAuditoria, lerEndereco,
    SERIAL_OK, MAC_OK, IPV4_OK, DATA_OK, EMAIL_OK,
    criarNovoCliente, normalizar, lerDocumento, cpfValido, cnpjValido, formatarDocumento, baseDoLogin, campoSecreto,
    LOGIN_OK, CAMPOS_SECRETOS,
};
