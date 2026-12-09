// test/cadastroImportar.test.js — importacao do cadastro a partir da copia sgp_* (fatia A1)
//
// Prova (plano cliente-e-contrato, "Como se prova"):
//   - simula por padrao (zero escrita); --gravar cria cad_*;
//   - idempotente: rodar 2x = mesmos docs, zero escrita na segunda;
//   - autoridade do registro: POP de socio e atualizado pela copia; POP JME nunca
//     e sobrescrito (vira divergencia);
//   - nunca apaga; nunca escreve na lista de cobranca; nenhum segredo copiado;
//   - toda consulta com limit.
'use strict';

const consoleOriginal = { log: console.log, error: console.error, warn: console.warn };
console.log = () => {};
console.error = () => {};
console.warn = () => {};
process.on('exit', () => Object.assign(console, consoleOriginal));

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const { importar, planejar } = require('../services/cadastro/importar');
const M = require('../services/cadastro/modelo');

const AGORA = '2026-12-06T15:00:00.000Z';

function copia() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } },
        sgp_planos: { 1: { id: 1, descricao: 'R$ 50,00 - Cabeado', preco: 50 }, 2: { id: 2, descricao: 'Plano Ultra', preco: 60 } },
        sgp_clientes: {
            10: {
                id: 10, nome: 'Ana JME', tipo: 'F', cpfcnpj: '111.222.333-44', endereco: { logradouro: 'Rua A', numero: 1 },
                contatos: { celulares: ['81999990000'], telefones: [], emails: [] },
                contratos: [{
                    id: 100, pop_id: 1, status: 'Ativo', vencimento: 10, formaCobranca: 'Boleto', contratoCentralLogin: 'central.ana',
                    servicos: [{ id: 500, tipo: 'internet', login: 'ana.jme', senha: 'SEGREDO-PPPOE', wifi_password: 'SEGREDO-WIFI', mac: 'AA:BB:CC:00:00:01', serial: 'zte0001', plano: { id: 1, descricao: 'R$ 50,00 - Cabeado' } }],
                }],
            },
            20: {
                id: 20, nome: 'Beto Ouro', tipo: 'F', cpfcnpj: '22233344455',
                contratos: [{ id: 200, pop_id: 2, status: 'Suspenso', vencimento: 20, servicos: [{ id: 600, login: 'beto.ouro', plano: { id: 2 } }] }],
            },
            30: { id: 30, nome: 'Caio Estranho', contratos: [{ id: 300, pop_id: 2, status: 'Em analise', servicos: [] }] },
            40: { id: 40, nome: 'Dora Sem Contrato', contratos: [] },
        },
        sgp_contratos: {
            100: { id_contrato: 100, id_cliente: 10, pop_id: 1, status: 'Ativo', data_status: '2026-01-02', cobrado_pelo_painel: true },
            200: { id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Suspenso', data_status: '2026-11-30', motivo_status: 'Inadimplencia' },
            300: { id_contrato: 300, id_cliente: 30, pop_id: 2, status: 'Em analise' },
            400: { id_contrato: 400, id_cliente: 99, pop_id: 2, status: 'Ativo' },
        },
        // Lista de cobranca (~70): Ana casa pelo login PPPoE (campo `senha` da planilha).
        clientes: {
            c1: { nome: 'Ana JME', senha: 'ana.jme', cpf: '11122233344', status: 'pago', dia_vencimento: 10, carne_origem: 'efi' },
            c2: { nome: 'Fulano Fora', senha: 'nao.existe', cpf: '00000000000', status: 'pendente', dia_vencimento: 10 },
        },
    };
}

let db;
beforeEach(() => { db = criarFirestoreFalso(copia(), { exigirLimit: true }); });

describe('importacao do cadastro', () => {
    test('simula por padrao: relatorio completo e ZERO escrita', async () => {
        const r = await importar(db, { agoraISO: AGORA });
        assert.strictEqual(r.gravou, false);
        assert.strictEqual(db.escritas.total, 0);
        assert.deepStrictEqual(r.contratos, { criar: 3, atualizar: 0, iguais: 0, nosso: 1, sgp: 2 });
        assert.strictEqual(r.clientes.criar, 4, 'inclusive quem nao tem contrato');
        assert.strictEqual(r.servicos.criar, 2);
        assert.deepStrictEqual(r.pulados, [{ id: '400', motivo: 'cliente_fora_da_copia' }]);
        assert.strictEqual(r.status_desconhecido, 1);
        assert.strictEqual(r.cobranca.ligados, 1);
        assert.strictEqual(r.cobranca.sem_ligacao, 1);
        assert.strictEqual(r.motivos_novos, M.MOTIVOS_PADRAO.length);
        assert.ok(db.consultas.every((q) => q.limite), 'toda consulta com limit');
    });

    test('--gravar: cad_* com as duas autoridades, cobranca ligada, historico de nascimento, sem segredo', async () => {
        const r = await importar(db, { gravar: true, agoraISO: AGORA });
        assert.strictEqual(r.gravou, true);
        const jme = db._doc('cad_contratos', '100');
        assert.strictEqual(jme.autoridade_registro, 'nosso');
        assert.strictEqual(jme.autoridade_rede, 'sgp', 'nenhum NAS migrou');
        assert.strictEqual(jme.status, 'ativo');
        assert.strictEqual(jme.cobranca_cliente_id, 'c1');
        assert.strictEqual(jme.cobrado_pelo_painel, true);
        assert.strictEqual(jme.cobranca_origem, 'efi');
        assert.strictEqual(jme.valor_centavos, 5000);
        assert.strictEqual(jme.vencimento_dia, 10);
        assert.strictEqual(jme.versao, 1);
        const ouro = db._doc('cad_contratos', '200');
        assert.strictEqual(ouro.autoridade_registro, 'sgp');
        assert.strictEqual(ouro.status, 'suspenso');
        assert.strictEqual(ouro.cobranca_cliente_id, null);
        assert.strictEqual(db._doc('cad_contratos', '300').status, null, 'status desconhecido nao vira ativo por chute');
        assert.strictEqual(db._doc('cad_contratos/100/status_hist', 'importacao').modo, 'importacao');
        const svc = db._doc('cad_servicos', '500');
        assert.strictEqual(svc.login, 'ana.jme');
        assert.strictEqual(svc.onu.serial, 'ZTE0001');
        const tudo = JSON.stringify(db._docs('cad_servicos')) + JSON.stringify(db._docs('cad_clientes')) + JSON.stringify(db._docs('cad_contratos'));
        assert.ok(!tudo.includes('SEGREDO'), 'senha PPPoE/Wi-Fi nao entram');
        assert.ok(!('senha' in svc));
        assert.strictEqual(db._doc('cad_clientes', '10').cpfcnpj, '11122233344');
        assert.ok(db._doc('cad_clientes', '40'), 'cliente sem contrato tambem entra');
        assert.strictEqual(db.escritas.porColecao.clientes, undefined, 'lista de cobranca intocada');
        assert.ok(db._doc('cad_motivos', 'inadimplencia'));
    });

    test('idempotente: a segunda rodada nao planeja nem grava nada', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        const antes = db.escritas.total;
        const r = await importar(db, { gravar: true, agoraISO: '2026-12-07T15:00:00.000Z' });
        assert.strictEqual(r.escritas_planejadas, 0);
        assert.strictEqual(db.escritas.total, antes);
        assert.strictEqual(r.contratos.iguais, 3);
    });

    test('decisao 1: socio (sgp) e atualizado pela copia com historico modo sgp; JME (nosso) vira divergencia', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('sgp_contratos').doc('200').set({ id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Ativo', data_status: '2026-12-06' });
        const c20 = db._doc('sgp_clientes', '20');
        await db.collection('sgp_clientes').doc('20').set({ ...c20, contratos: [{ ...c20.contratos[0], status: 'Ativo' }] });
        await db.collection('sgp_contratos').doc('100').set({ id_contrato: 100, id_cliente: 10, pop_id: 1, status: 'Suspenso' });

        const r = await importar(db, { gravar: true, agoraISO: '2026-12-07T15:00:00.000Z' });
        assert.strictEqual(db._doc('cad_contratos', '200').status, 'ativo');
        assert.strictEqual(db._doc('cad_contratos', '200').versao, 2);
        assert.strictEqual(r.historico_sgp, 1);
        const hist = db._docs('cad_contratos/200/status_hist').map(([, h]) => h).find((h) => h.modo === 'sgp');
        assert.deepStrictEqual({ de: hist.de, para: hist.para }, { de: 'suspenso', para: 'ativo' });

        assert.strictEqual(db._doc('cad_contratos', '100').status, 'ativo', 'nosso banco manda');
        assert.deepStrictEqual(r.divergencias, [{ contrato_id: '100', campo: 'status', nosso: 'ativo', sgp: 'suspenso' }]);
    });

    test('nunca apaga: contrato que sumiu da copia so aparece no relatorio', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('sgp_contratos').doc('200').delete();
        const r = await importar(db, { agoraISO: AGORA });
        assert.deepStrictEqual(r.sumiram_da_copia, ['200']);
        assert.ok(db._doc('cad_contratos', '200'));
    });

    test('ligacao com a cobranca: dois clientes do painel no mesmo contrato = nenhum liga', () => {
        const fontes = {
            sgpClientes: Object.values(copia().sgp_clientes),
            sgpContratos: [copia().sgp_contratos[100]],
            clientesPainel: [{ id: 'x1', nome: 'Ana', senha: 'ana.jme' }, { id: 'x2', nome: 'Ana 2', senha: 'central.ana' }],
        };
        const { relatorio, escritas } = planejar(fontes, { agoraISO: AGORA });
        assert.deepStrictEqual(relatorio.cobranca.conflitos, ['100']);
        assert.strictEqual(escritas.find((e) => e.colecao === 'cad_contratos' && !e.sub).dados.cobranca_cliente_id, null);
    });

    test('revisao #74 item 9: socio vira nosso se o POP passa a ser nosso; nosso NUNCA e rebaixado calado', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        process.env.CADASTRO_POPS_NOSSOS = '2';
        try {
            const r = await importar(db, { gravar: true, agoraISO: AGORA });
            assert.strictEqual(db._doc('cad_contratos', '200').autoridade_registro, 'nosso', 'adotado');
            assert.strictEqual(db._doc('cad_contratos', '100').autoridade_registro, 'nosso', 'nao rebaixa');
            assert.ok(r.divergencias.some((d) => d.contrato_id === '100' && d.campo === 'autoridade_registro' && d.sgp === 'sgp'));
        } finally { delete process.env.CADASTRO_POPS_NOSSOS; }
    });

    test('revisao #74 item 10: campos que nao vem do SGP sobrevivem a atualizacao (merge)', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('cad_contratos').doc('200').set({ ponte_sgp: { estado: 'confirmado' }, efeitos_cancelamento: { efi_pendente: true } }, { merge: true });
        await db.collection('cad_servicos').doc('600').set({ nas_id: 'nas-3', anotacao_painel: 'x' }, { merge: true });
        await db.collection('sgp_contratos').doc('200').set({ id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Ativo', data_status: '2026-12-06' });
        const c20 = db._doc('sgp_clientes', '20');
        await db.collection('sgp_clientes').doc('20').set({ ...c20, contratos: [{ ...c20.contratos[0], status: 'Ativo', servicos: [{ id: 600, login: 'beto.novo', plano: { id: 2 } }] }] });
        await importar(db, { gravar: true, agoraISO: AGORA });
        const c = db._doc('cad_contratos', '200');
        assert.strictEqual(c.status, 'ativo');
        assert.deepStrictEqual(c.ponte_sgp, { estado: 'confirmado' });
        assert.deepStrictEqual(c.efeitos_cancelamento, { efi_pendente: true });
        const sv = db._doc('cad_servicos', '600');
        assert.deepStrictEqual([sv.login, sv.nas_id, sv.anotacao_painel], ['beto.novo', 'nas-3', 'x']);
    });

    test('revisao #74 item 8: mudanca do painel mais nova que a copia nao e desfeita; conflito no meio = replaneja', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        // Painel suspendeu (pela ponte) depois do data_status da copia.
        await db.collection('cad_contratos').doc('200').set({ status: 'inativo', status_origem: 'painel', status_desde: '2026-12-06T18:00:00.000Z', versao: 5 }, { merge: true });
        let r = await importar(db, { gravar: true, agoraISO: AGORA });
        assert.strictEqual(db._doc('cad_contratos', '200').status, 'inativo');
        assert.ok(r.divergencias.some((d) => d.contrato_id === '200' && d.motivo === 'painel_mais_novo'));

        // Conflito: o painel grava ENTRE o plano e a escrita.
        db = criarFirestoreFalso(copia(), { exigirLimit: true });
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('sgp_contratos').doc('200').set({ id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Ativo', data_status: '2026-12-01' });
        const orig = db.runTransaction.bind(db);
        let mexeu = false;
        db.runTransaction = async (fn) => {
            if (!mexeu) {
                mexeu = true;
                await db.collection('cad_contratos').doc('200').set({ status: 'inativo', status_origem: 'painel', status_desde: '2026-12-06T19:00:00.000Z', versao: 9 }, { merge: true });
            }
            return orig(fn);
        };
        r = await importar(db, { gravar: true, agoraISO: AGORA });
        assert.deepStrictEqual(r.conflitos_replanejados, ['200']);
        assert.deepStrictEqual(r.conflitos_nao_resolvidos, []);
        assert.strictEqual(db._doc('cad_contratos', '200').status, 'inativo', 'a mudanca do painel ficou');
    });

    test('revisao #74 item 11: fidelidade so com inicio/fim/meses/multa', () => {
        const { dadosContrato } = require('../services/cadastro/importar');
        const d = dadosContrato({ status: 'Ativo' }, { fidelidade: { inicio: '2026-01-01', fim: '2027-01-01', meses: 12, multa: 300, token_interno: 'x', obs: 'y' } }, new Map());
        assert.deepStrictEqual(d.fidelidade, { inicio: '2026-01-01', fim: '2027-01-01', meses: 12, multa: 300 });
        assert.strictEqual(dadosContrato({}, { fidelidade: { lixo: 1 } }, new Map()).fidelidade, null);
    });

    test('revisao #74 item 12: ligacao conferida a cada rodada; sumiu = fica marcada em revisao, nao troca calada', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('clientes').doc('c1').set({ nome: 'Ana JME', senha: 'outro.login', cpf: '99999999999', status: 'pago' });
        let r = await importar(db, { gravar: true, agoraISO: AGORA });
        let c = db._doc('cad_contratos', '100');
        assert.strictEqual(c.cobranca_cliente_id, 'c1', 'nao some calada');
        assert.deepStrictEqual(c.cobranca_ligacao_em_revisao, { era: 'c1', agora: null, motivo: 'sem_ligacao' });
        assert.ok(r.divergencias.some((d) => d.campo === 'cobranca_cliente_id' && d.motivo === 'sem_ligacao'));
        assert.strictEqual(db.escritas.porColecao.clientes, 1, 'so a escrita do proprio teste na lista de cobranca');
        // Idempotente com a marca.
        r = await importar(db, { agoraISO: AGORA });
        assert.strictEqual(r.escritas_planejadas, 0);
        // Voltou a casar: a marca sai.
        await db.collection('clientes').doc('c1').set({ nome: 'Ana JME', senha: 'ana.jme', cpf: '11122233344', status: 'pago' });
        await importar(db, { gravar: true, agoraISO: AGORA });
        c = db._doc('cad_contratos', '100');
        assert.strictEqual(c.cobranca_ligacao_em_revisao, null);
        assert.strictEqual(c.cobranca_cliente_id, 'c1');
    });

    test('revisao 2 item 7: datas em Brasilia (formato real do SGP, ISO com fuso, DD/MM/AAAA); empate = SGP vence', () => {
        assert.strictEqual(M.momentoBrt('2026-12-06 14:32:00'), '2026-12-06 14:32:00');
        assert.strictEqual(M.momentoBrt('2026-12-07T01:30:00.000Z'), '2026-12-06 22:30:00');
        assert.strictEqual(M.momentoBrt('06/12/2026'), '2026-12-06');
        assert.strictEqual(M.momentoBrt('6/12/2026 09:05'), '2026-12-06 09:05:00');
        assert.strictEqual(M.momentoBrt('lixo'), null);
        // Painel 22:30 BRT (01:30Z do dia 7) contra SGP dia 6 23:00: o SGP e mais novo.
        assert.strictEqual(M.painelMaisNovo('2026-12-07T01:30:00.000Z', '2026-12-06 23:00:00'), false);
        assert.strictEqual(M.painelMaisNovo('2026-12-07T02:30:00.000Z', '2026-12-06 23:00:00'), true);
        assert.strictEqual(M.painelMaisNovo('2026-12-06T13:00:00.000Z', '2026-12-06 10:00:00'), false, 'empate exato = SGP');
        assert.strictEqual(M.painelMaisNovo('2026-12-06T18:00:00.000Z', '06/12/2026'), false, 'so o dia, mesmo dia = SGP');
        assert.strictEqual(M.painelMaisNovo('2026-12-07T18:00:00.000Z', '06/12/2026'), true);
    });

    test('revisao 2 item 7: painel na frente vira marca divergencia_painel no contrato do socio; sai quando o SGP alcanca', async () => {
        await importar(db, { gravar: true, agoraISO: AGORA });
        await db.collection('cad_contratos').doc('200').set({ status: 'inativo', status_origem: 'painel', status_desde: '2026-12-06T18:00:00.000Z', versao: 5 }, { merge: true });
        await importar(db, { gravar: true, agoraISO: AGORA });
        assert.deepStrictEqual(db._doc('cad_contratos', '200').divergencia_painel, { painel: 'inativo', sgp: 'suspenso', sgp_desde: '2026-11-30' });
        const r = await importar(db, { agoraISO: AGORA });
        assert.strictEqual(r.escritas_planejadas, 0, 'idempotente com a marca');
        // O SGP muda depois do painel: o SGP vence e a marca sai.
        await db.collection('sgp_contratos').doc('200').set({ id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Ativo', data_status: '2026-12-07 09:00:00' });
        await importar(db, { gravar: true, agoraISO: AGORA });
        const c = db._doc('cad_contratos', '200');
        assert.deepStrictEqual([c.status, c.divergencia_painel, c.status_origem], ['ativo', null, 'sgp']);
    });

    test('POPs com registro nosso vem da env (padrao 1 = JME-PE)', () => {
        assert.strictEqual(M.autoridadeRegistro(1), 'nosso');
        assert.strictEqual(M.autoridadeRegistro('2'), 'sgp');
        process.env.CADASTRO_POPS_NOSSOS = '1,2';
        try { assert.strictEqual(M.autoridadeRegistro('2'), 'nosso'); } finally { delete process.env.CADASTRO_POPS_NOSSOS; }
        assert.strictEqual(M.autoridadeRegistro(null), 'sgp');
    });
});
