// database/clienteCobranca.js
//
// Formato do doc novo da lista de cobranca (`clientes`, os ~70). Um lugar so
// decide como ele nasce: o `POST /api/clientes` (cadastro rapido da base) e o
// cadastro proprio (fatia A2, "Cobrar pelo painel?") passam por aqui, para o
// cliente nao nascer com campo faltando num caminho e sobrando no outro.
//
// Regras que ja morderam e ficam aqui:
//   - telefone sempre pelos tres campos (`camposTelefone`): array + sufixo + legado;
//   - `forma_pagamento` null explicito, nunca undefined (a baixa quebrava com 500);
//   - status nasce 'pendente' (o ciclo decide depois; nunca 'pago' de cara).
'use strict';

const { camposTelefone } = require('./camposTelefone');

const nomeNormalizado = (nome) => String(nome || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * Dados do doc novo de `clientes`. `base_id` ja validado (numero). `telefone`:
 * string ou array. `extras`: campos a mais do chamador (ex.: ligacao com o
 * contrato do cadastro proprio), gravados por cima.
 */
function docClienteCobranca({
    base_id, nome, cpf = null, telefone = null, endereco = null, numero = null, senha = null, plano = null,
    dia_vencimento = null, observacao = null, comodato = false, forma_pagamento = null,
}, { agoraISO = new Date().toISOString(), extras = {} } = {}) {
    return {
        base_id, nome: String(nome).trim(), cpf: cpf || null,
        ...camposTelefone(telefone),
        endereco: endereco || null, numero: numero || null, senha: senha || null, plano: plano || null,
        forma_pagamento: forma_pagamento || null,
        dia_vencimento: dia_vencimento ? parseInt(dia_vencimento, 10) : 10,
        observacao: observacao || null, comodato: comodato || false, status: 'pendente',
        criado_em: agoraISO, atualizado_em: agoraISO,
        nome_normalizado: nomeNormalizado(nome),
        ...extras,
    };
}

module.exports = { docClienteCobranca, nomeNormalizado };
