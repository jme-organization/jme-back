// test/redeJobs.test.js — fila de derrubar sessao e trocar MAC (fase D)
//
// O que se prova (plano acoes-do-tecnico, "Como se prova que ficou pronto"):
//   - quem decide e a leitura de volta, nunca o codigo HTTP;
//   - o comando NUNCA e reenviado (nem com timeout depois do envio);
//   - boot fecha o que ficou aceito/enviado como `indeterminado`;
//   - idempotencia por pessoa (`${usuario_id}|${chave}`).
'use strict';

// Log dos servicos (com emoji) no stdout do processo de teste pode corromper o
// canal do node --test no Windows ("Unable to deserialize cloned data"): silencia.
const consoleOriginal = { log: console.log, error: console.error, warn: console.warn };
console.log = () => {};
console.error = () => {};
console.warn = () => {};
process.on('exit', () => Object.assign(console, consoleOriginal));

process.env.REDE_CONFIRMAR_ATE_MS = '400';
process.env.REDE_CONFIRMAR_CADA_MS = '20';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');

const sgpRede = require('../services/sgpRede');
const redeJobs = require('../services/redeJobs');
const guarda = require('../services/redeGuarda');
const disjuntor = require('../services/disjuntorRede');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const ate = async (cond, ms = 3000) => {
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 15));
    }
    return false;
};
const terminou = (id) => ate(async () => redeJobs.TERMINAIS.includes((await redeJobs.consultar(id))?.estado));

const ANTIGA = { id: 'acct-1', desde: '2026-12-06 10:00:00', ip: '10.0.0.5', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };
const NOVA = { id: 'acct-2', desde: '2026-12-06 14:32:00', ip: '10.0.0.9', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };

let originais;
function falsoSgp({ depois = [NOVA], respostaDerrubar = { http: 200, texto: 'Servico Desconectado' }, servicos = [] } = {}) {
    const estado = { derrubadas: 0, macs: [], leiturasSessao: 0, leiturasServico: 0 };
    sgpRede.derrubarSessao = async () => { estado.derrubadas++; return respostaDerrubar; };
    sgpRede.sessaoDoLogin = async () => {
        estado.leiturasSessao++;
        const lista = estado.derrubadas ? depois : [ANTIGA];
        return { online: lista.length > 0, sessao: lista[0] || null, sessoes: lista };
    };
    sgpRede.alterarMac = async (id, mac) => { estado.macs.push({ id, mac }); return { http: 200, texto: 'ok' }; };
    sgpRede.servicoAoVivo = async () => {
        estado.leiturasServico++;
        const s = servicos[Math.min(estado.leiturasServico - 1, servicos.length - 1)];
        return s ? { servico: s } : { erro: 'sgp_indisponivel' };
    };
    return estado;
}

let avisos = [];
beforeEach(() => {
    if (!originais) originais = { ...sgpRede };
    Object.assign(sgpRede, originais);
    redeJobs.usarDb(null);
    redeJobs.usarSse(null);
    avisos = [];
    redeJobs.usarAvisar(async (evento, texto) => { avisos.push({ evento, texto }); });
    guarda._reiniciar();
    disjuntor._reiniciar({ avisar: async () => {} });
});
const hashDerrubar = (login) => redeJobs.hashDoPedido('derrubar', { contratoId: '100', login });

describe('derrubar sessao', () => {
    test('sessao antiga sumiu e nova apareceu: confirmado com "reconectou" e IP; um envio so', async () => {
        const sgp = falsoSgp();
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.a', sessaoAntes: ANTIGA, chave: 'k-a', usuario_id: 'ana' });
        assert.strictEqual(job.estado, 'aceito');
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado');
        assert.strictEqual(fim.resultado.reconectou, true);
        assert.match(fim.mensagem, /Reconectou as 14:32, IP 10\.0\.0\.9/);
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('caiu e nao voltou no prazo: confirmado, mas "olhar ONU/roteador"', async () => {
        falsoSgp({ depois: [] });
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.b', sessaoAntes: ANTIGA, chave: 'k-b' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado');
        assert.strictEqual(fim.resultado.reconectou, false);
        assert.match(fim.mensagem, /nao voltou/);
    });

    test('timeout DEPOIS do envio (SGP mudo) nao vira erro nem reenvio: a leitura decide', async () => {
        const sgp = falsoSgp({ respostaDerrubar: { http: null, texto: null } });
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.c', sessaoAntes: ANTIGA, chave: 'k-c' });
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'confirmado');
        assert.strictEqual(sgp.derrubadas, 1, 'nunca reenvia');
    });

    test('a mesma sessao continua la: nao_confirmado, sem reenviar', async () => {
        const sgp = falsoSgp({ depois: [ANTIGA] });
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.d', sessaoAntes: ANTIGA, chave: 'k-d' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'nao_confirmado');
        assert.match(fim.mensagem, /NAO foi reenviado/);
        assert.strictEqual(sgp.derrubadas, 1);
        assert.ok(sgp.leiturasSessao >= 2, 'insistiu na leitura, nao no comando');
    });

    test('idempotencia por pessoa: mesma chave da mesma pessoa = mesmo job; de outra pessoa nao', async () => {
        const sgp = falsoSgp();
        const a = await redeJobs.derrubar({ contratoId: '100', login: 'cli.e', sessaoAntes: ANTIGA, chave: 'clique', usuario_id: 'ana' });
        const b = await redeJobs.derrubar({ contratoId: '100', login: 'cli.e', sessaoAntes: ANTIGA, chave: 'clique', usuario_id: 'ana' });
        assert.strictEqual(a.job.id, b.job.id);
        assert.ok(b.reaproveitado);
        assert.strictEqual((await redeJobs.existentePorChave('ana', 'clique', hashDerrubar('cli.e')))?.job?.id, a.job.id);
        assert.strictEqual(await redeJobs.existentePorChave('bia', 'clique', hashDerrubar('cli.e')), null, 'a chave e da pessoa');
        // Item 10 da revisao: mesma chave, pedido diferente = chave_reutilizada (nunca o job antigo calado).
        assert.deepStrictEqual(await redeJobs.existentePorChave('ana', 'clique', hashDerrubar('cli.outro')), { erro: 'chave_reutilizada' });
        assert.deepStrictEqual(await redeJobs.derrubar({ contratoId: '100', login: 'cli.outro', sessaoAntes: ANTIGA, chave: 'clique', usuario_id: 'ana' }), { erro: 'chave_reutilizada' });
        const c = await redeJobs.derrubar({ contratoId: '100', login: 'cli.e', sessaoAntes: ANTIGA, chave: 'clique', usuario_id: 'bia' });
        assert.strictEqual(c.erro, 'ja_em_andamento', 'outra pessoa no mesmo login enquanto roda');
        await terminou(a.job.id);
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('grava cada transicao em log_rede, sem senha; boot fecha aceito/enviado como indeterminado', async () => {
        const db = criarFirestoreFalso({
            log_rede: {
                velho1: { id: 'velho1', estado: 'enviado', tipo: 'derrubar' },
                velho2: { id: 'velho2', estado: 'aceito', tipo: 'mac' },
                velho3: { id: 'velho3', estado: 'confirmado', tipo: 'mac' },
            },
        });
        redeJobs.usarDb(db);
        assert.strictEqual(await redeJobs.fecharPendentesDoBootAnterior(), 2);
        assert.strictEqual(db._doc('log_rede', 'velho1').estado, 'indeterminado');
        assert.strictEqual(db._doc('log_rede', 'velho2').estado, 'indeterminado');
        assert.strictEqual(db._doc('log_rede', 'velho3').estado, 'confirmado');

        falsoSgp();
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.f', sessaoAntes: ANTIGA, chave: 'k-f', usuario_id: 'ana', usuario_nome: 'Ana', pop: 'JME', motivo: 'cliente sem internet' });
        await terminou(job.id);
        const gravado = db._doc('log_rede', job.id);
        assert.strictEqual(gravado.estado, 'confirmado');
        assert.strictEqual(gravado.usuario_nome, 'Ana');
        assert.strictEqual(gravado.pop, 'JME');
        assert.doesNotMatch(JSON.stringify(gravado), /senha/i);
        // podado da memoria, ainda se consulta pelo Firestore
        assert.ok(redeJobs.podar({ guardarMs: 0 }) >= 1);
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'confirmado');
        assert.strictEqual(await redeJobs.consultar(job.id, { usuario_id: 'outro' }), null, 'POP restrito so ve o seu');
    });
});

describe('confirmacao nao pegajosa e chave persistida (revisao do PR #69)', () => {
    test('sumiu numa leitura e voltou na seguinte: vale a ULTIMA leitura -> nao_confirmado', async () => {
        let n = 0;
        let enviados = 0;
        sgpRede.derrubarSessao = async () => { enviados++; return { http: 200 }; };
        sgpRede.sessaoDoLogin = async () => {
            n++;
            if (n === 1) return { online: false, sessao: null, sessoes: [] };   // leitura isolada sem a sessao
            return { online: true, sessao: ANTIGA, sessoes: [ANTIGA] };
        };
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.ns', sessaoAntes: ANTIGA, chave: 'ns' });
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'nao_confirmado');
        assert.strictEqual(enviados, 1);
    });

    test('RADIUS mudo o tempo todo: nao_confirmado (nunca "caiu")', async () => {
        sgpRede.derrubarSessao = async () => ({ http: 200 });
        sgpRede.sessaoDoLogin = async () => ({ erro: 'sgp_indisponivel' });
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.mudo', sessaoAntes: ANTIGA, chave: 'mudo' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'nao_confirmado');
        assert.match(fim.mensagem, /nao respondeu/);
    });

    test('Firestore fora ao conferir a chave = conferencia_indisponivel (nada criado, nada enviado)', async () => {
        const sgp = falsoSgp();
        redeJobs.usarDb({ collection: () => ({ where: () => ({ limit: () => ({ get: async () => { throw new Error('fora'); } }) }) }) });
        const r = await redeJobs.derrubar({ contratoId: '100', login: 'cli.fs', sessaoAntes: ANTIGA, chave: 'fs', usuario_id: 'ana' });
        assert.deepStrictEqual(r, { erro: 'conferencia_indisponivel' });
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('retry depois de restart: a chave e achada no log_rede (mesmo pedido = mesmo job; outro = chave_reutilizada)', async () => {
        const db = criarFirestoreFalso({});
        redeJobs.usarDb(db);
        const sgp = falsoSgp();
        const { job } = await redeJobs.derrubar({ contratoId: '100', login: 'cli.rs', sessaoAntes: ANTIGA, chave: 'apos-restart', usuario_id: 'ana' });
        assert.ok(await terminou(job.id));
        redeJobs.podar({ guardarMs: 0 });                  // memoria vazia, como depois de um restart
        const de = db._doc('log_rede', job.id);
        assert.strictEqual(de.chave, 'ana|apos-restart');
        assert.ok(de.hash);
        const r = await redeJobs.derrubar({ contratoId: '100', login: 'cli.rs', sessaoAntes: ANTIGA, chave: 'apos-restart', usuario_id: 'ana' });
        assert.strictEqual(r.reaproveitado, true);
        assert.strictEqual(r.job.id, job.id);
        assert.strictEqual(sgp.derrubadas, 1, 'o retry nao rodou de novo');
        const outro = await redeJobs.derrubar({ contratoId: '100', login: 'cli.zz', sessaoAntes: ANTIGA, chave: 'apos-restart', usuario_id: 'ana' });
        assert.strictEqual(outro.erro, 'chave_reutilizada');
    });
});

describe('trocar MAC', () => {
    const ANTES = { id: '555', login: 'cli.m', mac: 'AA:BB:CC:00:00:01', ip: null, grupo: 'fibra', plano: '7', tipo: 'internet' };

    test('troca, rele o servico, derruba uma vez para valer', async () => {
        const sgp = falsoSgp({ servicos: [{ ...ANTES, mac: '02:11:22:33:44:55' }] });
        const { job } = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.m', motivo: 'roteador novo', servicoAntes: ANTES, macNovo: '02:11:22:33:44:55', chave: 'm1', usuario_id: 'ana' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado', fim.mensagem);
        assert.strictEqual(fim.resultado.macAntes, 'AA:BB:CC:00:00:01');
        assert.strictEqual(fim.resultado.macDepois, '02:11:22:33:44:55');
        assert.deepStrictEqual(sgp.macs, [{ id: '555', mac: '02:11:22:33:44:55' }]);
        assert.strictEqual(sgp.derrubadas, 1);
    });

    test('limpar (mac null), sem derrubar depois', async () => {
        const sgp = falsoSgp({ servicos: [{ ...ANTES, mac: '' }] });
        const { job } = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.n', motivo: 'limpar', servicoAntes: ANTES, macNovo: null, derrubarDepois: false, chave: 'm2' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado');
        assert.match(fim.mensagem, /MAC limpo/);
        assert.deepStrictEqual(sgp.macs, [{ id: '555', mac: null }]);
        assert.strictEqual(sgp.derrubadas, 0);
    });

    test('SGP continua com o MAC antigo: nao_confirmado, sem reenviar', async () => {
        const sgp = falsoSgp({ servicos: [ANTES] });
        const { job } = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.o', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:66', chave: 'm3' });
        assert.ok(await terminou(job.id));
        assert.strictEqual((await redeJobs.consultar(job.id)).estado, 'nao_confirmado');
        assert.strictEqual(sgp.macs.length, 1);
        assert.strictEqual(sgp.derrubadas, 0, 'nao derruba se o MAC nao confirmou');
    });

    test('outro campo do servico mudou junto: confirmado_com_alerta e o dono e avisado', async () => {
        falsoSgp({ servicos: [{ ...ANTES, mac: '02:11:22:33:44:77', plano: '9' }] });
        const { job } = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.p', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:77', derrubarDepois: false, chave: 'm4', usuario_nome: 'Ivo', pop: 'JME' });
        assert.ok(await terminou(job.id));
        const fim = await redeJobs.consultar(job.id);
        assert.strictEqual(fim.estado, 'confirmado_com_alerta');
        assert.deepStrictEqual(fim.resultado.outrosCamposMudaram, ['plano']);
        assert.match(fim.mensagem, /ATENCAO/);
        await new Promise((ok) => setImmediate(ok));
        assert.strictEqual(avisos.length, 1);
        assert.strictEqual(avisos[0].evento, 'rede_mac_alerta');
        assert.match(avisos[0].texto, /cli\.p.*plano/);
    });

    test('derrubada depois do MAC: so "derrubada" com 200; senao "enviado, nao conferido"; offline devolve a reserva', async () => {
        const sgp = falsoSgp({ servicos: [{ ...ANTES, mac: '02:11:22:33:44:99' }], respostaDerrubar: { http: 404, texto: null } });
        const a = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.t', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:99', chave: 'm7' });
        assert.ok(await terminou(a.job.id));
        const fim = await redeJobs.consultar(a.job.id);
        assert.match(fim.mensagem, /enviado, nao conferido/);
        assert.doesNotMatch(fim.mensagem, /Sessao derrubada/);
        assert.strictEqual(sgp.derrubadas, 1);

        // Offline: nada enviado -> recarga do login e disjuntor devolvidos.
        sgpRede.sessaoDoLogin = async () => ({ online: false, sessao: null, sessoes: [] });
        const antes = disjuntor.estado().contagem;
        const b = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.u', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:99', chave: 'm8' });
        assert.ok(await terminou(b.job.id));
        assert.match((await redeJobs.consultar(b.job.id)).mensagem, /offline/);
        assert.strictEqual(disjuntor.estado().contagem, antes);
        assert.ok(guarda.cabe('derrubar:login:cli.u', 1, 120000).ok);
    });

    test('derrubada depois do MAC respeita recarga do login, conta no disjuntor e marca a recarga', async () => {
        const sgp = falsoSgp({ servicos: [{ ...ANTES, mac: '02:11:22:33:44:88' }] });
        guarda.marcar('derrubar:login:cli.q');
        const a = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.q', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:88', chave: 'm5' });
        assert.ok(await terminou(a.job.id));
        assert.strictEqual(sgp.derrubadas, 0, 'derrubado ha pouco: nao derruba de novo');
        assert.match((await redeJobs.consultar(a.job.id)).mensagem, /derrubado ha pouco/);

        const antes = disjuntor.estado().contagem;
        const b = await redeJobs.trocarMac({ contratoId: '100', login: 'cli.r', motivo: 'x y z', servicoAntes: ANTES, macNovo: '02:11:22:33:44:88', chave: 'm6' });
        assert.ok(await terminou(b.job.id));
        assert.strictEqual(sgp.derrubadas, 1);
        assert.strictEqual(disjuntor.estado().contagem, antes + 1, 'a derrubada conta no disjuntor');
        assert.strictEqual(guarda.cabe('derrubar:login:cli.r', 1, 120000).ok, false, 'e marca a recarga do login');
    });
});

describe('sgpRede: formatos', () => {
    test('normalizarMac aceita os formatos comuns e recusa lixo, zero, broadcast e multicast', () => {
        assert.strictEqual(sgpRede.normalizarMac('aa-bb-cc-dd-ee-f0'), 'AA:BB:CC:DD:EE:F0');
        assert.strictEqual(sgpRede.normalizarMac('AABB.CCDD.EEF0'), 'AA:BB:CC:DD:EE:F0');
        assert.strictEqual(sgpRede.normalizarMac('aabbccddeef0'), 'AA:BB:CC:DD:EE:F0');
        for (const ruim of ['', 'xyz', '00:00:00:00:00:00', 'FF:FF:FF:FF:FF:FF', '01:00:5E:00:00:01', 'AA:BB:CC:DD:EE', null, 12]) {
            assert.strictEqual(sgpRede.normalizarMac(ruim), null, String(ruim));
        }
    });

    test('mesmaSessao: por id de accounting; sem id, por inicio + NAS', () => {
        assert.ok(sgpRede.mesmaSessao({ id: 'a' }, { id: 'a' }));
        assert.ok(!sgpRede.mesmaSessao({ id: 'a' }, { id: 'b' }));
        assert.ok(sgpRede.mesmaSessao({ desde: 't', nas: 'n' }, { desde: 't', nas: 'n' }));
        assert.ok(!sgpRede.mesmaSessao(null, { id: 'a' }));
    });

    test('sessaoDoLogin e servicoAoVivo leem pelo sgpService e nunca devolvem senha sem pedir', async () => {
        const sgp = require('../services/sgpService');
        const chamarOriginal = sgp.chamar;
        process.env.SGP_APP = process.env.SGP_APP || 'app';
        process.env.SGP_TOKEN = process.env.SGP_TOKEN || 'tok';
        process.env.SGP_URL = process.env.SGP_URL || 'https://provedor-teste.sgp.tsmx.com.br';
        const caminhos = [];
        sgp.chamar = async (caminho, filtros) => {
            caminhos.push([caminho, filtros]);
            if (caminho === '/ws/radius/radacct/list') {
                return [
                    { username: 'Cli.X', acctsessionid: 's1', acctstarttime: '2026-12-06 10:00:00', framedipaddress: '10.0.0.1', callingstationid: 'AA', nasipaddress: 'n1', password: 'nao-sai' },
                    { username: 'cli.x', acctsessionid: 's0', acctstarttime: '2026-12-05 10:00:00', acctstoptime: '2026-12-05 11:00:00' },
                    { username: 'outro', acctsessionid: 's9' },
                ];
            }
            return { clientes: [{ contratos: [{ id: 100, servicos: [{ id: 555, login: 'cli.x', mac: 'aa:bb:cc:00:00:01', senha: 'segredo123' }] }] }] };
        };
        try {
            const s = await originais.sessaoDoLogin('cli.x');
            assert.strictEqual(s.online, true);
            assert.strictEqual(s.sessoes.length, 1, 'so a ativa, so do login');
            assert.deepStrictEqual(Object.keys(s.sessao).sort(), ['desde', 'fim', 'id', 'ip', 'mac', 'nas']);
            const semSenha = await originais.servicoAoVivo('100', 'CLI.X');
            assert.strictEqual(semSenha.servico.id, '555');
            assert.strictEqual(semSenha.servico.mac, 'AA:BB:CC:00:00:01');
            assert.strictEqual(semSenha.senha, undefined);
            assert.doesNotMatch(JSON.stringify(semSenha), /segredo123/);
            const comSenha = await originais.servicoAoVivo('100', 'cli.x', { comSenha: true });
            assert.strictEqual(comSenha.senha, 'segredo123');
            assert.deepStrictEqual((await originais.servicoAoVivo('101', 'cli.x')).erro, 'servico_nao_encontrado');
            assert.deepStrictEqual(caminhos[1], ['/api/ura/clientes/', { contrato: '100', omitir_titulos: 1, omitir_contatos: 1 }]);
        } finally {
            sgp.chamar = chamarOriginal;
        }
    });

    test('corpo vazio (2xx) nao e "offline"; login em dois servicos ativos = ambiguo; cancelado sai da conta', async () => {
        const sgp = require('../services/sgpService');
        const chamarOriginal = sgp.chamar;
        let resposta;
        sgp.chamar = async () => resposta;
        try {
            resposta = { _vazio: true, _status: 200 };
            assert.deepStrictEqual(await originais.sessaoDoLogin('cli.x'), { erro: 'sgp_indisponivel' });
            assert.deepStrictEqual(await originais.servicoAoVivo('100', 'cli.x'), { erro: 'sgp_indisponivel' });
            const dois = (extra = {}) => ({ clientes: [{ contratos: [{ id: 100, servicos: [{ id: 1, login: 'cli.x', mac: '' }, { id: 2, login: 'CLI.X', mac: '', ...extra }] }] }] });
            resposta = dois();
            assert.deepStrictEqual(await originais.servicoAoVivo('100', 'cli.x'), { erro: 'servico_ambiguo' });
            resposta = dois({ status: 'Cancelado' });
            assert.strictEqual((await originais.servicoAoVivo('100', 'cli.x')).servico.id, '1');
        } finally {
            sgp.chamar = chamarOriginal;
        }
    });

    test('contratoDaCopia: logins so dos servicos (PPPoE), nunca o contratoCentralLogin', async () => {
        const db = criarFirestoreFalso({
            sgp_contratos: { 100: { id_cliente: 10, pop_id: 1, contratoCentralLogin: 'central.login' } },
            sgp_clientes: { 10: { nome: 'C', contratos: [{ id: 100, contratoCentralLogin: 'central.login', servicos: [{ id: 5, login: 'pppoe.a' }, { id: 6, login: 'PPPOE.A' }] }] } },
        });
        const copia = await originais.contratoDaCopia(db, '100');
        assert.deepStrictEqual(copia.logins, ['pppoe.a']);
        assert.strictEqual(originais.loginDoContrato(copia, 'central.login'), null);
    });

    test('alterarMac manda so a acao (change_mac / mac_delete) e recusa id que nao e numero', async () => {
        const sgp = require('../services/sgpService');
        const chamarOriginal = sgp.chamar;
        const enviados = [];
        sgp.chamar = async (caminho, corpo) => { enviados.push([caminho, corpo]); return { msg: 'ok' }; };
        try {
            await originais.alterarMac('555', '02:11:22:33:44:55');
            await originais.alterarMac(555, null);
            assert.deepStrictEqual(enviados, [
                ['/api/suporte/service/update/555/', { servico_tipo: 1, action: 'change_mac', mac: '02:11:22:33:44:55' }],
                ['/api/suporte/service/update/555/', { servico_tipo: 1, action: 'mac_delete' }],
            ]);
            assert.strictEqual((await originais.alterarMac('../1', 'x')).erro, 'servico_invalido');
            assert.strictEqual(enviados.length, 2);
        } finally {
            sgp.chamar = chamarOriginal;
        }
    });
});
