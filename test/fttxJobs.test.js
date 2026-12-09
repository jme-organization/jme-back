// test/fttxJobs.test.js
//
// A fila que desautoriza ONU. Tudo aqui derruba cliente de verdade, e o que se
// prova sao as regras que nasceram do comportamento do SGP:
//
//   - ele responde 404 DEPOIS de desautorizar e so normaliza em ~5 min, entao
//     quem diz se funcionou e a lista de ONU, nunca o codigo HTTP;
//   - e o comando nunca e reenviado, porque um erro pode ser um sucesso que o
//     SGP ainda nao digeriu.
'use strict';

// Tempos curtos ANTES de carregar o servico: senao cada job ficaria ate 5
// minutos tentando confirmar, e a suite inteira travaria esperando.
process.env.FTTX_CONFIRMAR_ATE_MS = process.env.FTTX_CONFIRMAR_ATE_MS || '600';
process.env.FTTX_CONFIRMAR_CADA_MS = process.env.FTTX_CONFIRMAR_CADA_MS || '50';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

const fttx = require('../services/fttxService');
const fttxJobs = require('../services/fttxJobs');

// Uma OLT de mentira: guarda quantas vezes cada comando foi mandado e deixa o
// teste decidir quando a ONU "some" da lista.
function montarSgpFalso({ some = true, http = { _httpErro: 404 } } = {}) {
    const estado = { enviados: [], sumiu: false, leiturasFrescas: 0 };

    fttx.escritaHabilitada = () => true;

    fttx.acharOnu = async (id, phy) => {
        if (estado.sumiu) return { erro: 'nao_encontrada' };
        if (String(phy).toUpperCase() !== 'AAAABBBB1234') return { erro: 'serial_divergente' };
        return { onu: { id, phy_addr: 'AAAABBBB1234', slot: 7, pon: 0, login: 'fulano' } };
    };

    fttx.chamarFttx = async (caminho, opcoes) => {
        estado.enviados.push({ caminho, metodo: opcoes?.metodo });
        if (some) estado.sumiu = true;      // o comando funcionou de verdade
        return http;                        // ...mas o SGP responde 404 mesmo assim
    };

    fttx.listarOnus = async ({ fresco } = {}) => {
        if (fresco) estado.leiturasFrescas++;
        return { onus: estado.sumiu ? [] : [{ id: 661, phy_addr: 'AAAABBBB1234' }], doCache: !fresco };
    };

    return estado;
}

const ate = async (cond, ms = 4000) => {
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
        if (await cond()) return true;
        await new Promise(r => setTimeout(r, 25));
    }
    return false;
};

beforeEach(() => { fttxJobs.usarDb(null); fttxJobs.usarSse(null); });

test('404 depois de desautorizar nao conta como falha: quem prova e a lista', async () => {
    const sgp = montarSgpFalso({ some: true, http: { _httpErro: 404 } });

    const { job } = await fttxJobs.enfileirar({
        comando: 'desautorizar', onuId: 661, phyAddr: 'AAAABBBB1234', chave: 'k1',
    });
    assert.strictEqual(job.estado, 'aceito');

    const chegou = await ate(async () => (await fttxJobs.consultar(job.id))?.estado === 'confirmado', 5000);
    assert.ok(chegou, 'o job devia ter confirmado pela lista, mesmo com o SGP respondendo 404');
    assert.strictEqual(sgp.enviados.length, 1, 'o comando foi mandado mais de uma vez');
    assert.ok(sgp.leiturasFrescas > 0, 'a confirmacao tem que usar leitura FRESCA, nao a copia de 60s');
});

test('ONU que nao esta mais la termina como ja_ausente, nao como sucesso', async () => {
    const sgp = montarSgpFalso();
    sgp.sumiu = true;

    const { job } = await fttxJobs.enfileirar({
        comando: 'desautorizar', onuId: 661, phyAddr: 'AAAABBBB1234', chave: 'k2',
    });

    assert.strictEqual(job.estado, 'ja_ausente');
    assert.strictEqual(sgp.enviados.length, 0, 'nao se manda comando pra ONU que ja sumiu');
});

test('mesma chave de idempotencia nao vira dois comandos', async () => {
    const sgp = montarSgpFalso();

    const a = await fttxJobs.enfileirar({ comando: 'resetar', onuId: 662, phyAddr: 'AAAABBBB1234', chave: 'clique-unico' });
    const b = await fttxJobs.enfileirar({ comando: 'resetar', onuId: 662, phyAddr: 'AAAABBBB1234', chave: 'clique-unico' });

    assert.strictEqual(a.job.id, b.job.id);
    assert.ok(b.reaproveitado);
    await ate(async () => (await fttxJobs.consultar(a.job.id))?.estado !== 'aceito');
    assert.strictEqual(sgp.enviados.length, 1, 'duplo clique mandou dois comandos');
});

test('chave de idempotencia e por pessoa: a mesma chave de outro usuario nao devolve o job dele', async () => {
    montarSgpFalso({ some: false });
    const a = await fttxJobs.enfileirar({ comando: 'resetar', onuId: 664, phyAddr: 'AAAABBBB1234', chave: 'mesma', usuario_id: 'ana' });
    const b = await fttxJobs.enfileirar({ comando: 'resetar', onuId: 665, phyAddr: 'AAAABBBB1234', chave: 'mesma', usuario_id: 'bia' });
    assert.ok(a.job && b.job);
    assert.notStrictEqual(a.job.id, b.job.id);
    assert.ok(!b.reaproveitado);
    const a2 = await fttxJobs.enfileirar({ comando: 'resetar', onuId: 664, phyAddr: 'AAAABBBB1234', chave: 'mesma', usuario_id: 'ana' });
    assert.strictEqual(a2.job.id, a.job.id, 'a propria pessoa reaproveita');
    const c = await fttxJobs.autorizar({ serial: 'X1', slot: 1, pon: 1, chave: 'mesma', usuario_id: 'caio' });
    assert.ok(!c.reaproveitado, 'autorizar tambem');
});

test('serial que nao bate recusa antes de mandar qualquer coisa', async () => {
    const sgp = montarSgpFalso();

    const r = await fttxJobs.enfileirar({
        comando: 'desautorizar', onuId: 661, phyAddr: 'OUTROSERIAL', chave: 'k3',
    });

    assert.strictEqual(r.erro, 'serial_divergente');
    assert.strictEqual(sgp.enviados.length, 0);
});

test('escrita desligada recusa sem tocar no SGP', async () => {
    const sgp = montarSgpFalso();
    fttx.escritaHabilitada = () => false;

    const r = await fttxJobs.enfileirar({ comando: 'desautorizar', onuId: 661, phyAddr: 'AAAABBBB1234' });

    assert.strictEqual(r.erro, 'escrita_desligada');
    assert.strictEqual(sgp.enviados.length, 0);
});

test('comando desconhecido nao vira job', async () => {
    montarSgpFalso();
    const r = await fttxJobs.enfileirar({ comando: 'formatar_a_olt', onuId: 661, phyAddr: 'AAAABBBB1234' });
    assert.strictEqual(r.erro, 'comando_invalido');
});

test('job terminado sai da memoria, e a chave de idempotencia sai junto', async () => {
    montarSgpFalso({ some: true });

    const { job } = await fttxJobs.enfileirar({
        comando: 'desautorizar', onuId: 663, phyAddr: 'AAAABBBB1234', chave: 'chave-velha',
    });
    await ate(async () => (await fttxJobs.consultar(job.id))?.estado === 'confirmado', 5000);

    assert.ok(fttxJobs.listar({ limite: 50 }).some(j => j.id === job.id),
        'o job devia estar em memoria antes da poda');

    // Recem-terminado nao sai.
    assert.strictEqual(fttxJobs.podar(), 0);

    // Com o prazo zerado, sai — e o Map de chaves nao pode ficar com o ponteiro
    // orfao, senao ele cresce pra sempre num processo que fica meses de pe.
    assert.ok(fttxJobs.podar({ guardarMs: 0 }) >= 1);
    assert.ok(!fttxJobs.listar({ limite: 50 }).some(j => j.id === job.id),
        'o job devia ter saido da memoria');

    // E a mesma chave, agora sem job, gera um job NOVO em vez de devolver o
    // fantasma do anterior. (OLT de novo com ONU: o deauth acima "sumiu" com a
    // anterior, e reset em ONU ausente e recusado — com razao.)
    montarSgpFalso({ some: false });
    const depois = await fttxJobs.enfileirar({
        comando: 'resetar', onuId: 664, phyAddr: 'AAAABBBB1234', chave: 'chave-velha',
    });
    assert.ok(depois.job, 'deveria ter criado job novo');
    assert.notStrictEqual(depois.job.id, job.id);
    assert.ok(!depois.reaproveitado);
});

test('duplo clique em autorizar nao sobe a mesma ONU duas vezes', async () => {
    // A trava por ONU nao serve aqui: a ONU ainda nao existe, entao onuId e null.
    // Sem trava por SERIAL, dois cliques rapidos autorizam a mesma ONU duas vezes
    // na OLT — e a checagem de "ja esta na lista" nao pega, porque o segundo
    // clique acontece antes de o primeiro terminar.
    const estado = { autorizacoes: 0 };
    fttx.escritaHabilitada = () => true;
    fttx.listarOnus = async () => ({ onus: [], doCache: false });
    fttx.autorizarOnu = async () => { estado.autorizacoes++; await new Promise(r => setTimeout(r, 50)); return { msg: 'ok' }; };

    const pedido = () => fttxJobs.autorizar({
        serial: 'FHTT00001111', slot: 7, pon: 3, modo: 'pppoe',
        descricao: 'Jme - Teste', pppoeLogin: 'teste', pppoeSenha: '123',
    });

    const primeiro = await pedido();
    const segundo = await pedido();

    assert.ok(primeiro.job, 'o primeiro pedido devia virar job');
    assert.strictEqual(segundo.erro, 'ja_em_andamento');
    assert.strictEqual(estado.autorizacoes, 1, 'mandou autorizar mais de uma vez para o mesmo serial');
});

test('autorizar recusa ONU que ja esta na OLT', async () => {
    fttx.escritaHabilitada = () => true;
    fttx.listarOnus = async () => ({ onus: [{ id: 9, phy_addr: 'FHTT00002222' }], doCache: false });
    let mandou = false;
    fttx.autorizarOnu = async () => { mandou = true; return { msg: 'ok' }; };

    const r = await fttxJobs.autorizar({ serial: 'fhtt00002222', slot: 7, pon: 1, modo: 'pppoe', descricao: 'x' });

    assert.strictEqual(r.erro, 'ja_autorizada');
    assert.strictEqual(mandou, false, 'nao se manda autorizar por cima de ONU que ja existe');
});
