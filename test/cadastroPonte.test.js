// test/cadastroPonte.test.js — ponte minima de status com o SGP, divergencias e
// "Aplicar no SGP" (fatia A1)
//
// Ponte: LE ANTES (SGP diferente do que a tela via = para sem enviar), envia UMA
// vez, LE DEPOIS; confirmado atualiza a copia e o contrato; nunca reenvia.
// Rotas do SGP: so ura/clientes (leitura) e ura/contrato/status/edit; nenhum
// arquivo do cadastro cita rota que cria boleto ou mexe em cadastro do SGP.
'use strict';

const consoleOriginal = { log: console.log, error: console.error, warn: console.warn };
console.log = () => {};
console.error = () => {};
console.warn = () => {};
process.on('exit', () => Object.assign(console, consoleOriginal));

process.env.REDE_CONFIRMAR_ATE_MS = '300';
process.env.REDE_CONFIRMAR_CADA_MS = '15';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const sgp = require('../services/sgpService');
const sgpRede = require('../services/sgpRede');
const redeJobs = require('../services/redeJobs');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const { criarFirestoreTx } = require('./helpers/firestoreTx');
const divergencias = require('../services/cadastro/divergencias');
const aplicarSgp = require('../services/cadastro/aplicarSgp');
const { criarCadastro } = require('../services/cadastro/contratos');

const ate = async (cond, ms = 3000) => {
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 10));
    }
    return false;
};
const terminou = (id) => ate(async () => redeJobs.TERMINAIS.includes((await redeJobs.consultar(id))?.estado));

let originais;
function sgpFalso({ antes = 'Ativo', depois = 'Suspenso', http = 200, lerFalha = false } = {}) {
    const e = { envios: [], leituras: 0 };
    sgpRede.statusContratoAoVivo = async () => {
        e.leituras++;
        if (lerFalha) return { erro: 'sgp_indisponivel' };
        const { statusDoSgp } = require('../services/cadastro/modelo');
        const texto = e.envios.length ? depois : antes;
        return { status: statusDoSgp(texto), texto };
    };
    sgpRede.editarStatusContrato = async (id, codigo) => { e.envios.push({ id, codigo }); return { http, texto: null }; };
    return e;
}

let db;
beforeEach(() => {
    if (!originais) originais = { ...sgpRede };
    Object.assign(sgpRede, originais);
    db = criarFirestoreFalso({ cad_contratos: { 100: { status: 'suspenso', versao: 4 } }, sgp_contratos: { 100: { id_contrato: 100, status: 'Ativo' } } });
    redeJobs.usarDb(db);
    redeJobs.usarSse(null);
});

describe('ponte de status (redeJobs.statusSgp)', () => {
    test('le antes, envia UMA vez o codigo 4, confirma lendo depois, atualiza a copia e o contrato', async () => {
        const e = sgpFalso();
        const { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p1', usuario_id: 'dono' });
        assert.ok(await terminou(job.id));
        assert.ok(await ate(async () => db._doc('cad_contratos', '100').ponte_sgp));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado');
        assert.deepStrictEqual(e.envios, [{ id: '100', codigo: 4 }]);
        assert.strictEqual(db._doc('sgp_contratos', '100').status, 'Suspenso', 'copia nao espera as 03:30');
        assert.strictEqual(db._doc('cad_contratos', '100').ponte_sgp.estado, 'confirmado');
    });

    test('SGP diferente do que a tela mostrava = recusado, nada enviado', async () => {
        const e = sgpFalso({ antes: 'Cancelado' });
        const { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p2', usuario_id: 'dono' });
        assert.ok(await terminou(job.id));
        assert.ok(await ate(async () => db._doc('cad_contratos', '100').ponte_sgp));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'recusado');
        assert.match(fim.mensagem, /Nada foi enviado/);
        assert.deepStrictEqual(e.envios, []);
        assert.strictEqual(db._doc('cad_contratos', '100').ponte_sgp.estado, 'recusado');
    });

    test('SGP ja no status pedido = confirmado sem enviar; leitura falhou = erro sem enviar', async () => {
        let e = sgpFalso({ antes: 'Suspenso' });
        let { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p3', usuario_id: 'dono' });
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'confirmado');
        assert.deepStrictEqual(e.envios, []);
        e = sgpFalso({ lerFalha: true });
        ({ job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p4', usuario_id: 'dono' }));
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'erro');
        assert.deepStrictEqual(e.envios, []);
    });

    test('SGP nao muda = nao_confirmado; 404 = erro; NUNCA reenvia', async () => {
        let e = sgpFalso({ depois: 'Ativo' });
        let { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p5', usuario_id: 'dono' });
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'nao_confirmado');
        assert.strictEqual(e.envios.length, 1);
        assert.ok(e.leituras > 2, 'leu varias vezes, enviou uma');
        e = sgpFalso({ http: 404 });
        ({ job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'p6', usuario_id: 'dono' }));
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'erro');
        assert.strictEqual(e.envios.length, 1);
    });

    test('revisao #74 item 3: ponte terminou sem o SGP mudar (recusado/erro/nao_confirmado) = Aplicar no SGP aberto', async () => {
        for (const [cenario, chave] of [[{ antes: 'Cancelado' }, 'a3-1'], [{ lerFalha: true }, 'a3-2'], [{ depois: 'Ativo' }, 'a3-3']]) {
            db = criarFirestoreFalso({ cad_contratos: { 100: { status: 'suspenso', versao: 4 } } });
            redeJobs.usarDb(db);
            sgpFalso(cenario);
            const { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', pop: '1', chave, usuario_id: 'dono' });
            assert.ok(await terminou(job.id));
            // A marcacao vem logo depois do estado terminal.
            assert.ok(await ate(async () => db._doc('pendencias_sgp', '100-status')), JSON.stringify(cenario));
            const item = db._doc('pendencias_sgp', '100-status');
            assert.deepStrictEqual([item.estado, item.campos.status, item.pop_id], ['aberta', 'suspenso', '1']);
        }
        // Revisao 2, item 9: o cadastro ja mudou de novo (nao quer mais 'suspenso') = nada aberto.
        db = criarFirestoreFalso({ cad_contratos: { 100: { status: 'ativo', versao: 6 } } });
        redeJobs.usarDb(db);
        sgpFalso({ antes: 'Cancelado' });
        const velho = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'a3-velho', usuario_id: 'dono' });
        assert.ok(await terminou(velho.job.id));
        assert.ok(await ate(async () => db._doc('cad_contratos', '100').ponte_sgp));
        await new Promise((ok) => setTimeout(ok, 20));
        assert.strictEqual(db._doc('pendencias_sgp', '100-status'), undefined);
        // Confirmado nao abre nada.
        db = criarFirestoreFalso({ cad_contratos: { 100: { status: 'suspenso', versao: 4 } } });
        redeJobs.usarDb(db);
        sgpFalso();
        const { job } = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'a3-4', usuario_id: 'dono' });
        assert.ok(await terminou(job.id));
        assert.ok(await ate(async () => db._doc('cad_contratos', '100').ponte_sgp));
        assert.strictEqual(db._doc('pendencias_sgp', '100-status'), undefined);
    });

    test('boot: status_sgp que ficou no ar vira indeterminado E Aplicar no SGP', async () => {
        db = criarFirestoreFalso({
            log_rede: { j1: { tipo: 'status_sgp', estado: 'enviado', contratoId: '100', resultado: { de: 'ativo', para: 'cancelado' } } },
            cad_contratos: { 100: { status: 'cancelado', versao: 2 } },
        });
        redeJobs.usarDb(db);
        assert.strictEqual(await redeJobs.fecharPendentesDoBootAnterior(), 1);
        assert.strictEqual(db._doc('pendencias_sgp', '100-status').campos.status, 'cancelado');
    });

    test('duplo clique: mesma chave = mesmo job; job em andamento no contrato = ja_em_andamento', async () => {
        sgpFalso();
        const a = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'dup', usuario_id: 'dono' });
        const b = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'dup', usuario_id: 'dono' });
        assert.strictEqual(b.job.id, a.job.id);
        assert.strictEqual(b.reaproveitado, true);
        const c = await redeJobs.statusSgp({ contratoId: '100', de: 'ativo', para: 'suspenso', chave: 'outra', usuario_id: 'ana' });
        assert.strictEqual(c.erro, 'ja_em_andamento');
        assert.ok(await terminou(a.job.id));
    });
});

describe('rotas do SGP que a ponte usa', () => {
    test('sgpRede: leitura por ura/clientes e escrita SO em ura/contrato/status/edit, com contrato numerico', async () => {
        const chamadas = [];
        const chamarOriginal = sgp.chamar;
        const ativoOriginal = sgp.sgpAtivo;
        sgp.sgpAtivo = () => true;
        sgp.chamar = async (caminho, corpo) => {
            chamadas.push({ caminho, corpo });
            if (caminho === '/api/ura/clientes/') return { clientes: [{ contratos: [{ id: 100, status: 'Suspenso' }] }] };
            return { _status: 200, msg: 'ok' };
        };
        try {
            assert.deepStrictEqual(await originais.statusContratoAoVivo('100'), { status: 'suspenso', texto: 'Suspenso', motivo: null });
            assert.deepStrictEqual(await originais.statusContratoAoVivo('999'), { erro: 'contrato_nao_encontrado' });
            await originais.editarStatusContrato('100', 1);
            assert.deepStrictEqual(await originais.editarStatusContrato('../x', 1), { http: null, texto: null, erro: 'pedido_invalido' });
            assert.deepStrictEqual(await originais.editarStatusContrato('100', 9), { http: null, texto: null, erro: 'pedido_invalido' });
        } finally { sgp.chamar = chamarOriginal; sgp.sgpAtivo = ativoOriginal; }
        assert.deepStrictEqual(chamadas.at(-1), { caminho: '/api/ura/contrato/status/edit/', corpo: { contrato: 100, status: 1 } });
        assert.ok(chamadas.every((c) => ['/api/ura/clientes/', '/api/ura/contrato/status/edit/'].includes(c.caminho)));
    });

    test('nenhum arquivo do cadastro cita rota do SGP que cria boleto ou mexe em cadastro', () => {
        const arquivos = [
            ...fs.readdirSync(path.join(__dirname, '..', 'services', 'cadastro')).map((f) => path.join('services', 'cadastro', f)),
            path.join('routes', 'cadastro.js'), path.join('scripts', 'importarCadastro.js'),
        ];
        const proibidas = /mensalidade|titulo\/avulso|acordopagamento|liberacaopromessa|precadastro|crm\/cliente|banco\/titulo|carne\/add/i;
        for (const a of arquivos) {
            const texto = fs.readFileSync(path.join(__dirname, '..', a), 'utf8');
            assert.ok(!proibidas.test(texto), `${a} cita rota proibida do SGP`);
        }
    });
});

describe('divergencias e Aplicar no SGP', () => {
    const dados = () => ({
        'cad_contratos/100': { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 2, autoridade_registro: 'nosso', sgp_contrato_id: '100', vencimento_dia: 10, plano_sgp_id: '1', origem: 'sgp', cobranca_cliente_id: 'c1' },
        'cad_contratos/101': { cliente_id: '10', pop_id: '1', status: 'suspenso', versao: 1, autoridade_registro: 'nosso', sgp_contrato_id: '101', vencimento_dia: 10, plano_sgp_id: '1', origem: 'sgp' },
        'cad_contratos/200': { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp' },
        'sgp_contratos/100': { id_contrato: 100, id_cliente: 10, pop_id: 1, status: 'Suspenso' },
        'sgp_contratos/101': { id_contrato: 101, id_cliente: 10, pop_id: 1, status: 'Suspenso' },
        'sgp_contratos/200': { id_contrato: 200, id_cliente: 20, pop_id: 2, status: 'Cancelado' },
        'sgp_clientes/10': { id: 10, contratos: [{ id: 100, vencimento: 20, servicos: [{ id: 1, plano: { id: 1 } }] }, { id: 101, vencimento: 10, servicos: [{ id: 2, plano: { id: 1 } }] }] },
        'sgp_planos/1': { id: 1, descricao: 'Cabo', preco: 50 },
        'clientes/c1': { status: 'pendente', dia_vencimento: 10 },
        'pendencias_sgp/101-status': { contrato_id: '101', pop_id: '1', tipo: 'status', campos: { status: 'suspenso' }, estado: 'aberta' },
    });

    test('lista so contratos de registro nosso e NAO escreve (item 7): so aponta o Aplicar no SGP ja cumprido', async () => {
        const tx = criarFirestoreTx(dados());
        const antes = JSON.stringify(tx.caminhos('').map((k) => [k, tx.ler(k)]));
        const r = await divergencias.listar(tx);
        assert.deepStrictEqual(r.itens.map((i) => `${i.contrato_id}:${i.campo}:${i.nosso}->${i.sgp}`).sort(),
            ['100:status:ativo->suspenso', '100:vencimento_dia:10->20']);
        assert.deepStrictEqual(r.aplicar_no_sgp_cumpridos, [{ id: '101-status', contrato_id: '101', pop_id: '1' }]);
        assert.strictEqual(JSON.stringify(tx.caminhos('').map((k) => [k, tx.ler(k)])), antes, 'GET nao grava nada');

        // Fechar e um POST, recortado pelo POP de quem pede.
        assert.deepStrictEqual(await divergencias.fecharCumpridos(tx, { permitido: async (i) => i.pop_id === '2' }), []);
        assert.deepStrictEqual(await divergencias.fecharCumpridos(tx), ['101-status']);
        assert.strictEqual(tx.ler('pendencias_sgp/101-status').estado, 'fechada_auto');
    });

    test('ignorar esconde AQUELE valor; aceitar status passa pela MAQUINA (item 5): historico divergencia + cobranca', async () => {
        const tx = criarFirestoreTx(dados());
        const cad = criarCadastro({ db: tx });
        await divergencias.ignorar(tx, '100', { campo: 'vencimento_dia' }, { id: 'dono' });
        let r = await divergencias.listar(tx);
        assert.deepStrictEqual(r.itens.map((i) => i.campo), ['status']);

        // Revisao do PR #76, item 13: valor visto diferente do da copia = 409 valor_mudou.
        await assert.rejects(divergencias.aceitar(tx, cad, '100', { campo: 'status', versao: 2, valor: 'ativo' }, { id: 'dono' }), (e) => e.status === 409 && e.corpo.codigo === 'valor_mudou' && e.corpo.atual === 'suspenso');
        await assert.rejects(divergencias.aceitar(tx, cad, '100', { campo: 'status', versao: 2 }, { id: 'dono' }), (e) => e.status === 400 && e.corpo.codigo === 'valor_obrigatorio');
        const ac = await divergencias.aceitar(tx, cad, '100', { campo: 'status', versao: 2, valor: 'suspenso' }, { id: 'dono' });
        assert.strictEqual(ac.valor, 'suspenso');
        assert.strictEqual(tx.ler('cad_contratos/100').status, 'suspenso');
        const h = tx.caminhos('cad_contratos/100/status_hist/').map((k) => tx.ler(k));
        assert.strictEqual(h[0].modo, 'divergencia');
        assert.strictEqual(tx.ler('clientes/c1').status, 'bloqueado');
        r = await divergencias.listar(tx);
        assert.deepStrictEqual(r.itens, []);
        await assert.rejects(divergencias.aceitar(tx, cad, '100', { campo: 'status', versao: 3, valor: 'suspenso' }, {}), (e) => e.corpo.codigo === 'sem_mudanca');
    });

    test('aceitar status: sai de cancelado nunca; cancelado do SGP = usar_cancelamento (PR #76 item 14); contrato do socio recusa', async () => {
        const d = dados();
        d['cad_contratos/100'] = { ...d['cad_contratos/100'], status: 'cancelado' };
        d['sgp_contratos/100'] = { ...d['sgp_contratos/100'], status: 'Ativo' };
        d['cad_contratos/101'] = { ...d['cad_contratos/101'], status: 'ativo' };
        d['sgp_contratos/101'] = { ...d['sgp_contratos/101'], status: 'Cancelado' };
        const tx = criarFirestoreTx(d);
        const cad = criarCadastro({ db: tx });
        await assert.rejects(divergencias.aceitar(tx, cad, '100', { campo: 'status', versao: 2, valor: 'ativo' }, {}), (e) => e.corpo.codigo === 'transicao_invalida');
        await assert.rejects(divergencias.aceitar(tx, cad, '101', { campo: 'status', versao: 1, valor: 'cancelado' }, {}), (e) => e.status === 409 && e.corpo.codigo === 'usar_cancelamento');
        assert.strictEqual(tx.ler('cad_contratos/101').status, 'ativo', 'nada aplicado');
        await assert.rejects(divergencias.aceitar(tx, cad, '200', { campo: 'status', versao: 1, valor: 'cancelado' }, {}), (e) => e.corpo.codigo === 'registro_do_sgp');
        await assert.rejects(divergencias.ignorar(tx, '200', { campo: 'status' }, {}), (e) => e.corpo.codigo === 'registro_do_sgp');
    });

    test('revisao 2 item 6: ligacao em revisao de contrato do SOCIO aparece e se resolve; com Efi pendente, recusa', async () => {
        const d = dados();
        d['cad_contratos/200'] = { ...d['cad_contratos/200'], cobranca_cliente_id: 'c7', cobranca_ligacao_em_revisao: { era: 'c7', agora: 'c8', motivo: 'outro_cliente' } };
        d['cad_contratos/101'] = { ...d['cad_contratos/101'], cobranca_cliente_id: 'c9', cobranca_ligacao_em_revisao: { era: 'c9', agora: null, motivo: 'sem_ligacao' }, efeitos_cancelamento: { efi_pendente: true, cobranca_cliente_id: 'c9' } };
        const tx = criarFirestoreTx(d);
        const r = await divergencias.listar(tx);
        assert.ok(r.itens.some((i) => i.contrato_id === '200' && i.campo === 'cobranca_cliente_id' && i.sgp === 'c8'));
        await assert.rejects(divergencias.aceitar(tx, null, '200', { campo: 'cobranca_cliente_id', versao: 1, valor: 'c9' }, {}), (e) => e.corpo.codigo === 'valor_mudou' && e.corpo.atual === 'c8');
        const ac = await divergencias.aceitar(tx, null, '200', { campo: 'cobranca_cliente_id', versao: 1, valor: 'c8' }, {});
        assert.strictEqual(ac.valor, 'c8');
        await assert.rejects(divergencias.aceitar(tx, null, '101', { campo: 'cobranca_cliente_id', versao: 1, valor: null }, {}), (e) => e.corpo.codigo === 'efi_pendente');
    });

    test('revisao 2 item 7: painel na frente da copia em contrato do SOCIO aparece; aceitar (SGP) ou ignorar (painel)', async () => {
        const d = dados();
        d['cad_contratos/200'] = { ...d['cad_contratos/200'], status: 'suspenso', status_origem: 'painel', divergencia_painel: { painel: 'suspenso', sgp: 'cancelado', sgp_desde: '2026-12-01 10:00:00' } };
        let tx = criarFirestoreTx(d);
        let r = await divergencias.listar(tx);
        assert.ok(r.itens.some((i) => i.contrato_id === '200' && i.campo === 'status' && i.motivo === 'painel_mais_novo' && i.sgp === 'cancelado'));
        await divergencias.ignorar(tx, '200', { campo: 'status' }, {});
        r = await divergencias.listar(tx);
        assert.ok(!r.itens.some((i) => i.contrato_id === '200'));

        tx = criarFirestoreTx(d);
        const cad = criarCadastro({ db: tx });
        await assert.rejects(divergencias.aceitar(tx, cad, '200', { campo: 'status', versao: 1, valor: 'cancelado' }, {}), (e) => e.corpo.codigo === 'usar_cancelamento');
        // SGP mostrando ativo (nao cancelado): aceitar passa pela maquina e limpa a marca.
        const d2 = dados();
        d2['cad_contratos/200'] = { ...d2['cad_contratos/200'], status: 'suspenso', status_origem: 'painel', divergencia_painel: { painel: 'suspenso', sgp: 'ativo', sgp_desde: '2026-12-01 10:00:00' } };
        d2['sgp_contratos/200'] = { ...d2['sgp_contratos/200'], status: 'Ativo' };
        tx = criarFirestoreTx(d2);
        const ok = await divergencias.aceitar(tx, criarCadastro({ db: tx }), '200', { campo: 'status', versao: 1, valor: 'ativo', motivo_id: 'pagamento_confirmado' }, {});
        assert.strictEqual(ok.valor, 'ativo');
        assert.strictEqual(tx.ler('cad_contratos/200').divergencia_painel, null);
    });

    test('ligacao em revisao aparece como divergencia e se resolve aceitando (item 12)', async () => {
        const d = dados();
        d['cad_contratos/101'] = { ...d['cad_contratos/101'], cobranca_cliente_id: 'c9', cobranca_ligacao_em_revisao: { era: 'c9', agora: null, motivo: 'sem_ligacao' } };
        const tx = criarFirestoreTx(d);
        const r = await divergencias.listar(tx);
        assert.ok(r.itens.some((i) => i.contrato_id === '101' && i.campo === 'cobranca_cliente_id' && i.motivo === 'sem_ligacao'));
        const ac = await divergencias.aceitar(tx, null, '101', { campo: 'cobranca_cliente_id', versao: 1, valor: null }, {});
        assert.strictEqual(ac.valor, null);
        const c = tx.ler('cad_contratos/101');
        assert.deepStrictEqual([c.cobranca_cliente_id, c.cobranca_ligacao_em_revisao, c.cobrado_pelo_painel], [null, null, false]);
    });

    test('aceitar campo simples exige versao atual', async () => {
        const tx = criarFirestoreTx(dados());
        await assert.rejects(divergencias.aceitar(tx, null, '100', { campo: 'vencimento_dia', versao: 1, valor: 20 }, {}), (e) => e.corpo.codigo === 'versao');
        await assert.rejects(divergencias.aceitar(tx, null, '100', { campo: 'vencimento_dia', versao: 2, valor: 30 }, {}), (e) => e.corpo.codigo === 'valor_mudou');
        const r = await divergencias.aceitar(tx, null, '100', { campo: 'vencimento_dia', versao: 2, valor: 20 }, {});
        assert.strictEqual(r.valor, 20);
        assert.strictEqual(r.versao, 3);
        assert.strictEqual(tx.ler('cad_contratos/100').vencimento_dia, 20);
    });

    test('Aplicar no SGP: um item aberto por contrato+tipo (vale o ultimo); concluir uma vez so', async () => {
        const tx = criarFirestoreTx({});
        const id = await aplicarSgp.abrir(tx, { contrato_id: '100', tipo: 'status', campos: { status: 'suspenso' }, descricao: 'a' });
        const id2 = await aplicarSgp.abrir(tx, { contrato_id: '100', tipo: 'status', campos: { status: 'ativo' }, descricao: 'b' });
        assert.strictEqual(id, id2);
        assert.deepStrictEqual(tx.ler(`pendencias_sgp/${id}`).campos, { status: 'ativo' });
        assert.strictEqual((await aplicarSgp.listar(tx)).length, 1);
        const c = await aplicarSgp.concluir(tx, id, { estado: 'feita', nota: 'feito no SGP', ator: { nome: 'Dono' } });
        assert.strictEqual(c.item.estado, 'feita');
        assert.strictEqual((await aplicarSgp.concluir(tx, id)).erro, 'ja_concluida');
        assert.strictEqual((await aplicarSgp.concluir(tx, 'nao-tem')).erro, 'nao_encontrado');
        await assert.rejects(aplicarSgp.abrir(tx, { contrato_id: '1', tipo: 'xx', campos: {} }));
    });
});
