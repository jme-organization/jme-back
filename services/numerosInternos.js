// services/numerosInternos.js
// =====================================================
// Quem e "de casa": administradores e funcionarios da JME.
//
// A caixa de entrada existe pra falar de CLIENTE. Mensagem do dono, do tecnico
// ou da atendente virava conversa na tela, com badge "fora da base", e empurrava
// cliente de verdade pra baixo na lista — foi o que aconteceu com o proprio
// teste de midia de 07/09/2026.
//
// Grupo ja fica de fora la no baileysEngine ('@g.us'), antes de chegar aqui.
//
// A lista vem de duas variaveis de ambiente somadas:
//   ADMIN_PHONE  — quem ja recebia alerta do bot (existia antes)
//   EQUIPE_PHONE — funcionarios que nao recebem alerta, mas tambem nao sao
//                  atendimento
//
// Mudar a lista = editar o .env da VPS e reiniciar o container. E lido uma vez,
// no boot, de proposito: consultar env a cada mensagem nao compra nada.
// =====================================================
'use strict';

// DDD + os 8 digitos finais. Mesma regra do `chaveTelefone` do
// atendimentoService, e o motivo e o mesmo: no Brasil o mesmo telefone aparece
// com e sem o nono digito ('5581990000001' e '558190000001'), e comparar a
// string crua deixaria metade da lista passar batido.
function chaveInterna(valor) {
    const d = String(valor || '').replace(/\D/g, '');
    if (!d) return null;
    const semPais = d.startsWith('55') ? d.slice(2) : d;
    return semPais.length >= 10 ? semPais.slice(0, 2) + semPais.slice(-8) : semPais;
}

function carregarChaves(env = process.env) {
    const bruto = [env.ADMIN_PHONE || '', env.EQUIPE_PHONE || ''].join(',');
    const chaves = new Set();
    for (const parte of bruto.split(',')) {
        const chave = chaveInterna(parte);
        if (chave) chaves.add(chave);
    }
    return chaves;
}

const CHAVES = carregarChaves();

/**
 * `valor` pode ser o numero cru, com ou sem o 55, com ou sem o nono digito.
 * LID ('100000000000001@lid') nao casa com nada aqui e retorna false — quem so
 * tem LID nao da pra reconhecer como interno, e errar pro lado de gravar a
 * conversa e melhor que sumir com mensagem de cliente.
 */
function ehNumeroInterno(valor) {
    const chave = chaveInterna(valor);
    return chave ? CHAVES.has(chave) : false;
}

module.exports = { ehNumeroInterno, chaveInterna, carregarChaves, CHAVES };
