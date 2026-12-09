// test/fttxRecomendacao.test.js
//
// A diferenca entre a CAUSA da queda e o QUE FAZER agora.
//
// O dono olhou a primeira versao da tela e apontou o erro: uma ONU online, com
// sinal bom, cuja unica queda durou UM MINUTO horas antes, aparecia com
// "provavelmente precisa de tecnico" — porque a recomendacao vinha so do codigo
// da causa (LOSi/LOBi), ignorando o estado atual. Isso manda visita a toa.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { recomendar, classificarTemperatura, duracaoEmPartes } = require('../services/fttxDiagnostico');

test('ONU online, queda de 1 min horas atras, sinal bom -> nada a fazer', () => {
    const r = recomendar({ online: true, acaoDaCausa: 'tecnico', duracaoQuedaS: 60, minutosOnline: 389, rx: -24.3 });
    assert.strictEqual(r.acao, 'nenhuma', 'nao se manda tecnico por causa ja resolvida');
});

test('ONU offline agora -> agir, mesmo que a causa nao diga nada', () => {
    const r = recomendar({ online: false, acaoDaCausa: 'nenhuma', duracaoQuedaS: null, minutosOnline: null, rx: null });
    assert.strictEqual(r.acao, 'tecnico');
});

test('offline por falta de luz manda ligar pro cliente, nao mandar tecnico', () => {
    const r = recomendar({ online: false, acaoDaCausa: 'cliente', duracaoQuedaS: null, minutosOnline: null, rx: null });
    assert.strictEqual(r.acao, 'cliente');
});

test('online com sinal ruim -> tecnico, mesmo sem queda nenhuma', () => {
    // O caso que mais vale a visita: ainda nao caiu, mas vai.
    const r = recomendar({ online: true, acaoDaCausa: 'nenhuma', duracaoQuedaS: 10, minutosOnline: 99999, rx: -29 });
    assert.strictEqual(r.acao, 'tecnico');
});

test('critico da casa e -27: -27.5 ja manda tecnico; -27 ainda e acompanhar', () => {
    const base = { online: true, acaoDaCausa: 'nenhuma', duracaoQuedaS: 10, minutosOnline: 99999 };
    assert.strictEqual(recomendar({ ...base, rx: -27.5 }).acao, 'tecnico');
    assert.strictEqual(recomendar({ ...base, rx: -27 }).acao, 'olhar');
    assert.strictEqual(recomendar({ ...base, rx: -25 }).acao, 'nenhuma');
});

test('online na zona limite (-25 a -27) -> acompanhar, nao visita', () => {
    const r = recomendar({ online: true, acaoDaCausa: 'nenhuma', duracaoQuedaS: 10, minutosOnline: 99999, rx: -26.5 });
    assert.strictEqual(r.acao, 'olhar');
});

test('online ha pouco tempo -> acompanhar, pode ser recorrente', () => {
    const r = recomendar({ online: true, acaoDaCausa: 'tecnico', duracaoQuedaS: 900, minutosOnline: 5, rx: -20 });
    assert.strictEqual(r.acao, 'olhar');
});

test('temperatura: 29 e normal, 56 e atencao, 61 e critico', () => {
    assert.strictEqual(classificarTemperatura(29).nivel, 'ok');
    assert.strictEqual(classificarTemperatura(56).nivel, 'atencao');
    assert.strictEqual(classificarTemperatura(61).nivel, 'critico');
    assert.strictEqual(classificarTemperatura(null), null);
});

test('duracao vira numeros pra tela nao escrever "0 dias"', () => {
    const p = duracaoEmPartes('0 day(s), 6 hour(s), 29 minute(s), 5 second(s)');
    assert.deepStrictEqual({ d: p.dias, h: p.horas, m: p.minutos }, { d: 0, h: 6, m: 29 });
    assert.strictEqual(p.totalMin, 389);
    assert.strictEqual(duracaoEmPartes(''), null);
});
