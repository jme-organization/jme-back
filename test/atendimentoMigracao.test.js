// test/atendimentoMigracao.test.js — migracao de `chamados` para `atd_ocorrencias`
//
// Prova: simula por padrao (nada gravado); com gravar copia so abertos e em
// atendimento, com protocolo, `legado` e evento 'migrada'; rodar de novo nao
// duplica nem gasta protocolo; nunca apaga nem muda o status do chamado (so
// marca `migrado_para`); rodada que caiu entre gravar e marcar se completa.
'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const { migrarChamados, idMigrado } = require('../services/atendimento/migrarChamados');

const T0 = Date.parse('2026-12-07T13:00:00Z');
const ABERTO_EM = Date.parse('2026-12-05T12:00:00Z');

function banco() {
    return criarFirestoreFalso({
        chamados: {
            a1: { numero: '5581999990000@c.us', nome: 'Ana', motivo: 'Sem internet', status: 'aberto', aberto_em: ABERTO_EM },
            a2: { numero: '5581988887777@c.us', nome: null, motivo: 'Lenta', status: 'em_atendimento', aberto_em: ABERTO_EM + 1000, assumido_em: ABERTO_EM + 2000 },
            f1: { numero: '5581977776666@c.us', nome: 'Caio', motivo: 'Resolvido', status: 'fechado', aberto_em: ABERTO_EM, fechado_em: ABERTO_EM + 5000 },
        },
    });
}

beforeEach(() => CFG._limparCache());

test('simula por padrao: conta e nao grava nada', async () => {
    const db = banco();
    const antes = db.escritas.total;
    const r = await migrarChamados(db, { agora: () => T0 });
    assert.strictEqual(r.gravar, false);
    assert.strictEqual(r.lidos, 2);
    assert.strictEqual(r.migraveis, 2);
    assert.strictEqual(r.migrados, 0);
    assert.deepStrictEqual(r.itens.map((x) => x.status), ['simulado', 'simulado']);
    assert.strictEqual(db.escritas.total, antes);
    assert.strictEqual(db._docs('atd_ocorrencias').length, 0);
});

test('gravar: abertos e em atendimento viram ocorrencia; fechado fica; chamado so ganha a marca', async () => {
    const db = banco();
    const r = await migrarChamados(db, { gravar: true, agora: () => T0 });
    assert.strictEqual(r.migrados, 2);
    const a1 = db._doc('atd_ocorrencias', idMigrado('a1'));
    assert.strictEqual(a1.protocolo, '2026-000001');
    assert.strictEqual(a1.status, 'aberta');
    assert.strictEqual(a1.em_aberto, true);
    assert.deepStrictEqual(a1.legado, { colecao: 'chamados', id: 'a1' });
    assert.deepStrictEqual(a1.contato, { nome: 'Ana', telefone: '5581999990000' });
    assert.strictEqual(a1.origem, 'whatsapp');
    assert.strictEqual(a1.descricao, 'Sem internet');
    assert.strictEqual(a1.criada_em, new Date(ABERTO_EM).toISOString());
    assert.strictEqual(a1.prazo_em, new Date(ABERTO_EM + 48 * 3600 * 1000).toISOString());
    assert.strictEqual(a1.versao, 1);
    const a2 = db._doc('atd_ocorrencias', idMigrado('a2'));
    assert.strictEqual(a2.status, 'em_atendimento');
    assert.strictEqual(a2.protocolo, '2026-000002');
    assert.strictEqual(db._doc('atd_ocorrencias', idMigrado('f1')), undefined);
    assert.strictEqual(db._docs(`atd_ocorrencias/${idMigrado('a1')}/eventos`)[0][1].tipo, 'migrada');
    // chamado: mesmo status, nada apagado, so a marca nova
    const ch = db._doc('chamados', 'a1');
    assert.strictEqual(ch.status, 'aberto');
    assert.strictEqual(ch.motivo, 'Sem internet');
    assert.deepStrictEqual(ch.migrado_para, { colecao: 'atd_ocorrencias', id: idMigrado('a1'), protocolo: '2026-000001', em: new Date(T0).toISOString() });
    assert.strictEqual(db._docs('chamados').length, 3);
    assert.strictEqual(db._doc('chamados', 'f1').migrado_para, undefined);
});

test('idempotente: a segunda rodada nao duplica nem gasta protocolo', async () => {
    const db = banco();
    await migrarChamados(db, { gravar: true, agora: () => T0 });
    const r = await migrarChamados(db, { gravar: true, agora: () => T0 + 1000 });
    assert.strictEqual(r.migrados, 0);
    assert.strictEqual(r.ja_migrados, 2);
    assert.strictEqual(db._docs('atd_ocorrencias').length, 2);
    assert.strictEqual(db._doc('atd_contadores', '2026').ultimo, 2);
    const sim = await migrarChamados(db, { agora: () => T0 });
    assert.strictEqual(sim.migraveis, 0);
});

test('rodada que caiu depois de gravar a ocorrencia e antes de marcar: so marca, sem protocolo novo', async () => {
    const db = banco();
    await migrarChamados(db, { gravar: true, agora: () => T0 });
    const ch = { ...db._doc('chamados', 'a1') };
    delete ch.migrado_para;
    await db.collection('chamados').doc('a1').set(ch);
    const r = await migrarChamados(db, { gravar: true, agora: () => T0 });
    assert.strictEqual(r.migrados, 0);
    assert.strictEqual(db._doc('chamados', 'a1').migrado_para.protocolo, '2026-000001');
    assert.strictEqual(db._doc('atd_contadores', '2026').ultimo, 2);
});

test('nao apaga nada: o modulo e o script nao tem delete nem update de status', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    for (const f of ['services/atendimento/migrarChamados.js', 'scripts/migrarChamados.js']) {
        const codigo = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        assert.ok(!/\.delete\(/.test(codigo), `${f} apaga`);
        assert.ok(!/\.update\(/.test(codigo), `${f} faz update (so set com merge da marca)`);
    }
});

test('script: simula por padrao, so grava com --gravar', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const codigo = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'migrarChamados.js'), 'utf8');
    assert.match(codigo, /const gravar = process\.argv\.includes\('--gravar'\)/);
});

// ── revisao do PR #85, itens 8, 9 e 10 ──
const { numeroDe, ligacaoPorTelefone } = require('../services/atendimento/migrarChamados');

test('@lid: telefone null, conversa_numero guardado, sem casar cliente', async () => {
    assert.deepStrictEqual(numeroDe('123456789012345@lid'), { conversa: '123456789012345', telefone: null });
    assert.deepStrictEqual(numeroDe('5581999990000@c.us'), { conversa: '5581999990000', telefone: '5581999990000' });
    const db = criarFirestoreFalso({
        chamados: { l1: { numero: '99999990000@lid', nome: 'Lid', motivo: 'x', status: 'aberto', aberto_em: ABERTO_EM } },
        clientes: { z: { telefones_sufixo: ['99990000'] } },
        cad_contratos: { kz: { cliente_id: 'cz', pop_id: '1', cobranca_cliente_id: 'z' } },
    });
    await migrarChamados(db, { gravar: true, agora: () => T0 });
    const o = db._doc('atd_ocorrencias', idMigrado('l1'));
    assert.strictEqual(o.contato.telefone, null);
    assert.strictEqual(o.conversa_numero, '99999990000');
    assert.strictEqual(o.pop_id, null, '@lid nao casa por telefone');
});

function bancoPops() {
    return criarFirestoreFalso({
        sgp_pops: { 1: { pop: 'JME' }, 2: { pop: 'OURO' } },
        // lista de cobranca: 8 finais 99990000 (Ana); 88887777 em dois clientes de POPs diferentes
        clientes: {
            ana: { telefones_sufixo: ['99990000'] },
            x1: { telefones_sufixo: ['88887777'] },
            x2: { telefones_sufixo: ['88887777'] },
        },
        cad_clientes: {
            ca: { nome: 'Ana' },
            cb: { nome: 'Bia', contatos: { celulares: ['81966665555'], telefones: [] } },
            cx1: { nome: 'X1' }, cx2: { nome: 'X2' },
        },
        cad_contratos: {
            ka: { cliente_id: 'ca', pop_id: '1', cobranca_cliente_id: 'ana' },
            kb: { cliente_id: 'cb', pop_id: '2' },
            kx1: { cliente_id: 'cx1', pop_id: '1', cobranca_cliente_id: 'x1' },
            kx2: { cliente_id: 'cx2', pop_id: '2', cobranca_cliente_id: 'x2' },
        },
        chamados: {
            pa: { numero: '5581999990000@c.us', motivo: 'a', status: 'aberto', aberto_em: ABERTO_EM },
            pb: { numero: '5581966665555@c.us', motivo: 'b', status: 'aberto', aberto_em: ABERTO_EM },
            px: { numero: '5581888887777@c.us', motivo: 'x', status: 'aberto', aberto_em: ABERTO_EM },
            pn: { numero: '5581911112222@c.us', motivo: 'n', status: 'aberto', aberto_em: ABERTO_EM },
        },
    });
}

test('POP pelo telefone: lista de cobranca (8 finais) e cad_clientes; ambiguo ou sem casamento = null', async () => {
    const db = bancoPops();
    assert.deepStrictEqual(await ligacaoPorTelefone(db, '5581999990000'), { cliente_id: 'ca', pop_id: '1' });
    assert.deepStrictEqual(await ligacaoPorTelefone(db, '5581966665555'), { cliente_id: 'cb', pop_id: '2' });
    assert.deepStrictEqual(await ligacaoPorTelefone(db, '5581888887777'), { cliente_id: null, pop_id: null });
    assert.deepStrictEqual(await ligacaoPorTelefone(db, '5581911112222'), { cliente_id: null, pop_id: null });
    const popPorId = require('../services/popRede').popPorId;
    const sim = await migrarChamados(db, { agora: () => T0, popPorId });
    assert.deepStrictEqual(Object.fromEntries(sim.itens.map((i) => [i.chamado, i.pop_id])), { pa: '1', pb: '2', px: null, pn: null });
    await migrarChamados(db, { gravar: true, agora: () => T0, popPorId });
    const pa = db._doc('atd_ocorrencias', idMigrado('pa'));
    assert.strictEqual(pa.pop_id, '1');
    assert.strictEqual(pa.pop, 'JME');
    assert.strictEqual(pa.cliente_id, 'ca');
    assert.strictEqual(pa.contrato_id, null);
    assert.strictEqual(db._doc('atd_ocorrencias', idMigrado('px')).pop_id, null);
    assert.ok(db.consultas.every((c) => c.limite), 'toda consulta com limite');
});

test('script avisa quando roda com a flag desligada (--gravar so na virada da E5)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const codigo = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'migrarChamados.js'), 'utf8');
    assert.match(codigo, /process\.env\.ATENDIMENTO_V2_ENABLED !== 'true'/);
    assert.match(codigo, /virada da E5/);
});
