// test/fttxDiagnostico.test.js
//
// O parser do texto que a OLT cospe. Duas coisas aqui erraram em producao na
// primeira tentativa, e as duas erram CALADAS — o painel mostraria um numero
// bonito e errado:
//
//   1. A Huawei manda causa combinada ('LOSi/LOBi'), e o catalogo so tinha as
//      partes. A causa mais comum de problema de fibra virava "nao catalogada".
//   2. ONU offline reporta potencia ZERO, e zero e o MELHOR sinal possivel.
//      Offline apareceria como a ONU mais saudavel da rede.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { paresDoTexto, classificarCausa } = require('../services/fttxDiagnostico');

const TEXTO = `  F/S/P                   : 0/7/0
  Run state               : online
  Last down cause         : dying-gasp
  Last down time          : 2026-07-23 10:17:49+08:00
  Rx optical power(dBm)   : -17.74
  -----------------------------------------------------------------------------
  MA5680T(config)#display ont info by-sn 4442313900000003
  Run state               : offline`;

test('le pares mesmo quando o valor tem dois-pontos (a hora)', () => {
    const p = paresDoTexto(TEXTO);
    assert.strictEqual(p.get('Last down time'), '2026-07-23 10:17:49+08:00');
    assert.strictEqual(p.get('Rx optical power(dBm)'), '-17.74');
});

test('a primeira ocorrencia manda: o texto repete chaves em dois blocos', () => {
    // O segundo bloco do telnet repete 'Run state' com outro valor. Pegar o
    // ultimo faria uma ONU online aparecer offline.
    assert.strictEqual(paresDoTexto(TEXTO).get('Run state'), 'online');
});

test('linha de moldura e eco de comando nao viram par', () => {
    const p = paresDoTexto(TEXTO);
    assert.ok(![...p.keys()].some(k => k.startsWith('-') || k.includes('#')));
});

test('causa combinada da Huawei (LOSi/LOBi) e classificada como fibra', () => {
    const r = classificarCausa('LOSi/LOBi');
    assert.strictEqual(r.acao, 'tecnico', 'LOSi/LOBi tem que mandar tecnico, nao virar "nao catalogada"');
    assert.strictEqual(r.causa, 'LOSi/LOBi', 'o codigo cru da OLT tem que ser preservado');
});

test('dying-gasp manda ligar pro cliente, nao mandar tecnico', () => {
    // A diferenca que justifica a tela inteira: falta de luz na casa nao e
    // visita tecnica.
    assert.strictEqual(classificarCausa('dying-gasp').acao, 'cliente');
});

test('causa desconhecida mostra o codigo cru em vez de inventar', () => {
    const r = classificarCausa('sei-la-o-que');
    assert.strictEqual(r.rotulo, 'sei-la-o-que');
    assert.strictEqual(r.acao, 'nenhuma');
});
