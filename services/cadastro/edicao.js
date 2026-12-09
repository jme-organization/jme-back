// services/cadastro/edicao.js
// =====================================================
// Fatia A3 do plano .specs/planos/cliente-e-contrato.md: edicao POR BLOCO da
// ficha (funcoes 3, 4, 5, 7, 15, 33 e, por decisao do dono, troca de plano,
// vencimento e forma de cobranca com `contrato.financeiro`).
//
// Toda edicao:
//   - manda a `versao` que a tela leu: a transacao compara e responde 409
//     `versao` com o registro atual se alguem mudou antes (trava otimista);
//   - manda uma `chave` (uma por "Salvar"): clique duplo = mesma resposta
//     (`repetido`), a mesma chave com outro corpo = 409 `chave_reusada`;
//   - grava em `cad_edicoes` o antes -> depois campo a campo (a auditoria da
//     porta guarda o corpo NORMALIZADO e o doc antes/depois);
//   - so mexe em registro NOSSO: contrato de POP de socio (`autoridade_registro:
//     'sgp'`) e trabalhado no SGP e chega pela copia -> 409 `registro_do_sgp`
//     (anotacao e a excecao: vale para qualquer registro);
//   - nunca escreve no SGP: o que o SGP precisa saber (contrato que o SGP conhece)
//     vira item em "Aplicar no SGP", na MESMA transacao; se o contrato ainda
//     espera o "criar login" da A2, o item de login aberto e atualizado;
//   - projeta na lista de cobranca (`clientes`) o que e dela (nome, telefones dos
//     contatos inscritos em "cobranca", CPF, plano/valor, dia, forma, login,
//     endereco), so no registro que segue ESTE contrato, e NUNCA o status;
//   - vencimento/plano com carne Efi ativo: oferece a substituicao pelo fluxo que
//     ja existe (services/efi/substituicao.js); o dia na lista de cobranca, nesse
//     caso, so muda quando a substituicao der certo (o fluxo do carne grava).
// =====================================================
'use strict';

const crypto = require('node:crypto');
const M = require('./modelo');
const aplicarSgp = require('./aplicarSgp');
const { ErroCadastro } = require('./contratos');
const NC = require('./novoCliente');
const { camposTelefone } = require('../../database/camposTelefone');
const { nomeNormalizado } = require('../../database/clienteCobranca');
const { cicloAoTrocarDia } = require('./cicloCobranca');
const V = require('./valores');
const { getCicloStatusParaCliente } = require('../statusService');

const CHAVE_OK = /^[A-Za-z0-9_.:-]{8,100}$/;
const MAX_CONTATOS = 20;
const TIPOS_ANOTACAO = ['geral', 'cadastro', 'contrato', 'financeiro', 'ocorrencia'];
const CAMPOS_REDE_SERVICO = ['login', 'mac', 'ip_fixo', 'onu_serial'];

const CAMPOS = {
    cliente: ['nome', 'nome_social', 'tipo', 'cpfcnpj', 'endereco', 'contatos', 'rg', 'rg_emissor', 'nascimento', 'sexo',
        'estado_civil', 'mae', 'pai', 'profissao', 'nacionalidade', 'naturalidade', 'pj', 'observacao', 'midia'],
    contrato: ['endereco_instalacao', 'endereco_cobranca', 'observacao', 'fidelidade', 'tags', 'sms_desativado', 'vendedor', 'midia'],
    // Fatia A4: dinheiro do contrato (valor de tabela/diferenciado, ajustes, isencao) e excecoes.
    financeiro: ['vencimento_dia', 'forma_cobranca', 'plano_id', 'valor_centavos', 'valor_diferenciado_centavos',
        'ajustes_adicionar', 'ajustes_remover', 'isencao', 'nao_suspende_auto', 'nao_cancela_auto'],
    servico: ['login', 'mac', 'ip_fixo', 'onu_serial', 'cto', 'cto_porta'],
};

const tem = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const ehObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const igual = (a, b) => JSON.stringify(ordenar(a ?? null)) === JSON.stringify(ordenar(b ?? null));
function ordenar(v) {
    if (Array.isArray(v)) return v.map(ordenar);
    if (ehObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordenar(v[k])]));
    return v;
}
const hash = (v) => crypto.createHash('sha256').update(JSON.stringify(ordenar(v))).digest('hex').slice(0, 32);

// ── leitura de campos (texto/numero/data com "null limpa") ──

function textoOpc(b, k, max, erros, saida, { min = 0 } = {}) {
    if (!tem(b, k)) return;
    const v = b[k];
    if (v === null || v === '') { if (min) erros.push({ campo: k, mensagem: `${k} obrigatorio` }); else saida[k] = null; return; }
    if (typeof v !== 'string') { erros.push({ campo: k, mensagem: `${k} deve ser texto` }); return; }
    const t = v.trim().slice(0, max);
    if (t.length < min) { erros.push({ campo: k, mensagem: `${k}: ${min} a ${max} caracteres` }); return; }
    saida[k] = t || null;
}

function inteiroOpc(v, min, max) {
    if (v === null || v === undefined || v === '') return { ok: true, valor: null };
    return Number.isInteger(v) && v >= min && v <= max ? { ok: true, valor: v } : { ok: false };
}

function endereco(o, erros, prefixo) {
    const e = NC.lerEndereco(o, erros, prefixo);
    if (!e) return null;
    const lat = o.latitude === undefined || o.latitude === null || o.latitude === '' ? null : Number(o.latitude);
    const lon = o.longitude === undefined || o.longitude === null || o.longitude === '' ? null : Number(o.longitude);
    if ((lat !== null && !(Number.isFinite(lat) && lat >= -90 && lat <= 90)) || (lon !== null && !(Number.isFinite(lon) && lon >= -180 && lon <= 180))) {
        erros.push({ campo: `${prefixo}`, mensagem: 'latitude/longitude invalidas' });
    }
    const t = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    return { ...e, referencia: t(o.referencia, 120), condominio: t(o.condominio, 80), latitude: lat, longitude: lon };
}

/** Comum aos blocos: corpo objeto, so campos conhecidos, chave e versao. */
function porta(b, campos, erros, { chave = true, versao = true, extras = [] } = {}) {
    if (!ehObj(b)) { erros.push({ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }); return false; }
    const secreto = NC.campoSecreto(b);
    if (secreto) erros.push({ campo: secreto, mensagem: 'senha nao e gravada no nosso banco' });
    for (const k of Object.keys(b)) {
        if (!campos.includes(k) && !extras.includes(k) && k !== 'chave' && k !== 'versao') erros.push({ campo: k, mensagem: 'campo desconhecido neste bloco' });
    }
    if (chave && (typeof b.chave !== 'string' || !CHAVE_OK.test(b.chave))) erros.push({ campo: 'chave', mensagem: 'chave (8 a 100: letras, numeros, _.:-) obrigatoria', codigo: 'chave_obrigatoria' });
    if (versao && !(Number.isInteger(b.versao) && b.versao >= 0)) erros.push({ campo: 'versao', mensagem: 'versao (inteiro) obrigatoria', codigo: 'versao_obrigatoria' });
    if (!campos.some((k) => tem(b, k))) erros.push({ campo: 'corpo', mensagem: `nada para mudar (campos: ${campos.join(', ')})` });
    return true;
}

// ── normalizadores (puros: a porta da auditoria usa os mesmos) ──

/** Contatos com tipo e avisos. Devolve { contatos_lista, contatos } ou null (erro). */
function normalizarContatos(v, erros) {
    if (!Array.isArray(v)) { erros.push({ campo: 'contatos', mensagem: 'contatos deve ser uma lista' }); return null; }
    if (v.length > MAX_CONTATOS) erros.push({ campo: 'contatos', mensagem: `ate ${MAX_CONTATOS} contatos` });
    const lista = [];
    const vistos = new Set();
    v.slice(0, MAX_CONTATOS).forEach((c, i) => {
        const campo = `contatos.${i}`;
        if (!ehObj(c)) { erros.push({ campo, mensagem: 'contato deve ser um objeto' }); return; }
        if (!M.TIPOS_CONTATO.includes(c.tipo)) { erros.push({ campo: `${campo}.tipo`, mensagem: `tipo: ${M.TIPOS_CONTATO.join('|')}` }); return; }
        let valor;
        if (c.tipo === 'email') {
            valor = String(c.valor ?? '').trim().toLowerCase();
            if (!valor || valor.length > 120 || !NC.EMAIL_OK.test(valor)) { erros.push({ campo: `${campo}.valor`, mensagem: 'e-mail invalido' }); return; }
        } else {
            valor = M.soDigitos(c.valor);
            if (valor.length < 10 || valor.length > 13) { erros.push({ campo: `${campo}.valor`, mensagem: 'telefone com DDD (10 a 13 digitos)' }); return; }
        }
        const avisos = c.avisos === undefined || c.avisos === null ? [] : c.avisos;
        if (!Array.isArray(avisos) || !avisos.every((a) => M.AVISOS_CONTATO.includes(a))) {
            erros.push({ campo: `${campo}.avisos`, mensagem: `avisos: lista de ${M.AVISOS_CONTATO.join('|')}` });
            return;
        }
        const nome = typeof c.nome === 'string' && c.nome.trim() ? c.nome.trim().slice(0, 60) : null;
        const k = `${c.tipo === 'email' ? 'e' : 'f'}|${valor}`;
        if (vistos.has(k)) { erros.push({ campo: `${campo}.valor`, mensagem: 'contato repetido' }); return; }
        vistos.add(k);
        lista.push({ tipo: c.tipo, valor, nome, avisos: M.AVISOS_CONTATO.filter((a) => avisos.includes(a)) });
    });
    const fones = (f) => lista.filter((c) => c.tipo !== 'email' && f(c)).map((c) => c.valor);
    return {
        contatos_lista: lista,
        contatos: {
            celulares: fones((c) => M.TIPOS_CELULAR.includes(c.tipo)),
            telefones: fones((c) => !M.TIPOS_CELULAR.includes(c.tipo)),
            emails: lista.filter((c) => c.tipo === 'email').map((c) => c.valor),
        },
    };
}

/** Telefones que recebem cobranca (os que vao para a lista de cobranca). */
const fonesCobranca = (lista = []) => lista.filter((c) => c.tipo !== 'email' && (c.avisos || []).includes('cobranca')).map((c) => c.valor);

function normalizarCliente(b, opcoes = {}) {
    const erros = [];
    const mudanca = {};
    const extras = {};
    if (!porta(b, CAMPOS.cliente, erros, { ...opcoes, extras: ['remover_telefones'] })) return { erros, mudanca, extras };
    // Revisao do PR #79, item 3: telefones que a lista de cobranca vai PERDER so
    // saem com confirmacao explicita (os numeros, como a pessoa viu).
    if (tem(b, 'remover_telefones')) {
        const r = b.remover_telefones;
        if (!Array.isArray(r) || r.length > 20 || !r.every((t) => ['string', 'number'].includes(typeof t) && M.soDigitos(t).length >= 8)) {
            erros.push({ campo: 'remover_telefones', mensagem: 'remover_telefones: lista de telefones (ate 20)' });
        } else extras.remover_telefones = [...new Set(r.map((t) => M.soDigitos(t)))];
    }
    textoOpc(b, 'nome', 120, erros, mudanca, { min: 3 });
    for (const [k, max] of [['nome_social', 120], ['rg', 20], ['rg_emissor', 20], ['sexo', 20], ['estado_civil', 30], ['mae', 120], ['pai', 120],
        ['profissao', 60], ['nacionalidade', 40], ['naturalidade', 60], ['observacao', 500], ['midia', 60]]) textoOpc(b, k, max, erros, mudanca);
    if (tem(b, 'nascimento')) {
        if (b.nascimento === null || b.nascimento === '') mudanca.nascimento = null;
        else if (typeof b.nascimento !== 'string' || !NC.DATA_OK.test(b.nascimento)) erros.push({ campo: 'nascimento', mensagem: 'AAAA-MM-DD' });
        else mudanca.nascimento = b.nascimento;
    }
    if (tem(b, 'tipo')) {
        if (b.tipo === 'PF' || b.tipo === 'PJ') mudanca.tipo = b.tipo;
        else erros.push({ campo: 'tipo', mensagem: 'tipo: PF|PJ' });
    }
    if (tem(b, 'cpfcnpj')) {
        const doc = NC.lerDocumento(b.cpfcnpj);
        if (!doc) erros.push({ campo: 'cpfcnpj', mensagem: 'CPF/CNPJ invalido (digito verificador)' });
        else mudanca.cpfcnpj = doc.digitos;
    }
    if (tem(b, 'endereco')) {
        if (!ehObj(b.endereco)) erros.push({ campo: 'endereco', mensagem: 'endereco deve ser um objeto' });
        else mudanca.endereco = endereco(b.endereco, erros, 'endereco');
    }
    if (tem(b, 'pj')) {
        if (b.pj === null) mudanca.pj = null;
        else if (!ehObj(b.pj)) erros.push({ campo: 'pj', mensagem: 'pj deve ser um objeto' });
        else {
            const p = {};
            for (const [k, max] of [['nome_fantasia', 120], ['responsavel_nome', 120], ['inscricao_estadual', 30], ['inscricao_municipal', 30]]) {
                const v = b.pj[k];
                p[k] = typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
            }
            const cpfResp = M.soDigitos(b.pj.responsavel_cpf);
            if (cpfResp && !NC.cpfValido(cpfResp)) erros.push({ campo: 'pj.responsavel_cpf', mensagem: 'CPF do responsavel invalido' });
            p.responsavel_cpf = cpfResp || null;
            mudanca.pj = p;
        }
    }
    if (tem(b, 'contatos')) {
        const c = normalizarContatos(b.contatos, erros);
        if (c) { mudanca.contatos_lista = c.contatos_lista; mudanca.contatos = c.contatos; }
    }
    return { erros, mudanca, extras };
}

function normalizarContrato(b, opcoes = {}) {
    const erros = [];
    const mudanca = {};
    if (!porta(b, CAMPOS.contrato, erros, opcoes)) return { erros, mudanca };
    if (tem(b, 'endereco_instalacao')) {
        if (!ehObj(b.endereco_instalacao)) erros.push({ campo: 'endereco_instalacao', mensagem: 'endereco de instalacao deve ser um objeto' });
        else mudanca.endereco_instalacao = endereco(b.endereco_instalacao, erros, 'endereco_instalacao');
    }
    if (tem(b, 'endereco_cobranca')) {
        if (b.endereco_cobranca === null) mudanca.endereco_cobranca = null;
        else if (!ehObj(b.endereco_cobranca)) erros.push({ campo: 'endereco_cobranca', mensagem: 'endereco de cobranca: objeto ou null' });
        else mudanca.endereco_cobranca = endereco(b.endereco_cobranca, erros, 'endereco_cobranca');
    }
    textoOpc(b, 'observacao', 500, erros, mudanca);
    textoOpc(b, 'midia', 60, erros, mudanca);
    if (tem(b, 'fidelidade')) {
        // Revisao do PR #74, item 11: so inicio, fim, meses, multa.
        const f = b.fidelidade;
        if (f === null) mudanca.fidelidade = null;
        else if (!ehObj(f)) erros.push({ campo: 'fidelidade', mensagem: 'fidelidade: objeto ou null' });
        else {
            const data = (v, k) => {
                if (v === undefined || v === null || v === '') return null;
                if (typeof v !== 'string' || !NC.DATA_OK.test(v)) { erros.push({ campo: `fidelidade.${k}`, mensagem: 'AAAA-MM-DD' }); return null; }
                return v;
            };
            const meses = inteiroOpc(f.meses, 0, 36);
            const multa = f.multa === undefined || f.multa === null || f.multa === '' ? { ok: true, valor: null }
                : (Number.isFinite(Number(f.multa)) && Number(f.multa) >= 0 && Number(f.multa) <= 100000 ? { ok: true, valor: Number(f.multa) } : { ok: false });
            if (!meses.ok) erros.push({ campo: 'fidelidade.meses', mensagem: 'meses de 0 a 36' });
            if (!multa.ok) erros.push({ campo: 'fidelidade.multa', mensagem: 'multa: numero >= 0' });
            const saida = { inicio: data(f.inicio, 'inicio'), fim: data(f.fim, 'fim'), meses: meses.valor, multa: multa.valor };
            if (saida.inicio && saida.fim && saida.fim < saida.inicio) erros.push({ campo: 'fidelidade.fim', mensagem: 'fim antes do inicio' });
            mudanca.fidelidade = Object.values(saida).some((x) => x !== null) ? saida : null;
        }
    }
    if (tem(b, 'tags')) {
        const t = b.tags === null ? [] : b.tags;
        if (!Array.isArray(t) || t.length > 10 || !t.every((x) => typeof x === 'string' && x.trim() && x.trim().length <= 30)) {
            erros.push({ campo: 'tags', mensagem: 'tags: ate 10, cada uma ate 30 caracteres' });
        } else mudanca.tags = [...new Set(t.map((x) => x.trim()))];
    }
    if (tem(b, 'sms_desativado')) {
        if (typeof b.sms_desativado !== 'boolean') erros.push({ campo: 'sms_desativado', mensagem: 'true/false' });
        else mudanca.sms_desativado = b.sms_desativado;
    }
    if (tem(b, 'vendedor')) {
        const v = b.vendedor;
        if (v === null) mudanca.vendedor = null;
        else if (!ehObj(v) || typeof v.nome !== 'string' || !v.nome.trim()) erros.push({ campo: 'vendedor', mensagem: 'vendedor: { nome, comissao_pct } ou null' });
        else {
            const c = v.comissao_pct === undefined || v.comissao_pct === null || v.comissao_pct === '' ? { ok: true, valor: null }
                : (Number.isFinite(Number(v.comissao_pct)) && Number(v.comissao_pct) >= 0 && Number(v.comissao_pct) <= 100 ? { ok: true, valor: Number(v.comissao_pct) } : { ok: false });
            if (!c.ok) erros.push({ campo: 'vendedor.comissao_pct', mensagem: 'comissao de 0 a 100' });
            mudanca.vendedor = { nome: v.nome.trim().slice(0, 80), comissao_pct: c.valor };
        }
    }
    return { erros, mudanca };
}

function normalizarFinanceiro(b, opcoes = {}) {
    const erros = [];
    const mudanca = {};
    const extras = {};
    if (!porta(b, CAMPOS.financeiro, erros, { ...opcoes, extras: ['confirmar_ciclo', 'motivo', 'confirmar_retroativo'] })) return { erros, mudanca, extras };
    // Revisao do PR #79, item 8: confirmar a troca de ciclo de quem nao esta pendente.
    // Revisao 2 do PR #81, item 2: isencao cobrindo mes ja vencido pede confirmacao.
    if (tem(b, 'confirmar_retroativo')) {
        if (typeof b.confirmar_retroativo !== 'boolean') erros.push({ campo: 'confirmar_retroativo', mensagem: 'true/false' });
        else extras.confirmar_retroativo = b.confirmar_retroativo;
    }
    if (tem(b, 'confirmar_ciclo')) {
        if (typeof b.confirmar_ciclo !== 'boolean') erros.push({ campo: 'confirmar_ciclo', mensagem: 'true/false' });
        else extras.confirmar_ciclo = b.confirmar_ciclo;
    }
    if (tem(b, 'vencimento_dia')) {
        if (!Number.isInteger(b.vencimento_dia) || b.vencimento_dia < 1 || b.vencimento_dia > 31) erros.push({ campo: 'vencimento_dia', mensagem: 'dia de vencimento (inteiro)' });
        else mudanca.vencimento_dia = b.vencimento_dia;
    }
    if (tem(b, 'forma_cobranca')) {
        if (!M.FORMAS_COBRANCA.includes(b.forma_cobranca)) erros.push({ campo: 'forma_cobranca', mensagem: `forma: ${M.FORMAS_COBRANCA.join('|')}` });
        else mudanca.forma_cobranca = b.forma_cobranca;
    }
    if (tem(b, 'plano_id')) {
        const p = b.plano_id === null || b.plano_id === undefined ? '' : String(b.plano_id).trim();
        if (!M.ID_SEGURO.test(p)) erros.push({ campo: 'plano_id', mensagem: 'plano invalido' });
        else mudanca.plano_id = p;
    }
    // ── fatia A4 ──
    if (tem(b, 'valor_centavos')) {
        if (!V.valorOk(b.valor_centavos)) erros.push({ campo: 'valor_centavos', mensagem: 'valor_centavos: inteiro > 0' });
        else mudanca.valor_centavos = b.valor_centavos;
    }
    if (tem(b, 'valor_diferenciado_centavos')) {
        if (b.valor_diferenciado_centavos !== null && !V.valorOk(b.valor_diferenciado_centavos)) erros.push({ campo: 'valor_diferenciado_centavos', mensagem: 'inteiro > 0, ou null para voltar ao valor de tabela' });
        else mudanca.valor_diferenciado_centavos = b.valor_diferenciado_centavos;
    }
    if (tem(b, 'ajustes_adicionar')) mudanca.ajustes_adicionar = V.lerAjustes(b.ajustes_adicionar, erros);
    if (tem(b, 'ajustes_remover')) mudanca.ajustes_remover = V.lerIds(b.ajustes_remover, erros);
    if (tem(b, 'isencao')) {
        const i = V.lerIsencao(b.isencao, erros);
        if (i !== undefined) mudanca.isencao = i;
    }
    for (const k of ['nao_suspende_auto', 'nao_cancela_auto']) {
        if (!tem(b, k)) continue;
        if (typeof b[k] !== 'boolean') erros.push({ campo: k, mensagem: `${k}: true/false` });
        else mudanca[k] = b[k];
    }
    // Trocar o plano aplica o preco do plano novo; preco especial e outro passo.
    if (tem(b, 'plano_id') && (tem(b, 'valor_centavos') || tem(b, 'valor_diferenciado_centavos'))) {
        erros.push({ campo: 'plano_id', mensagem: 'troque o plano e o valor em pedidos separados', codigo: 'plano_e_valor' });
    }
    if (tem(b, 'motivo')) {
        const m = V.motivoOk(b.motivo, 'motivo', erros);
        if (m) extras.motivo = m;
    } else if (tem(b, 'valor_centavos') || tem(b, 'valor_diferenciado_centavos')) {
        erros.push({ campo: 'motivo', mensagem: 'motivo (3 a 200) obrigatorio para mudar o valor', codigo: 'motivo_obrigatorio' });
    }
    return { erros, mudanca, extras };
}

function normalizarServico(b, opcoes = {}) {
    const erros = [];
    const mudanca = {};
    if (!porta(b, CAMPOS.servico, erros, opcoes)) return { erros, mudanca };
    if (tem(b, 'login')) {
        const l = typeof b.login === 'string' ? b.login.trim().toLowerCase() : '';
        if (!NC.LOGIN_OK.test(l)) erros.push({ campo: 'login', mensagem: 'login: 3 a 64, letras minusculas, numeros e ._-' });
        else mudanca.login = l;
    }
    const opcional = (k, f, msg) => {
        if (!tem(b, k)) return;
        if (b[k] === null || b[k] === '') { mudanca[k] = null; return; }
        const v = typeof b[k] === 'string' ? f(b[k].trim()) : null;
        if (v === null) erros.push({ campo: k, mensagem: msg });
        else mudanca[k] = v;
    };
    opcional('mac', (v) => { const m = v.toUpperCase().replace(/-/g, ':'); return NC.MAC_OK.test(m) ? m : null; }, 'MAC invalido');
    opcional('ip_fixo', (v) => (NC.IPV4_OK.test(v) ? v : null), 'IPv4 invalido');
    opcional('onu_serial', (v) => { const s = v.toUpperCase(); return NC.SERIAL_OK.test(s) ? s : null; }, 'serial da ONU: 8 a 16 letras/numeros');
    textoOpc(b, 'cto', 40, erros, mudanca);
    if (tem(b, 'cto_porta')) {
        const p = inteiroOpc(b.cto_porta, 1, 256);
        if (!p.ok) erros.push({ campo: 'cto_porta', mensagem: 'porta de 1 a 256' });
        else mudanca.cto_porta = p.valor;
    }
    return { erros, mudanca };
}

function normalizarAnotacao(b, { chave = true } = {}) {
    const erros = [];
    if (!ehObj(b)) return { erros: [{ campo: 'corpo', mensagem: 'corpo deve ser um objeto' }], anotacao: null };
    for (const k of Object.keys(b)) if (!['texto', 'tipo', 'contrato_id', 'alerta', 'chave'].includes(k)) erros.push({ campo: k, mensagem: 'campo desconhecido' });
    if (NC.campoSecreto(b)) erros.push({ campo: NC.campoSecreto(b), mensagem: 'senha nao e gravada no nosso banco' });
    if (chave && (typeof b.chave !== 'string' || !CHAVE_OK.test(b.chave))) erros.push({ campo: 'chave', mensagem: 'chave (8 a 100) obrigatoria', codigo: 'chave_obrigatoria' });
    const texto = typeof b.texto === 'string' ? b.texto.trim() : '';
    if (texto.length < 3 || texto.length > 1000) erros.push({ campo: 'texto', mensagem: 'texto de 3 a 1000 caracteres' });
    const tipo = b.tipo === undefined || b.tipo === null ? 'geral' : b.tipo;
    if (!TIPOS_ANOTACAO.includes(tipo)) erros.push({ campo: 'tipo', mensagem: `tipo: ${TIPOS_ANOTACAO.join('|')}` });
    let contratoId = null;
    if (b.contrato_id !== undefined && b.contrato_id !== null && b.contrato_id !== '') {
        contratoId = String(b.contrato_id).trim();
        if (!M.ID_SEGURO.test(contratoId)) erros.push({ campo: 'contrato_id', mensagem: 'contrato invalido' });
    }
    let alerta = null;
    if (b.alerta === true) alerta = { inicio: null, fim: null };
    else if (ehObj(b.alerta)) {
        const d = (v, k) => {
            if (v === undefined || v === null || v === '') return null;
            if (typeof v !== 'string' || !NC.DATA_OK.test(v)) { erros.push({ campo: `alerta.${k}`, mensagem: 'AAAA-MM-DD' }); return null; }
            return v;
        };
        alerta = { inicio: d(b.alerta.inicio, 'inicio'), fim: d(b.alerta.fim, 'fim') };
        if (alerta.inicio && alerta.fim && alerta.fim < alerta.inicio) erros.push({ campo: 'alerta.fim', mensagem: 'fim antes do inicio' });
    } else if (b.alerta !== undefined && b.alerta !== null && b.alerta !== false) erros.push({ campo: 'alerta', mensagem: 'alerta: true, { inicio, fim } ou false' });
    return { erros, anotacao: { texto: texto.slice(0, 1000), tipo, contrato_id: contratoId, alerta } };
}

const NORMALIZADORES = { cliente: normalizarCliente, contrato: normalizarContrato, financeiro: normalizarFinanceiro, servico: normalizarServico };

/**
 * Corpo que a auditoria grava: o NORMALIZADO (so campos conhecidos), nunca o cru.
 * `tipo`: cliente | contrato | financeiro | servico | anotacao.
 */
function corpoParaAuditoria(tipo, corpo = {}) {
    const b = ehObj(corpo) ? corpo : {};
    const chave = typeof b.chave === 'string' ? b.chave.slice(0, 100) : null;
    if (tipo === 'anotacao') {
        const n = normalizarAnotacao(b, { chave: false });
        return { chave, anotacao: n.anotacao, erros: n.erros.map((e) => e.campo) };
    }
    const n = NORMALIZADORES[tipo](b, { chave: false, versao: false });
    return { chave, versao: Number.isInteger(b.versao) ? b.versao : null, campos: n.mudanca, ...(n.extras && Object.keys(n.extras).length ? { extras: n.extras } : {}), erros: n.erros.map((e) => e.campo) };
}

/** Id do registro da edicao em `cad_edicoes` (idempotencia: quem + bloco + alvo + chave). */
const idEdicao = (ator, tipo, id, chave) => `e${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${tipo}|${id}|${chave}`).digest('hex').slice(0, 24)}`;

// ── servico ──

/** deps: { db, agora?, sse? }. */
function criarEdicao({ db, agora = () => Date.now(), sse = null } = {}) {
    const col = (n) => db.collection(n);
    const agoraISO = () => new Date(agora()).toISOString();
    const hojeBrt = () => new Date(agora() - 3 * 3600000).toISOString().slice(0, 10);
    const quem = (ator) => ator?.nome || ator?.id || 'painel';
    const avisar = () => { try { sse?.notificar('clientes'); } catch (_) { /* aviso nunca derruba */ } };
    const nc = () => NC.criarNovoCliente({ db, agora });


    function invalido(n) {
        if (n.erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: n.erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros: n.erros });
    }

    /** So os campos que mudam de verdade: [{ campo, antes, depois }]. `ler(atual, k)` le o antes. */
    function diferencas(atual, mudanca, ler = (a, k) => a?.[k]) {
        return Object.keys(mudanca).filter((k) => !igual(ler(atual, k), mudanca[k])).map((k) => ({ campo: k, antes: ler(atual, k) ?? null, depois: mudanca[k] ?? null }));
    }

    const registroDoSgp = () => new ErroCadastro(409, {
        erro: 'Este contrato e de um POP que ainda trabalha no SGP: mude o cadastro la; o painel atualiza pela copia. Anotacao pode ser feita aqui.',
        codigo: 'registro_do_sgp',
    });

    /**
     * Registro da lista de cobranca que segue ESTE contrato, ou o motivo de nao
     * mexer. Ligacao em revisao ou registro que segue outro contrato = nao mexe.
     */
    async function cobrancaDoContrato(ler, contrato, contratoId) {
        const id = contrato?.cobranca_cliente_id;
        if (!id || !M.ID_SEGURO.test(String(id))) return null;
        if (contrato.cobranca_ligacao_em_revisao) return { cliente_id: String(id), pulado: 'ligacao_cobranca_em_revisao' };
        const ref = col(M.COLECOES.cobranca).doc(String(id));
        const d = await ler(ref);
        if (!d.exists) return { cliente_id: String(id), pulado: 'registro_nao_existe' };
        const dados = d.data() || {};
        if (dados.contrato_id && String(dados.contrato_id) !== String(contratoId)) return { cliente_id: String(id), pulado: 'cobranca_de_outro_contrato', contrato_id: String(dados.contrato_id) };
        return { cliente_id: String(id), ref, dados };
    }

    /**
     * O que o SGP precisa saber (pedidos [{ tipo, campos, descricao }]):
     *   - contrato ainda esperando o "criar login" da A2 (item aberto) -> os campos
     *     entram NESSE item (o SGP ainda nao conhece o contrato);
     *   - contrato que o SGP conhece (importado ou ligado) -> um item por tipo;
     *   - senao, nada (o SGP nao conhece; ninguem precisa aplicar).
     * Le agora; grava em `gravar(tx)`.
     */
    async function prepararSgp(ler, contratoId, contrato, pedidos, ator, quando) {
        if (!pedidos.length) return { saida: [], gravar: () => {} };
        const refLogin = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'login'));
        const login = await ler(refLogin);
        const loginAberto = login.exists && !aplicarSgp.ESTADOS_FIM.includes(login.data()?.estado);
        // Revisao do PR #81, item 5: valor/excecoes (dinheiro) nunca entram no item de
        // login (que qualquer um ve): sao itens proprios, mesmo com o login esperando.
        const juntos = loginAberto ? pedidos.filter((p) => !p.separado) : [];
        const proprios = loginAberto ? pedidos.filter((p) => p.separado) : pedidos;
        const saida = [];
        const gravacoes = [];
        if (juntos.length) {
            const atual = login.data() || {};
            const campos = { ...(atual.campos || {}) };
            for (const p of juntos) Object.assign(campos, p.campos_login || p.campos);
            const nota = juntos.map((p) => (typeof p.descricao === 'function' ? p.descricao(p.campos_login || p.campos) : p.descricao)).join(' ');
            saida.push({ estado: 'item_login_atualizado', pendencia_id: refLogin.id, mensagem: `O contrato ainda espera ser criado no SGP: o item "Aplicar no SGP" foi atualizado (${nota})` });
            gravacoes.push((tx) => tx.update(refLogin, {
                ...Object.assign({}, ...juntos.map((p) => p.extra || {})),
                campos, descricao: `${String(atual.descricao || '').split(' | Atualizado: ')[0]} | Atualizado: ${nota}`.slice(0, 1500),
                atualizado_em: quando, atualizado_por: quem(ator),
            }));
        }
        if (proprios.length && !loginAberto && !(contrato.sgp_contrato_id || contrato.origem === 'sgp')) {
            return { saida: [{ estado: 'sgp_nao_conhece', mensagem: 'O SGP nao conhece este contrato: nada a aplicar la.' }], gravar: () => {} };
        }
        for (const p of proprios) {
            const ref = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, p.tipo));
            const d = await ler(ref);
            const aberto = d.exists && !aplicarSgp.ESTADOS_FIM.includes(d.data()?.estado);
            // Revisao 2 do PR #79, item 1: item de rede ABERTO acumula (login trocado e
            // depois so o MAC: o login continua pedido). Os outros tipos: o ultimo vale.
            const campos = p.mesclar && aberto ? { ...(d.data()?.campos || {}), ...p.campos } : p.campos;
            const item = aplicarSgp.dadosItem({
                contrato_id: contratoId, cliente_id: contrato.cliente_id ?? null, pop_id: contrato.pop_id ?? null,
                tipo: p.tipo, campos, descricao: typeof p.descricao === 'function' ? p.descricao(campos) : p.descricao, ator, agoraISO: quando,
            }, { aberto });
            if (p.extra) Object.assign(item.dados, p.extra);
            saida.push({ estado: 'aplicar_no_sgp', pendencia_id: item.id, tipo: item.dados.tipo, mensagem: `Mude no SGP: ${item.dados.descricao}` });
            // `campos` ja vem completo (mesclado quando o pedido pede): grava inteiro.
            gravacoes.push((tx) => (aberto ? tx.update(ref, item.dados) : tx.set(ref, item.dados)));
        }
        return { saida, gravar: (tx) => { for (const g of gravacoes) g(tx); } };
    }

    const nomeSgpDoContrato = (c) => (c.sgp_contrato_id ? `contrato ${c.sgp_contrato_id} do SGP` : `contrato ${c.id}`);
    const enderecoEmLinha = (e) => (e ? `${e.logradouro || ''}, ${e.numero || 'S/N'}${e.complemento ? ` ${e.complemento}` : ''} - ${e.bairro || ''}, ${e.cidade || ''}${e.uf ? `/${e.uf}` : ''} CEP ${e.cep || ''}` : null);

    /**
     * Nucleo: transacao com chave de idempotencia + trava de versao. `preparar`
     * so LE (pelo `ler` da transacao) e devolve { mudanca, campos, gravar(tx), resposta }.
     */
    async function rodar({ tipo, id, ref, corpo, n, ator, preparar }) {
        const corpoHash = hash({ mudanca: n.mudanca, extras: n.extras || {}, versao: corpo.versao });
        const edRef = col(M.COLECOES.edicoes).doc(idEdicao(ator, tipo, id, corpo.chave));
        const quando = agoraISO();
        const r = await db.runTransaction(async (tx) => {
            const ler = (x) => tx.get(x);
            const ed = await ler(edRef);
            if (ed.exists) {
                if (ed.data()?.corpo_hash !== corpoHash) throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outros dados: gere uma chave nova para outra edicao.', codigo: 'chave_reusada' });
                return { repetido: ed.data().resposta };
            }
            const snap = await ler(ref);
            if (!snap.exists) throw new ErroCadastro(404, { erro: `${tipo === 'cliente' ? 'Cliente' : tipo === 'servico' ? 'Servico' : 'Contrato'} nao encontrado` });
            const atual = snap.data() || {};
            if (Number(corpo.versao) !== Number(atual.versao ?? 0)) {
                const visto = tipo === 'cliente' ? { ...atual, contatos_lista: M.contatosLista(atual).lista } : atual;
                throw new ErroCadastro(409, { erro: 'Alguem mudou este registro agora. Confira o valor atual e salve de novo.', codigo: 'versao', atual: { ...visto, id: String(id) } });
            }
            const p = await preparar({ ler, atual, quando });
            if (!p.campos.length) throw new ErroCadastro(409, { erro: 'Nada mudou: os valores ja sao estes.', codigo: 'sem_mudanca' });
            const versao = (Number(atual.versao) || 0) + 1;
            tx.update(ref, { ...p.mudanca, versao, atualizado_em: quando, atualizado_por: quem(ator) });
            p.gravar(tx, versao);
            const resposta = { ok: true, repetido: false, tipo, id: String(id), versao, mudou: p.campos, ...p.resposta };
            tx.set(edRef, {
                alvo: { tipo, id: String(id) }, corpo_hash: corpoHash, campos: p.campos,
                usuario_id: ator?.id ?? null, usuario_nome: quem(ator), quando, resposta,
            });
            return { resposta };
        });
        if (r.repetido) return { ...r.repetido, repetido: true };
        avisar();
        return r.resposta;
    }

    // ── bloco Dados (cliente) ──

    async function editarCliente(id, corpo = {}, ator = null, { acessoTotal = false } = {}) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        const n = normalizarCliente(corpo);
        invalido(n);
        const ref = col(M.COLECOES.clientes).doc(String(id));
        return rodar({
            tipo: 'cliente', id, ref, corpo, n, ator,
            preparar: async ({ ler, atual }) => {
                // Fatia A5: cliente removido (soft delete) nao se edita.
                if (atual.removido) throw new ErroCadastro(409, { erro: 'Este cliente foi removido do cadastro.', codigo: 'cliente_removido' });
                const contratos = (await ler(col(M.COLECOES.contratos).where('cliente_id', '==', String(id)).limit(20))).docs.map((d) => ({ id: d.id, ...d.data() }));
                // Registro nosso: nasceu no painel ou tem contrato de POP nosso (a
                // importacao nao sobrescreve esse cliente). So de socio = SGP.
                if (atual.origem !== 'nosso' && !contratos.some((c) => c.autoridade_registro === 'nosso')) throw registroDoSgp();

                const mudanca = { ...n.mudanca };
                const docAntes = M.normalizarDocumento(atual.cpfcnpj) || null;
                const docNovo = mudanca.cpfcnpj ?? docAntes;
                const tipoFinal = mudanca.tipo ?? atual.tipo ?? 'PF';
                if (mudanca.cpfcnpj === docAntes) delete mudanca.cpfcnpj;
                // Revisao do PR #79, item 2: so confere tipo x documento quando um dos dois
                // muda e o documento e valido (cadastro velho com documento sujo segue editavel).
                const mexeuDoc = Boolean(mudanca.cpfcnpj) || (tem(n.mudanca, 'tipo') && n.mudanca.tipo !== (atual.tipo ?? 'PF'));
                if (mexeuDoc && docNovo && NC.lerDocumento(docNovo) && (docNovo.length === 11 ? 'PF' : 'PJ') !== tipoFinal) {
                    throw new ErroCadastro(400, { erro: `${tipoFinal} pede ${tipoFinal === 'PF' ? 'CPF (11 digitos)' : 'CNPJ (14 digitos)'}: mude o documento junto`, codigo: 'tipo_documento' });
                }
                if (tipoFinal === 'PF' && (atual.pj || mudanca.pj)) mudanca.pj = null;
                const leituraDoc = { reservaVelha: null, reservaNova: null };
                if (mudanca.cpfcnpj) {
                    // CPF/CNPJ so com acesso total (decisao da A3) e unico: nosso cadastro,
                    // copia do SGP e a reserva `cad_documentos`.
                    if (!acessoTotal) throw new ErroCadastro(403, { erro: 'Trocar CPF/CNPJ e so para dono/administrador.', codigo: 'documento_requer_acesso_total' });
                    const existentes = (await nc().duplicados(ler, mudanca.cpfcnpj))
                        .filter((e) => e.cliente_id !== String(id) && !(atual.sgp_cliente_id && String(e.sgp_cliente_id) === String(atual.sgp_cliente_id)));
                    const rn = col(M.COLECOES.documentos).doc(mudanca.cpfcnpj);
                    const dn = await ler(rn);
                    if (dn.exists && String(dn.data()?.cliente_id) !== String(id) && !existentes.some((e) => e.cliente_id === dn.data()?.cliente_id)) {
                        existentes.push({ cliente_id: dn.data()?.cliente_id ?? null, nome: null, origem: 'nosso', sgp_cliente_id: null, bloqueado_cadastro: false, onde: 'cadastro' });
                    }
                    if (existentes.length) throw new ErroCadastro(409, { erro: 'Ja existe cadastro com este CPF/CNPJ.', codigo: 'documento_duplicado', existentes });
                    leituraDoc.reservaNova = rn;
                    if (docAntes) {
                        const rv = col(M.COLECOES.documentos).doc(docAntes);
                        const dv = await ler(rv);
                        if (dv.exists && String(dv.data()?.cliente_id) === String(id)) leituraDoc.reservaVelha = rv;
                    }
                    // Revisao 2 do PR #83, item 3: o espelho da lista negra segue o documento
                    // NOVO (lido na transacao): CPF bloqueado bloqueia; sair dele desbloqueia.
                    const negro = await nc().naListaNegra(mudanca.cpfcnpj, ler);
                    if (negro !== (atual.bloqueado_cadastro === true)) mudanca.bloqueado_cadastro = negro;
                }
                const campos = diferencas(atual, mudanca, (a, k) => (k === 'contatos_lista' ? M.contatosLista(a).lista : (k === 'cpfcnpj' ? (M.normalizarDocumento(a.cpfcnpj) || null) : a?.[k])))
                    .filter((c) => c.campo !== 'contatos');
                const mudou = new Set(campos.map((c) => c.campo));
                if (!mudou.has('contatos_lista')) { delete mudanca.contatos; delete mudanca.contatos_lista; }
                for (const k of Object.keys(mudanca)) if (!mudou.has(k) && k !== 'contatos') delete mudanca[k];

                // Lista de cobranca: os registros que seguem os contratos deste cliente.
                const cobrancas = new Map();
                const pulados = [];
                if (mudou.has('nome') || mudou.has('cpfcnpj') || mudou.has('contatos_lista')) {
                    for (const c of contratos) {
                        const cob = await cobrancaDoContrato(ler, c, c.id);
                        if (!cob) continue;
                        if (cob.pulado) { pulados.push({ contrato_id: c.id, ...cob }); continue; }
                        cobrancas.set(cob.cliente_id, cob);
                    }
                }
                const quando = agoraISO();
                const projecao = {};
                if (mudou.has('nome')) Object.assign(projecao, { nome: mudanca.nome, nome_normalizado: nomeNormalizado(mudanca.nome) });
                if (mudou.has('cpfcnpj')) projecao.cpf = mudanca.cpfcnpj;
                // Revisao do PR #79, item 3: os telefones da lista de cobranca sao
                // MESCLADOS: numero que o cadastro nunca teve fica; numero que o cadastro
                // tinha e deixou de ser "cobranca" so sai com `remover_telefones`.
                const fonesPorCob = new Map();
                if (mudou.has('contatos_lista')) {
                    const suf = (t) => M.soDigitos(t).slice(-8);
                    const doCadastro = new Set(M.contatosLista(atual).lista.filter((c) => c.tipo !== 'email').map((c) => suf(c.valor)));
                    const novos = fonesCobranca(mudanca.contatos_lista);
                    const novosSuf = new Set(novos.map(suf));
                    const autorizados = new Set((n.extras?.remover_telefones || []).map(suf));
                    const faltaConfirmar = [];
                    for (const cob of cobrancas.values()) {
                        const atuais = [...new Set([...(Array.isArray(cob.dados.telefones) ? cob.dados.telefones : []), cob.dados.telefone]
                            .map((t) => M.soDigitos(t)).filter(Boolean))];
                        const manter = atuais.filter((t) => !doCadastro.has(suf(t)) && !novosSuf.has(suf(t)));
                        const sair = atuais.filter((t) => doCadastro.has(suf(t)) && !novosSuf.has(suf(t)));
                        faltaConfirmar.push(...sair.filter((t) => !autorizados.has(suf(t))));
                        const final = [...new Set([...novos, ...manter])];
                        if (!final.length) {
                            throw new ErroCadastro(400, { erro: 'Este cliente esta na lista de cobranca: marque ao menos um telefone com o aviso "cobranca".', codigo: 'sem_contato_cobranca' });
                        }
                        fonesPorCob.set(cob.cliente_id, { ...camposTelefone(final), removidos: sair, mantidos: manter });
                    }
                    if (faltaConfirmar.length) {
                        throw new ErroCadastro(409, {
                            erro: 'Estes telefones vao sair da lista de cobranca (o bot deixa de cobrar neles). Confirme mandando remover_telefones.',
                            codigo: 'confirmar_remocao_telefones', telefones: [...new Set(faltaConfirmar)],
                        });
                    }
                }
                // Revisao do PR #79, item 4: o SGP conhece este cliente -> nome/CPF novos
                // vao para "Aplicar no SGP" (tipo 'outro'), com o valor novo.
                let itemSgp = null;
                if (atual.sgp_cliente_id && (mudou.has('nome') || mudou.has('cpfcnpj'))) {
                    const alvo = contratos.find((c) => c.sgp_contrato_id) || contratos[0] || null;
                    const contratoId = alvo ? alvo.id : `cliente-${id}`;
                    const ri = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'outro'));
                    const di = await ler(ri);
                    const aberto = di.exists && !aplicarSgp.ESTADOS_FIM.includes(di.data()?.estado);
                    const camposItem = {
                        ...(aberto ? di.data()?.campos || {} : {}), sgp_cliente_id: String(atual.sgp_cliente_id),
                        ...(mudou.has('nome') ? { nome: mudanca.nome } : {}), ...(mudou.has('cpfcnpj') ? { cpfcnpj: mudanca.cpfcnpj } : {}),
                    };
                    const partes = [camposItem.nome ? `nome "${camposItem.nome}"` : null, camposItem.cpfcnpj ? `CPF/CNPJ ${NC.formatarDocumento(camposItem.cpfcnpj)}` : null].filter(Boolean);
                    itemSgp = {
                        ref: ri, aberto,
                        item: aplicarSgp.dadosItem({
                            contrato_id: contratoId, cliente_id: String(id), pop_id: alvo?.pop_id ?? null, tipo: 'outro', campos: camposItem,
                            descricao: `No cliente ${atual.sgp_cliente_id} do SGP: ${partes.join(', ')}.`, ator, agoraISO: quando,
                        }, { aberto }),
                    };
                }
                return {
                    mudanca, campos,
                    gravar: (tx) => {
                        if (leituraDoc.reservaVelha) tx.delete(leituraDoc.reservaVelha);
                        if (leituraDoc.reservaNova) tx.set(leituraDoc.reservaNova, { cliente_id: String(id), criado_em: quando, criado_por: quem(ator), troca_de: docAntes });
                        for (const cob of cobrancas.values()) {
                            const f = fonesPorCob.get(cob.cliente_id);
                            const fones = f ? { telefone: f.telefone, telefones: f.telefones, telefones_sufixo: f.telefones_sufixo } : {};
                            if (Object.keys(projecao).length || f) tx.update(cob.ref, { ...projecao, ...fones, atualizado_em: quando });
                        }
                        if (itemSgp) (itemSgp.aberto ? tx.update(itemSgp.ref, itemSgp.item.dados) : tx.set(itemSgp.ref, itemSgp.item.dados));
                    },
                    resposta: {
                        cobranca: (cobrancas.size || pulados.length) ? {
                            atualizados: [...cobrancas.keys()], campos: [...Object.keys(projecao), ...(fonesPorCob.size ? ['telefones'] : [])], pulados,
                            ...(fonesPorCob.size ? { telefones: Object.fromEntries([...fonesPorCob].map(([k, v]) => [k, { removidos: v.removidos, mantidos: v.mantidos }])) } : {}),
                        } : null,
                        aplicar_no_sgp: itemSgp ? [{ estado: 'aplicar_no_sgp', pendencia_id: itemSgp.item.id, tipo: 'outro', mensagem: `Mude no SGP: ${itemSgp.item.dados.descricao}` }] : [],
                    },
                };
            },
        });
    }

    // ── anotacoes (append-only; valem tambem para registro do SGP) ──

    async function anotar(clienteId, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(clienteId ?? ''))) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
        const n = normalizarAnotacao(corpo);
        invalido(n);
        const corpoHash = hash(n.anotacao);
        const refCliente = col(M.COLECOES.clientes).doc(String(clienteId));
        const id = `a${crypto.createHash('sha256').update(`${ator?.id ?? 'anon'}|${clienteId}|${corpo.chave}`).digest('hex').slice(0, 24)}`;
        const ref = refCliente.collection(M.SUB_ANOTACOES).doc(id);
        const quando = agoraISO();
        const r = await db.runTransaction(async (tx) => {
            const ja = await tx.get(ref);
            if (ja.exists) {
                if (ja.data()?.corpo_hash !== corpoHash) throw new ErroCadastro(409, { erro: 'Esta chave ja foi usada com outra anotacao.', codigo: 'chave_reusada' });
                return { repetido: true, anotacao: { id, ...ja.data() } };
            }
            if (!(await tx.get(refCliente)).exists) throw new ErroCadastro(404, { erro: 'Cliente nao encontrado' });
            if (n.anotacao.contrato_id) {
                const k = await tx.get(col(M.COLECOES.contratos).doc(n.anotacao.contrato_id));
                if (!k.exists || String(k.data()?.cliente_id) !== String(clienteId)) throw new ErroCadastro(400, { erro: 'O contrato nao e deste cliente', codigo: 'contrato_de_outro_cliente' });
            }
            const alerta = n.anotacao.alerta ? { inicio: n.anotacao.alerta.inicio || hojeBrt(), fim: n.anotacao.alerta.fim } : null;
            const dados = { ...n.anotacao, alerta, corpo_hash: corpoHash, criado_em: quando, usuario_id: ator?.id ?? null, usuario_nome: quem(ator) };
            tx.set(ref, dados);
            return { repetido: false, anotacao: { id, ...dados } };
        });
        if (!r.repetido) avisar();
        const { corpo_hash: _h, ...anotacao } = r.anotacao;
        return { ok: true, repetido: r.repetido, anotacao };
    }

    /** Anotacoes do cliente (mais novas primeiro) e as que estao com alerta HOJE. */
    async function anotacoes(clienteId, { limite = 50 } = {}) {
        if (!M.ID_SEGURO.test(String(clienteId ?? ''))) return null;
        const refCliente = col(M.COLECOES.clientes).doc(String(clienteId));
        if (!(await refCliente.get()).exists) return null;
        const lim = Math.min(Math.max(parseInt(limite, 10) || 50, 1), 200);
        const snap = await refCliente.collection(M.SUB_ANOTACOES).orderBy('criado_em', 'desc').limit(lim).get();
        const itens = snap.docs.map((d) => { const { corpo_hash: _h, ...x } = d.data() || {}; return { id: d.id, ...x }; })
            .sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
        const hoje = hojeBrt();
        const alertas = itens.filter((a) => a.alerta && (!a.alerta.inicio || a.alerta.inicio <= hoje) && (!a.alerta.fim || a.alerta.fim >= hoje));
        return { itens, alertas };
    }

    // ── bloco Contrato (cadastro) ──

    async function editarContrato(id, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const n = normalizarContrato(corpo);
        invalido(n);
        const ref = col(M.COLECOES.contratos).doc(String(id));
        return rodar({
            tipo: 'contrato', id, ref, corpo, n, ator,
            preparar: async ({ ler, atual, quando }) => {
                if (atual.autoridade_registro !== 'nosso') throw registroDoSgp();
                const campos = diferencas(atual, n.mudanca);
                const mudanca = Object.fromEntries(campos.map((c) => [c.campo, n.mudanca[c.campo]]));
                let cob = null;
                let sgp = { saida: [], gravar: () => {} };
                const projecao = {};
                if (tem(mudanca, 'endereco_instalacao') && mudanca.endereco_instalacao) {
                    const e = mudanca.endereco_instalacao;
                    cob = await cobrancaDoContrato(ler, atual, id);
                    Object.assign(projecao, { endereco: `${e.logradouro}${e.bairro ? ` - ${e.bairro}` : ''}`, numero: e.numero || null });
                    const linha = enderecoEmLinha(e);
                    sgp = await prepararSgp(ler, String(id), atual, [{
                        tipo: 'endereco', campos: { endereco_instalacao: linha }, campos_login: { endereco: linha },
                        descricao: `No ${nomeSgpDoContrato({ ...atual, id })}: endereco de instalacao ${linha}.`,
                    }], ator, quando);
                }
                return {
                    mudanca, campos,
                    gravar: (tx) => {
                        if (cob?.ref) tx.update(cob.ref, { ...projecao, atualizado_em: quando });
                        sgp.gravar(tx);
                    },
                    resposta: {
                        cobranca: cob ? (cob.ref ? { cliente_id: cob.cliente_id, campos: Object.keys(projecao) } : { cliente_id: cob.cliente_id, pulado: cob.pulado }) : null,
                        aplicar_no_sgp: sgp.saida,
                    },
                };
            },
        });
    }

    // ── bloco Contrato (dinheiro: vencimento, forma, plano) ──

    async function vencimentosPermitidos(ler) {
        const snap = await ler(col(M.COLECOES.vencimentos).limit(31));
        const dias = snap.docs.filter((d) => d.data()?.ativo !== false).map((d) => Number(d.data()?.dia ?? d.id)).filter((x) => Number.isInteger(x));
        return dias.length ? [...new Set(dias)].sort((a, b) => a - b) : M.VENCIMENTOS_PADRAO;
    }

    const carnesAtivos = async (ler, cobId) => (await ler(col('efi_carnes').where('cliente_id', '==', cobId).where('status', '==', 'ativo').limit(20))).docs;

    /** Oferta de substituicao dos carnes Efi ativos (null = nenhum). */
    function ofertaCarne(docs, cobId, { motivo, dia, planoId, valor }) {
        if (!docs.length) return null;
        const hoje = hojeBrt();
        const carnes = docs.map((d) => {
            const ps = (d.data()?.parcelas || []).filter((p) => !p.aplicada_em && !['paid', 'settled', 'canceled', 'cancelado'].includes(p.status) && String(p.vencimento || '') >= hoje);
            const parcelas = Math.min(Math.max(ps.length, 2), 12);
            const corpo = {
                motivo, cliente_id: cobId, parcelas, ...(dia !== undefined ? { dia_vencimento: dia } : {}), ...(planoId ? { plano_id: planoId } : {}),
                ...(Number.isInteger(valor) && valor > 0 ? { valor_centavos: valor } : {}),
            };
            return {
                carne_id: d.id, parcelas_futuras: ps.length,
                simular: { rota: `POST /api/efi/carne/${d.id}/substituir/simular`, corpo },
                substituir: { rota: `POST /api/efi/carne/${d.id}/substituir`, permissao: 'carne.emitir', corpo: { ...corpo, chave: '<uuid novo>' } },
            };
        });
        return {
            oferta: 'substituir_carne', motivo, carnes,
            mensagem: 'Este cliente tem carne Efi ativo: substitua pelo fluxo do carne (gera o novo primeiro, cancela as futuras do antigo depois).'
                + ' O que mudou (dia/plano/valor) so vai para a lista de cobranca quando a substituicao der certo.',
        };
    }

    /**
     * Fatia A4: valor que varia mes a mes (temporario/isencao) nao cabe no carne
     * (valor unico por parcela). Nada e oferecido automatico: a tela mostra o valor
     * de cada mes e a pessoa decide (substituir a mao, ou conceder na baixa).
     */
    function ofertaManual(docs, cobId, proximos, { planoId = null, dia } = {}) {
        if (!docs.length) return null;
        // Revisao do PR #81, item 4: com troca de plano/dia, a previa ja leva o plano/dia
        // novos (a substituicao feita por ela fecha a marca pendente do contrato).
        const corpo = {
            motivo: planoId ? 'troca_plano' : (dia !== undefined ? 'troca_vencimento' : 'troca_preco'), cliente_id: cobId,
            ...(planoId ? { plano_id: planoId } : {}), ...(dia !== undefined ? { dia_vencimento: dia } : {}),
        };
        return {
            oferta: 'revisar_carne_manual', carnes: docs.map((d) => d.id), proximos,
            simular: docs.map((d) => ({ carne_id: d.id, rota: `POST /api/efi/carne/${d.id}/substituir/simular`, corpo })),
            // Revisao do PR #81, item 3: valor zero (ou que varia) pode pedir cancelar parcelas: so oferta.
            cancelar_parcelas: {
                simular: { rota: `POST /api/efi/cliente/${cobId}/cancelar-parcelas/simular` },
                cancelar: { rota: `POST /api/efi/cliente/${cobId}/cancelar-parcelas`, permissao: 'carne.emitir' },
            },
            mensagem: 'O valor deste contrato muda de um mes para outro (desconto/acrescimo temporario ou isencao) e o carne Efi tem valor unico.'
                + ' Nada foi substituido: o carne continua com o valor de hoje e a lista de cobranca tambem. Decida a mao (substituir com um valor, ou conceder na baixa).',
        };
    }

    async function prepararFinanceiro(id, n, { ler, atual, quando }, ator) {
        if (atual.autoridade_registro !== 'nosso') throw registroDoSgp();
        if (atual.status === 'cancelado') throw new ErroCadastro(409, { erro: 'Contrato cancelado: nao se muda plano, vencimento, forma nem valor.', codigo: 'contrato_cancelado' });
        const mudanca = {};
        const erros = [];
        const avisos = [];
        let plano = null;
        if (tem(n.mudanca, 'vencimento_dia')) {
            const dias = await vencimentosPermitidos(ler);
            if (!dias.includes(n.mudanca.vencimento_dia)) erros.push({ campo: 'vencimento_dia', mensagem: `dia de vencimento: ${dias.join(', ')}` });
            else mudanca.vencimento_dia = n.mudanca.vencimento_dia;
        }
        if (tem(n.mudanca, 'forma_cobranca')) mudanca.forma_cobranca = n.mudanca.forma_cobranca;
        if (tem(n.mudanca, 'plano_id') && String(n.mudanca.plano_id) !== String(atual.plano_id ?? '')) {
            // Decisao 4 do dono: preco de plano muda so contrato novo; trocar o plano
            // DESTE contrato usa o preco atual do plano novo.
            const d = await ler(col('planos').doc(n.mudanca.plano_id));
            plano = d.exists ? { id: d.id, ...d.data() } : null;
            if (!plano) erros.push({ campo: 'plano_id', mensagem: 'plano nao existe' });
            else if (plano.ativo === false) erros.push({ campo: 'plano_id', mensagem: 'plano desativado (nao vende mais)' });
            else if (Array.isArray(plano.pops) && plano.pops.length && !plano.pops.map(String).includes(String(atual.pop_id))) erros.push({ campo: 'plano_id', mensagem: 'plano nao e vendido no POP deste contrato' });
            else if (!Number.isInteger(plano.valor_centavos) || plano.valor_centavos <= 0) erros.push({ campo: 'plano_id', mensagem: 'plano sem valor' });
            else {
                Object.assign(mudanca, {
                    plano_id: plano.id, plano_nome: plano.nome ?? null, valor_centavos: plano.valor_centavos,
                    plano_sgp_id: plano.origem_sgp_id !== undefined && plano.origem_sgp_id !== null ? String(plano.origem_sgp_id) : null,
                });
                if (Number.isInteger(atual.valor_diferenciado_centavos)) avisos.push('valor_diferenciado_mantido: o contrato tem valor diferenciado; ele continua valendo no plano novo (mude-o em outro pedido, se for o caso).');
            }
        }
        // ── fatia A4: dinheiro do contrato (regra pura em ./valores.js) ──
        const comp = V.competenciaAtual(atual, agora());
        if (tem(n.mudanca, 'valor_centavos')) mudanca.valor_centavos = n.mudanca.valor_centavos;
        if (tem(n.mudanca, 'valor_diferenciado_centavos')) mudanca.valor_diferenciado_centavos = n.mudanca.valor_diferenciado_centavos;
        // Revisao 2 do PR #81, itens 2, 3, 5 e 6: a isencao anda pelo ciclo da LISTA de
        // cobranca (dia_vencimento do registro, o que o bot usa), pelo ciclo de STATUS
        // (getCicloStatusParaCliente: no dia 30 e o mes anterior). Padrao do inicio =
        // o proximo mes em aberto. Ligacao em revisao / registro de outro contrato com
        // isencao total = 409 (resolver a ligacao antes).
        let cobIsencao;
        let refIsencao = null;
        if (tem(n.mudanca, 'isencao')) {
            cobIsencao = await cobrancaDoContrato(ler, atual, id);
            const total = n.mudanca.isencao?.percentual === 100 || atual.isencao?.percentual === 100;
            if (total && cobIsencao?.pulado && cobIsencao.pulado !== 'registro_nao_existe') {
                throw new ErroCadastro(409, {
                    erro: 'A ligacao deste contrato com a lista de cobranca esta em revisao (ou o registro segue outro contrato): resolva a ligacao antes de dar isencao total.',
                    codigo: 'cobranca_em_revisao', motivo: cobIsencao.pulado, cliente_id: cobIsencao.cliente_id,
                });
            }
            if (cobIsencao?.ref) {
                const dados = cobIsencao.dados || {};
                const minimo = V.competenciaDoCiclo(getCicloStatusParaCliente(dados, new Date(agora())).docId);
                const h = await ler(cobIsencao.ref.collection('historico_pagamentos').doc(V.docIdDaCompetencia(minimo)));
                const st = h.exists ? h.data() : null;
                const quitadoFora = st && (st.status === 'pago' || (st.status === 'isento' && st.origem !== 'isencao_contrato'));
                refIsencao = { comp: minimo, inicio: quitadoFora ? V.somarCompetencia(minimo, 1) : minimo, dia: parseInt(dados.dia_vencimento, 10) || 10 };
                if (atual.vencimento_pendente_carne && Number(atual.vencimento_pendente_carne.dia) !== refIsencao.dia) {
                    avisos.push(`isencao_pelo_dia_da_lista: os meses isentos seguem o dia ${refIsencao.dia} da lista de cobranca (o dia ${atual.vencimento_pendente_carne.dia} ainda espera a substituicao do carne).`);
                }
            }
        }
        const ped = V.aplicarPedidos(atual, n.mudanca, comp, (i) => `aj${hash({ quando, id: String(id), i, a: n.mudanca.ajustes_adicionar?.[i] ?? null }).slice(0, 12)}`,
            refIsencao ? { compIsencao: refIsencao.comp, inicioIsencao: refIsencao.inicio } : {});
        erros.push(...ped.erros);
        for (const k of ['ajustes', 'ajustes_historico', 'isencao', 'isencoes_historico']) if (ped[k] !== undefined) mudanca[k] = ped[k];
        for (const k of ['nao_suspende_auto', 'nao_cancela_auto']) if (tem(n.mudanca, k)) mudanca[k] = n.mudanca[k];
        if (erros.length) throw new ErroCadastro(400, { erro: 'Dados invalidos', codigo: erros.find((e) => e.codigo)?.codigo || 'dados_invalidos', erros });
        if (refIsencao && mudanca.isencao && n.extras?.confirmar_retroativo !== true) {
            const hoje = hojeBrt();
            const vencidos = [];
            for (let k = mudanca.isencao.inicio; k <= mudanca.isencao.fim && vencidos.length < V.ISENCAO_MAX_COMPETENCIAS; k = V.somarCompetencia(k, 1)) {
                if (V.vencimentoDaCompetencia(k, refIsencao.dia) < hoje) vencidos.push(k); else break;
            }
            if (vencidos.length) {
                throw new ErroCadastro(409, {
                    erro: `A isencao cobre mes ja vencido (${vencidos.join(', ')}). Confirme com confirmar_retroativo: true.`,
                    codigo: 'confirmar_isencao_mes_vencido', meses: vencidos,
                });
            }
        }
        const campos = diferencas(atual, mudanca);
        for (const k of Object.keys(mudanca)) if (!campos.some((c) => c.campo === k)) delete mudanca[k];
        const mudou = (k) => tem(mudanca, k);

        const final = { ...atual, ...mudanca };
        const antesV = V.valorDoContrato(atual, comp);
        const depoisV = V.valorDoContrato(final, comp);
        const valorMudou = antesV.efetivo_centavos !== depoisV.efetivo_centavos;
        // Dinheiro do contrato que nao vem do plano (o plano tem item proprio no SGP).
        const dinheiroMudou = ['valor_diferenciado_centavos', 'ajustes', 'isencao'].some(mudou) || (mudou('valor_centavos') && !mudou('plano_id'));
        const mexeValor = mudou('plano_id') || valorMudou;
        const constante = V.valorConstante(final, comp);
        const proximos = V.serie(final, comp);

        // Lista de cobranca + carne Efi. Status so muda no caso do ciclo (item 8), pelo historico.
        const cob = cobIsencao !== undefined ? cobIsencao
            : ((mudou('vencimento_dia') || mudou('forma_cobranca') || mexeValor) ? await cobrancaDoContrato(ler, atual, id) : null);
        const projecao = {};
        let carne = null;
        let cancelarParcelas = null;
        if (cob?.ref) {
            const ativos = await carnesAtivos(ler, cob.cliente_id);
            if (ativos.length && (mudou('vencimento_dia') || mexeValor)) {
                // Revisao do PR #81, item 3: valor zero nunca vira `valor_pendente_carne {0}`
                // (a Efi nao emite boleto de zero): vai para a oferta manual.
                carne = mexeValor && (!constante || !(depoisV.efetivo_centavos > 0))
                    ? ofertaManual(ativos, cob.cliente_id, proximos, {
                        planoId: mudou('plano_id') ? mudanca.plano_id : null,
                        dia: mudou('vencimento_dia') ? mudanca.vencimento_dia : undefined,
                    })
                    : ofertaCarne(ativos, cob.cliente_id, {
                        motivo: mudou('plano_id') ? 'troca_plano' : (mudou('vencimento_dia') ? 'troca_vencimento' : 'troca_preco'),
                        dia: mudou('vencimento_dia') ? mudanca.vencimento_dia : undefined,
                        planoId: mudou('plano_id') ? mudanca.plano_id : null,
                        // Troca de plano ja usa o preco do plano novo; o valor so vai junto quando e outro
                        // (diferenciado, ajuste ou isencao do contrato).
                        valor: mexeValor && !(mudou('plano_id') && depoisV.efetivo_centavos === plano?.valor_centavos) ? depoisV.efetivo_centavos : undefined,
                    });
            }
            if (mudou('plano_id')) {
                const novo = { plano: mudanca.plano_nome, plano_id: mudanca.plano_id, valor_centavos: depoisV.efetivo_centavos };
                // Revisao do PR #79, item 5: com carne ativo, plano/valor da lista esperam a substituicao.
                if (carne) {
                    mudanca.plano_pendente_carne = { ...novo, desde: quando };
                    avisos.push('plano_aguarda_carne: plano/valor na lista de cobranca continuam os antigos ate a substituicao do carne.');
                } else Object.assign(projecao, novo);
            } else if (valorMudou) {
                if (carne?.oferta === 'substituir_carne') {
                    // Fatia A4: como o plano, o valor da lista espera a substituicao (troca_preco).
                    mudanca.valor_pendente_carne = { valor_centavos: depoisV.efetivo_centavos, desde: quando };
                    avisos.push('valor_aguarda_carne: o valor na lista de cobranca continua o antigo ate a substituicao do carne.');
                } else if (carne) {
                    avisos.push('carne_valor_unico: o carne Efi continua com o valor antigo (valor unico) e a lista tambem; veja os proximos meses em valores.proximos.');
                } else projecao.valor_centavos = depoisV.efetivo_centavos;
            }
            if (mudou('forma_cobranca')) {
                projecao.forma_pagamento = mudanca.forma_cobranca;
                // Revisao do PR #79, item 6 (decisao): ir para dinheiro/PIX com carne ativo
                // OFERECE cancelar as parcelas futuras pelo fluxo que existe; nunca automatico.
                if (['dinheiro', 'pix'].includes(mudanca.forma_cobranca) && ativos.length) {
                    cancelarParcelas = {
                        oferta: 'cancelar_parcelas_futuras', carnes: ativos.map((d) => d.id),
                        simular: { rota: `POST /api/efi/cliente/${cob.cliente_id}/cancelar-parcelas/simular` },
                        cancelar: { rota: `POST /api/efi/cliente/${cob.cliente_id}/cancelar-parcelas`, permissao: 'carne.emitir' },
                        aviso: 'O cliente ainda tem carne Efi ativo: os boletos futuros continuam valendo ate alguem cancelar (confira a previa antes). Nada foi cancelado.',
                    };
                }
            }
            if (mudou('vencimento_dia')) {
                // Revisao 2 do PR #79, item 2: o ciclo muda -> o historico do ciclo NOVO e
                // sempre lido; promover e automatico, rebaixar pede `confirmar_ciclo`. Com
                // carne ativo a pergunta vem ja, e o status muda junto com o dia, na
                // substituicao (services/efi/substituicao.js usa a mesma regra).
                const ciclo = await cicloAoTrocarDia(ler, cob.ref, cob.dados, mudanca.vencimento_dia, agora());
                if (ciclo.acao === 'confirmar' && n.extras?.confirmar_ciclo !== true) {
                    throw new ErroCadastro(409, {
                        erro: `Trocar o dia muda o ciclo atual da cobranca de ${ciclo.de} para ${ciclo.para}: o cliente esta "${ciclo.status_atual}" e no ciclo novo ficaria "${ciclo.novo}" (pelo historico). Confirme com confirmar_ciclo: true.`,
                        codigo: 'confirmar_mudanca_ciclo', ciclo: { de: ciclo.de, para: ciclo.para }, status_atual: ciclo.status_atual, status_novo: ciclo.novo,
                    });
                }
                if (carne) {
                    // O fluxo do carne grava o dia (e o status do ciclo) quando a substituicao der certo.
                    mudanca.vencimento_pendente_carne = { dia: mudanca.vencimento_dia, desde: quando };
                    avisos.push('dia_aguarda_carne: o dia na lista de cobranca continua o antigo ate a substituicao do carne.');
                } else {
                    projecao.dia_vencimento = mudanca.vencimento_dia;
                    if (ciclo.acao !== 'nada') projecao.status = ciclo.novo;
                }
                if (ciclo.de !== ciclo.para) avisos.push(`ciclo_mudou: ciclo atual ${ciclo.de} -> ${ciclo.para}; status ${ciclo.status_atual} -> ${ciclo.novo} (historico do ciclo novo)${carne ? ' quando o carne for substituido' : ''}.`);
            }
        }
        // Revisao do PR #81, item 1: isencao TOTAL marca os meses como `isento` no
        // historico da lista (o bot nao cobra), na mesma transacao; pago nunca e
        // mexido; encerrar/trocar apaga so a marca que ESTA isencao fez e segue isento.
        let marcasIsencao = null;
        if (mudou('isencao') && cob?.ref) {
            const hist = (k) => cob.ref.collection('historico_pagamentos').doc(V.docIdDaCompetencia(k));
            const nossa = (d) => d.exists && d.data()?.origem === 'isencao_contrato' && d.data()?.status === 'isento' && String(d.data()?.contrato_id) === String(id);
            const base = refIsencao ? refIsencao.comp : comp;
            const novas = V.competenciasIsentas(final.isencao, base);
            const escrever = [];
            const apagar = [];
            const puladas = [];
            for (const k of novas) {
                const d = await ler(hist(k));
                if (nossa(d)) continue;
                const st = d.exists ? d.data()?.status : null;
                if (st === 'pago' || st === 'isento') { puladas.push({ competencia: k, status: st }); continue; }
                escrever.push(k);
            }
            for (const k of V.competenciasIsentas(atual.isencao, base)) {
                if (novas.includes(k)) continue;
                if (nossa(await ler(hist(k)))) apagar.push(k);
            }
            const cicloLista = base;
            const st = cob.dados?.status;
            if (escrever.includes(cicloLista) && ['pendente', 'promessa'].includes(st)) projecao.status = 'isento';
            if (apagar.includes(cicloLista) && st === 'isento') projecao.status = 'pendente';
            const ativos = (escrever.length && carne) ? carne.carnes.map((c) => (typeof c === 'string' ? c : c.carne_id)) : [];
            marcasIsencao = {
                escrever, apagar, hist,
                saida: {
                    marcadas: escrever, removidas: apagar, puladas,
                    ...(projecao.status ? { status_lista: projecao.status } : {}),
                    ...(ativos.length ? {
                        carne: {
                            oferta: 'cancelar_parcelas_isentas', competencias: escrever, carnes: ativos,
                            // Revisao 2 do PR #81, item 1: so as parcelas DESSES meses (filtro `competencias`).
                            simular: { rota: `POST /api/efi/cliente/${cob.cliente_id}/cancelar-parcelas/simular`, corpo: { competencias: escrever, motivo: 'isencao' } },
                            cancelar: { rota: `POST /api/efi/cliente/${cob.cliente_id}/cancelar-parcelas`, permissao: 'carne.emitir', corpo: { competencias: escrever, motivo: 'isencao', confirmar: true } },
                            aviso: 'O cliente tem carne Efi ativo: os boletos dos meses isentos continuam valendo ate alguem cancelar. Nada foi cancelado.',
                        },
                    } : {}),
                },
            };
            if (escrever.length) avisos.push(`isencao_total_marcada: ${escrever.join(', ')} marcado(s) como isento na lista de cobranca (o bot nao cobra esses meses).`);
            // Revisao 2 do PR #81, item 4: o timer diario acerta o status quando o
            // proximo marco (inicio futuro ou fim+1) vira o ciclo de status da lista.
            const marco = V.proximoMarcoIsencao(final.isencao, base);
            if ((atual.isencao_status_em ?? null) !== marco) mudanca.isencao_status_em = marco;
        } else if (mudou('isencao') && final.isencao?.percentual === 100) {
            avisos.push(cob?.pulado === 'registro_nao_existe'
                ? 'isencao_sem_lista: o registro da lista de cobranca ligado a este contrato nao existe mais (nada a marcar; confira a ligacao).'
                : 'isencao_sem_lista: o contrato nao e cobrado pela lista do painel (nada a marcar).');
        }
        if (mudou('vencimento_dia') && !tem(mudanca, 'vencimento_pendente_carne') && atual.vencimento_pendente_carne) mudanca.vencimento_pendente_carne = null;
        if (mudou('plano_id') && !tem(mudanca, 'plano_pendente_carne') && atual.plano_pendente_carne) mudanca.plano_pendente_carne = null;
        if (mexeValor && !tem(mudanca, 'valor_pendente_carne') && atual.valor_pendente_carne) mudanca.valor_pendente_carne = null;
        // Revisao do PR #81, item 2: quando o valor muda de novo (fim de temporario,
        // inicio de ajuste futuro), o timer diario reprojeta a lista.
        if (['ajustes', 'isencao'].some(mudou)) {
            const proxima = V.proximaMudanca(final, comp);
            if ((atual.valores_recalcular_em ?? null) !== proxima) mudanca.valores_recalcular_em = proxima;
        }
        if (mudou('nao_suspende_auto') || mudou('nao_cancela_auto')) {
            avisos.push('excecoes_so_dado: as excecoes ficam guardadas para o bloqueio automatico nosso (fase M/K); hoje quem suspende sozinho e o SGP.');
        }

        // SGP: o que ele precisa saber.
        const pedidos = [];
        const nome = nomeSgpDoContrato({ ...atual, id });
        if (mudou('vencimento_dia')) pedidos.push({ tipo: 'vencimento', campos: { vencimento_dia: mudanca.vencimento_dia }, descricao: `No ${nome}: dia de vencimento ${mudanca.vencimento_dia}.` });
        if (mudou('plano_id')) {
            pedidos.push({
                tipo: 'plano', campos: mudanca.plano_sgp_id ? { plano_sgp_id: mudanca.plano_sgp_id } : { plano: mudanca.plano_nome },
                campos_login: { plano: mudanca.plano_nome, plano_sgp_id: mudanca.plano_sgp_id },
                descricao: `No ${nome}: plano ${mudanca.plano_nome ?? mudanca.plano_id}${mudanca.plano_sgp_id ? ` (id ${mudanca.plano_sgp_id} no SGP)` : ''} (velocidade). Nao gerar boleto pelo SGP.`,
            });
        }
        if (mudou('forma_cobranca')) pedidos.push({ tipo: 'forma_cobranca', campos: { forma_cobranca: mudanca.forma_cobranca }, descricao: `No ${nome}: forma de cobranca ${mudanca.forma_cobranca}.` });
        if (dinheiroMudou) {
            // Campos que a copia do SGP nao tem: o item nao fecha sozinho (fecha quem aplicar).
            pedidos.push({
                tipo: 'valor', campos: { valor_mensal_centavos: depoisV.efetivo_centavos, competencia: comp }, separado: true,
                descricao: `No ${nome}: ${V.descreverValores(final, comp)}. Nao gerar boleto pelo SGP.`,
            });
        }
        if (mudou('nao_suspende_auto') || mudou('nao_cancela_auto')) {
            const ex = { nao_suspende_auto: final.nao_suspende_auto === true, nao_cancela_auto: final.nao_cancela_auto === true };
            pedidos.push({
                tipo: 'excecoes', campos: ex, separado: true,
                descricao: `No ${nome}: "Nao suspende automaticamente" ${ex.nao_suspende_auto ? 'MARCADO' : 'desmarcado'}, "Nao cancela automaticamente" ${ex.nao_cancela_auto ? 'MARCADO' : 'desmarcado'}.`,
            });
        }
        const sgp = await prepararSgp(ler, String(id), atual, pedidos, ator, quando);
        let rede = null;
        if (mudou('plano_id')) {
            rede = atual.autoridade_rede === 'nosso'
                ? { estado: 'radius_pendente', mensagem: 'A rede deste contrato e nossa, mas o RADIUS proprio ainda nao existe (fatia B): a velocidade nao mudou.' }
                : { estado: 'sgp', mensagem: 'A velocidade segue a do SGP ate o plano ser trocado la (item em "Aplicar no SGP").' };
        }
        return {
            mudanca, campos,
            gravar: (tx) => {
                if (cob?.ref && Object.keys(projecao).length) tx.update(cob.ref, { ...projecao, atualizado_em: quando });
                if (marcasIsencao) {
                    for (const k of marcasIsencao.escrever) {
                        tx.set(marcasIsencao.hist(k), {
                            status: 'isento', origem: 'isencao_contrato', contrato_id: String(id), motivo: final.isencao?.motivo ?? null,
                            registrado_em: quando, registrado_por: quem(ator),
                        }, { merge: true });
                    }
                    for (const k of marcasIsencao.apagar) tx.delete(marcasIsencao.hist(k));
                }
                sgp.gravar(tx);
            },
            resposta: {
                ...(marcasIsencao ? { isencao_total: marcasIsencao.saida } : {}),
                cobranca: cob ? (cob.ref ? { cliente_id: cob.cliente_id, campos: Object.keys(projecao) } : { cliente_id: cob.cliente_id, pulado: cob.pulado }) : null,
                carne, cancelar_parcelas: cancelarParcelas, rede, aplicar_no_sgp: sgp.saida, avisos,
                ...(mexeValor || dinheiroMudou ? { valores: { competencia: comp, antes: antesV, depois: depoisV, constante, proximos } } : {}),
                ...(n.extras?.motivo ? { motivo: n.extras.motivo } : {}),
            },
        };
    }

    async function editarFinanceiro(id, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const n = normalizarFinanceiro(corpo);
        invalido(n);
        return rodar({
            tipo: 'financeiro', id, ref: col(M.COLECOES.contratos).doc(String(id)), corpo, n, ator,
            preparar: (ctx) => prepararFinanceiro(id, n, ctx, ator),
        });
    }

    /** Previa do bloco de dinheiro: o mesmo caminho, sem gravar (sem chave/versao). */
    async function simularFinanceiro(id, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const n = normalizarFinanceiro(corpo, { chave: false, versao: false });
        invalido(n);
        const d = await col(M.COLECOES.contratos).doc(String(id)).get();
        if (!d.exists) throw new ErroCadastro(404, { erro: 'Contrato nao encontrado' });
        const atual = d.data() || {};
        const p = await prepararFinanceiro(id, n, { ler: (x) => x.get(), atual, quando: agoraISO() }, ator);
        return { ok: true, simulacao: true, contrato_id: String(id), versao: atual.versao ?? null, pode_salvar: p.campos.length > 0, mudaria: p.campos, ...p.resposta };
    }

    // ── bloco Servico/Rede ──

    async function editarServico(id, corpo = {}, ator = null) {
        if (!M.ID_SEGURO.test(String(id ?? ''))) throw new ErroCadastro(404, { erro: 'Servico nao encontrado' });
        const n = normalizarServico(corpo);
        invalido(n);
        const ref = col(M.COLECOES.servicos).doc(String(id));
        const lerCampo = (a, k) => {
            if (k === 'login') return a?.login_min || (a?.login ? String(a.login).toLowerCase() : null);
            if (k === 'onu_serial') return a?.onu?.serial ?? null;
            if (k === 'ip_fixo') return a?.ip_fixo ?? null;
            return a?.[k];
        };
        return rodar({
            tipo: 'servico', id, ref, corpo, n, ator,
            preparar: async ({ ler, atual, quando }) => {
                const contratoId = String(atual.contrato_id ?? '');
                const kd = M.ID_SEGURO.test(contratoId) ? await ler(col(M.COLECOES.contratos).doc(contratoId)) : null;
                if (!kd?.exists) throw new ErroCadastro(404, { erro: 'Contrato do servico nao encontrado' });
                const contrato = { id: contratoId, ...kd.data() };
                if (contrato.autoridade_registro !== 'nosso') throw registroDoSgp();
                if (contrato.status === 'cancelado' || atual.ativo === false) throw new ErroCadastro(409, { erro: 'Servico inativo (contrato cancelado/inviavel): nada a mudar.', codigo: 'servico_inativo' });

                const campos = diferencas(atual, n.mudanca, lerCampo);
                const mudou = (k) => campos.some((c) => c.campo === k);
                const mudanca = {};
                for (const c of campos) {
                    if (c.campo === 'login') Object.assign(mudanca, { login: c.depois, login_min: c.depois });
                    else if (c.campo === 'onu_serial') mudanca.onu = c.depois ? { ...(atual.onu || {}), serial: c.depois } : (atual.onu ? { ...atual.onu, serial: null } : null);
                    else mudanca[c.campo] = c.depois;
                }

                // Login unico: nosso cadastro, reservas e copia do SGP. Troca a reserva.
                const reservas = { velha: null, nova: null };
                let cob = null;
                const loginAntes = lerCampo(atual, 'login');
                if (mudou('login')) {
                    const novoLogin = mudanca.login;
                    if ((await nc().loginsOcupados(ler, [novoLogin])).has(novoLogin)) {
                        throw new ErroCadastro(409, { erro: `O login ${novoLogin} ja esta em uso`, codigo: 'login_em_uso', login: novoLogin });
                    }
                    reservas.nova = col(M.COLECOES.logins).doc(novoLogin);
                    if (loginAntes && M.ID_SEGURO.test(loginAntes)) {
                        const rv = col(M.COLECOES.logins).doc(loginAntes);
                        const dv = await ler(rv);
                        if (dv.exists && (String(dv.data()?.servico_id) === String(id) || String(dv.data()?.contrato_id) === contratoId)) reservas.velha = rv;
                    }
                }

                // Revisao 2 do PR #79, item 1: o que ja esta pendente no item aberto deste
                // contrato (login ainda nao aplicado no SGP). O login "no SGP" e o de antes
                // da 1a troca; a `senha` da lista ainda e a de antes da 1a troca.
                const refItemLogin = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'login'));
                const refItemRede = col(aplicarSgp.COLECAO).doc(aplicarSgp.idDoItem(contratoId, 'rede'));
                const [dLogin, dRede] = [await ler(refItemLogin), await ler(refItemRede)];
                const abertoDe = (d) => (d.exists && !aplicarSgp.ESTADOS_FIM.includes(d.data()?.estado) ? d.data() : null);
                const pendente = abertoDe(dLogin) || abertoDe(dRede);
                const projecaoPendente = pendente?.projetar_cobranca ?? null;
                const loginNoSgp = abertoDe(dRede)?.login_no_sgp ?? loginAntes;
                let projetar = projecaoPendente;
                if (mudou('login')) {
                    // A lista de cobranca acha o contrato pelo login (`senha` = login PPPoE). So
                    // segue se a `senha` dela e este contrato: igual ao login de antes, ou ao
                    // login da troca que ainda espera o SGP, ou vazia.
                    cob = await cobrancaDoContrato(ler, contrato, contratoId);
                    const senha = cob?.ref && cob.dados.senha ? String(cob.dados.senha).toLowerCase() : '';
                    const pendenteSenha = projecaoPendente?.campos?.senha ? String(projecaoPendente.campos.senha).toLowerCase() : null;
                    const acompanha = cob?.ref && (!senha || senha === loginAntes || (pendenteSenha && pendenteSenha === loginAntes));
                    if (acompanha) cob.projecao = { senha: mudanca.login };
                    projetar = acompanha ? { cliente_id: cob.cliente_id, contrato_id: contratoId, campos: { senha: mudanca.login } } : null;
                }

                // Rede: autoridade calculada agora (NAS do servico), nunca do painel.
                const nasId = atual.nas_id && M.ID_SEGURO.test(String(atual.nas_id)) ? String(atual.nas_id) : null;
                const nas = nasId ? await ler(col(M.COLECOES.nas).doc(nasId)) : null;
                const aut = M.autoridadeRedeServico(atual, nas?.exists ? nas.data() : null);
                const redeMudou = CAMPOS_REDE_SERVICO.filter(mudou);
                let sgp = { saida: [], gravar: () => {} };
                let rede = null;
                if (redeMudou.length && aut === 'sgp') {
                    // Limpar vira '(limpar)', nunca null: null casaria com o campo ausente
                    // da copia e o item fecharia sozinho (`itemCumprido`) sem ninguem aplicar.
                    const campos2 = Object.fromEntries(redeMudou.map((k) => [k, campos.find((c) => c.campo === k).depois ?? '(limpar)']));
                    // Revisao do PR #79, item 9: rede do SGP = a lista de cobranca so ganha o
                    // login novo (`senha`) quando o item for concluido. Revisao 2, item 1: a
                    // projecao do item e SEMPRE regravada (a pendente segue; null quando nao ha).
                    if (cob?.projecao) { cob.adiado = cob.projecao; cob.projecao = null; }
                    sgp = await prepararSgp(ler, contratoId, contrato, [{
                        tipo: 'rede', campos: campos2, mesclar: true,
                        extra: { projetar_cobranca: projetar, login_no_sgp: loginNoSgp },
                        // Item 10: no item "criar login" da A2, campo limpo vai como null.
                        campos_login: Object.fromEntries(redeMudou.map((k) => [k, campos.find((c) => c.campo === k).depois ?? null])),
                        descricao: (cf) => `No ${nomeSgpDoContrato(contrato)}${loginNoSgp ? `, servico com login ${loginNoSgp}` : ''}: ${Object.entries(cf).map(([k, v]) => `${k} ${v ?? '(limpar)'}`).join(', ')}.${cf.login ? ' O login antigo deixa de valer.' : ''}`,
                    }], ator, quando);
                    // O SGP nem conhece o contrato: nao ha item para concluir; projeta ja.
                    if (cob?.adiado && sgp.saida.some((x) => x.estado === 'sgp_nao_conhece')) { cob.projecao = cob.adiado; cob.adiado = null; }
                    rede = { estado: 'aplicar_no_sgp', autoridade_rede: 'sgp', mensagem: 'A rede deste servico ainda e do SGP: a conexao so muda quando aplicarem la.' };
                } else if (redeMudou.length) {
                    rede = { estado: 'radius_pendente', autoridade_rede: aut, mensagem: 'A rede deste servico e nossa, mas o RADIUS proprio ainda nao existe (fatia B): nada mudou na conexao.' };
                }
                return {
                    mudanca, campos,
                    gravar: (tx) => {
                        if (reservas.velha) tx.delete(reservas.velha);
                        if (reservas.nova) tx.set(reservas.nova, { login: mudanca.login, servico_id: String(id), contrato_id: contratoId, cliente_id: contrato.cliente_id ?? null, criado_em: quando, criado_por: quem(ator), troca_de: loginAntes });
                        if (cob?.projecao) tx.update(cob.ref, { ...cob.projecao, atualizado_em: quando });
                        sgp.gravar(tx);
                    },
                    resposta: {
                        contrato_id: contratoId, rede, aplicar_no_sgp: sgp.saida,
                        cobranca: cob ? (cob.ref ? { cliente_id: cob.cliente_id, campos: cob.projecao ? Object.keys(cob.projecao) : [], ...(cob.adiado ? { ao_concluir_item: Object.keys(cob.adiado) } : {}) } : { cliente_id: cob.cliente_id, pulado: cob.pulado }) : null,
                    },
                };
            },
        });
    }

    return { editarCliente, anotar, anotacoes, editarContrato, editarFinanceiro, simularFinanceiro, editarServico };
}

module.exports = {
    criarEdicao, corpoParaAuditoria, idEdicao, hash, normalizarCliente, normalizarContrato, normalizarFinanceiro, normalizarServico, normalizarAnotacao,
    normalizarContatos, fonesCobranca, CAMPOS, CAMPOS_REDE_SERVICO, TIPOS_ANOTACAO,
};
