// test/relatorioRede.test.js — relatorio semanal de rede, disjuntor e reset confirmado (fase D5/D2)
'use strict';

// Log dos servicos (com emoji) no stdout do processo de teste pode corromper o
// canal do node --test no Windows ("Unable to deserialize cloned data"): silencia.
const consoleOriginal = { log: console.log, error: console.error, warn: console.warn };
console.log = () => {};
console.error = () => {};
console.warn = () => {};
process.on('exit', () => Object.assign(console, consoleOriginal));

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
// Os testes abaixo cobrem o envio aos socios, que desde 08/12/2026 so sai com a
// flag ligada; o teste "flag desligada" a apaga e devolve.
process.env.RELATORIO_SOCIOS_ZAP = 'true';
const relatorio = require('../services/relatorioRedeSemanal');
const disjuntor = require('../services/disjuntorRede');

// Segunda, 07/12/2026 08:00 BRT = 11:00 UTC.
const SEGUNDA_8H = Date.parse('2026-12-07T11:00:00Z');
const aud = (quando, extra) => ({ quando, fase: 'resultado', resultado: 'ok', ...extra });

function base() {
    return criarFirestoreFalso({
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        auditoria: {
            a1: aud('2026-12-02T13:00:00.000Z', { acao: 'rede.derrubar_sessao', pop: 'JME', nome: 'Caio' }),
            a2: aud('2026-12-03T13:00:00.000Z', { acao: 'senha_pppoe.ver', pop: 'JME', nome: 'Caio' }),
            // POP gravado pelo id (contrato sem nome no sgp_pops na hora): vira o NOME.
            a3: aud('2026-12-04T13:00:00.000Z', { acao: 'rede.reset_onu', pop: '2', nome: 'Oscar', resultado: 'erro' }),
            a4: aud('2026-12-04T13:00:01.000Z', { acao: 'rede.reset_onu', pop: 'OURO', nome: 'Oscar', fase: 'intencao' }),
            a5: aud('2026-12-04T14:00:00.000Z', { acao: 'baixar', pop: 'JME', nome: 'Rita' }),
            a6: aud('2026-11-20T14:00:00.000Z', { acao: 'rede.derrubar_sessao', pop: 'JME', nome: 'Velho' }),
        },
        log_rede: {
            j1: { tipo: 'derrubar', estado: 'nao_confirmado', pop: 'JME', login: 'cli.x', usuario_nome: 'Caio', criadoEm: '2026-12-02T13:00:00.000Z', mensagem: 'A sessao continua' },
            j2: { tipo: 'mac', estado: 'confirmado', pop: 'JME', criadoEm: '2026-12-02T14:00:00.000Z' },
            j3: { tipo: 'mac', estado: 'confirmado_com_alerta', pop: '1', login: 'cli.y', criadoEm: '2026-12-03T14:00:00.000Z', mensagem: 'ATENCAO: plano' },
        },
        log_fttx: {
            f1: { comando: 'resetar', estado: 'indeterminado', pop: 'OURO', login: 'cli.o', criadoEm: '2026-12-05T10:00:00.000Z' },
        },
        usuarios: {
            'socio-jme': { login: 'socio-jme', nome: 'Socio JME', papeis: ['socio_pop'], pops: ['*'], pop_relatorio: 'JME', telefone: '(43) 99999-0001', ativo: true },
            // POP do socio pelo id: tem que casar com o nome do relatorio.
            'socio-ouro': { login: 'socio-ouro', nome: 'Socio Ouro', papeis: ['socio_pop'], pops: ['2'], telefone: '43999990002', ativo: true },
            'socio-sem-tel': { login: 'socio-sem-tel', nome: 'Sem Tel', papeis: ['socio_pop'], pops: ['*'], pop_relatorio: 'ERI', ativo: true },
            'socio-sem-pop': { login: 'socio-sem-pop', nome: 'Sem Pop', papeis: ['socio_pop'], pops: ['*'], telefone: '43999990003', ativo: true },
            tecnico: { login: 'tecnico', nome: 'Tec', papeis: ['tecnico_campo'], telefone: '43999990009', ativo: true },
        },
    });
}

describe('relatorio semanal de rede', () => {
    test('agrupa por POP: so resultado de acao de rede da semana; jobs sem confirmacao entram', async () => {
        const { porPop } = await relatorio.montar(base(), SEGUNDA_8H);
        assert.deepStrictEqual(Object.keys(porPop).sort(), ['JME', 'OURO']);
        assert.strictEqual(porPop.JME.acoes, 2, 'derrubar + ver senha; baixa e semana passada fora');
        assert.deepStrictEqual(porPop.JME.porAcao, { 'derrubar sessao': 1, 'ver senha PPPoE': 1 });
        assert.deepStrictEqual(porPop.JME.porPessoa, { Caio: 2 });
        assert.strictEqual(porPop.JME.problemas.length, 2, 'nao_confirmado + confirmado_com_alerta (POP "1" -> JME)');
        assert.ok(porPop.JME.problemas.some((x) => x.estado === 'confirmado_com_alerta'));
        assert.strictEqual(porPop.OURO.erro, 1);
        assert.strictEqual(porPop.OURO.problemas[0].estado, 'indeterminado');
    });

    test('dono recebe todos os POPs; cada socio so o dele; sem telefone/POP nao recebe e o dono sabe', async () => {
        const envios = [];
        const enviar = async (texto, opcoes) => { envios.push({ texto, ...opcoes }); return { whatsapp: 1 }; };
        const r = await relatorio.rodar(base(), { enviar, agora: SEGUNDA_8H });
        assert.strictEqual(r.enviado, true);
        assert.strictEqual(envios[0].paraDono, true, 'o dono recebe ANTES dos socios');
        const dono = envios.find((e) => e.paraDono);
        assert.match(dono.texto, /\*JME\*/);
        assert.match(dono.texto, /\*OURO\*/);
        assert.match(dono.texto, /Sem Tel \(sem telefone\)/);
        assert.match(dono.texto, /Sem Pop \(sem POP definido\)/);
        const socios = envios.filter((e) => !e.paraDono);
        assert.strictEqual(socios.length, 2, 'socio-jme e socio-ouro; tecnico nunca');
        const jme = socios.find((e) => e.numeros[0] === '(43) 99999-0001');
        assert.match(jme.texto, /\*JME\*/);
        assert.doesNotMatch(jme.texto, /OURO/);
        const ouro = socios.find((e) => e.numeros[0] === '43999990002');
        assert.match(ouro.texto, /\*OURO\*/);
        assert.doesNotMatch(ouro.texto, /\*JME\*/);
    });

    test('RELATORIO_SOCIOS_ZAP desligado (padrao): so o dono recebe; socio nunca, nem lido', async () => {
        const antes = process.env.RELATORIO_SOCIOS_ZAP;
        delete process.env.RELATORIO_SOCIOS_ZAP;
        try {
            assert.strictEqual(relatorio.sociosLigados(), false);
            const envios = [];
            const enviar = async (texto, opcoes) => { envios.push({ texto, ...opcoes }); return { whatsapp: 1 }; };
            const r = await relatorio.rodar(base(), { enviar, agora: SEGUNDA_8H });
            assert.strictEqual(r.enviado, true);
            assert.strictEqual(envios.length, 1, 'uma mensagem so');
            assert.strictEqual(envios[0].paraDono, true);
            assert.ok(!envios[0].numeros || envios[0].numeros.length === 0, 'nenhum numero avulso');
            assert.match(envios[0].texto, /\*JME\*/);
            assert.doesNotMatch(envios[0].texto, /nao receberam/, 'sem lista de socio: envio desligado de proposito');
        } finally {
            process.env.RELATORIO_SOCIOS_ZAP = antes;
        }
    });

    test('semana sem acao de rede nao manda nada; a semana so roda uma vez', async () => {
        const vazio = criarFirestoreFalso({});
        const enviados = [];
        const enviar = async (t) => { enviados.push(t); return { whatsapp: 1, destinos: 1 }; };
        assert.strictEqual((await relatorio.rodar(vazio, { enviar, agora: SEGUNDA_8H })).motivo, 'sem_acoes');
        assert.strictEqual(enviados.length, 0);
        const db = base();
        assert.strictEqual((await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H - 60000 })).motivo, 'antes_da_hora');
        assert.strictEqual((await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H })).enviado, true);
        assert.strictEqual((await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H + 3600000 })).motivo, 'ja_feito');
    });

    test('dono nao recebeu (WhatsApp fora): semana NAO marcada, socios nao recebem; a nova tentativa (boot atrasado) envia', async () => {
        const db = base();
        let fora = true;
        const envios = [];
        const enviar = async (texto, opcoes) => {
            if (fora) return { whatsapp: 0, sem_cliente: true };
            envios.push({ texto, ...opcoes });
            return { whatsapp: 1, destinos: 1 };
        };
        const r1 = await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H });
        assert.strictEqual(r1.pendente, true);
        assert.strictEqual(envios.length, 0);
        assert.strictEqual(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07'), undefined, 'nao marcou');
        fora = false;
        // Boot na quarta: a semana vencida e nao marcada sai, com o periodo da segunda 08:00.
        const quarta = SEGUNDA_8H + 2 * 86400000;
        const r2 = await relatorio.rodar(db, { enviar, agora: quarta });
        assert.strictEqual(r2.enviado, true);
        assert.ok(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07').feito_em);
        assert.strictEqual(envios.length, 3);
        assert.strictEqual((await relatorio.rodar(db, { enviar, agora: quarta + 3600000 })).motivo, 'ja_feito');
    });

    // Firestore falso com falhas injetaveis: colecoes que quebram na leitura e/ou na escrita.
    function comFalhas(db, { leitura = [], escrita = [] } = {}) {
        return {
            collection(n) {
                const c = db.collection(n);
                if (leitura.includes(n)) {
                    const falha = async () => { throw new Error(`leitura ${n} falhou`); };
                    const q = { where: () => q, orderBy: () => q, limit: () => q, startAfter: () => q, get: falha };
                    return { ...q, doc: (id) => ({ get: falha, set: (...a) => c.doc(id).set(...a) }) };
                }
                if (escrita.includes(n)) {
                    return { ...c, doc: (id) => ({ get: () => c.doc(id).get(), set: async () => { throw new Error(`escrita ${n} falhou`); } }) };
                }
                return c;
            },
        };
    }

    test('leitura que falha (sgp_pops, usuarios) = pendente, semana NAO marcada, nada enviado — nunca "nenhuma acao"', async () => {
        for (const colecao of ['sgp_pops', 'usuarios', 'log_rede']) {
            const db = base();
            const envios = [];
            const r = await relatorio.rodar(comFalhas(db, { leitura: [colecao] }), { enviar: async (t) => { envios.push(t); return { whatsapp: 1 }; }, agora: SEGUNDA_8H });
            assert.strictEqual(r.pendente, true, colecao);
            assert.strictEqual(r.motivo, 'leitura_falhou');
            assert.strictEqual(envios.length, 0);
            assert.strictEqual(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07'), undefined);
        }
    });

    test('timeout no envio ao dono = "talvez enviado": marca e NAO reenvia ao dono', async () => {
        const db = base();
        const envios = [];
        const enviar = async (texto, opcoes) => {
            envios.push(opcoes);
            return opcoes.paraDono ? { whatsapp: 0, talvez: 1, destinos: 1 } : { whatsapp: 1, destinos: 1 };
        };
        const r = await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H });
        assert.strictEqual(r.enviado, true);
        const marca = db._doc(relatorio.COLECAO_RESERVA, '2026-12-07');
        assert.ok(marca.dono_enviado_em && marca.dono_talvez === true && marca.feito_em);
        assert.strictEqual((await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H + 3600000 })).motivo, 'ja_feito');
        assert.strictEqual(envios.filter((e) => e.paraDono).length, 1);
    });

    test('socio que falhou: so ele e tentado de novo; dono e quem ja recebeu nao recebem de novo', async () => {
        const db = base();
        const envios = [];
        let ouroFora = true;
        const enviar = async (texto, opcoes) => {
            const para = opcoes.paraDono ? 'dono' : opcoes.numeros[0];
            if (para === '43999990002' && ouroFora) return { whatsapp: 0, destinos: 1 };
            envios.push(para);
            return { whatsapp: 1, destinos: 1 };
        };
        const r1 = await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H });
        assert.strictEqual(r1.pendente, true);
        assert.deepStrictEqual(envios.sort(), ['(43) 99999-0001', 'dono'].sort());
        assert.ok(!db._doc(relatorio.COLECAO_RESERVA, '2026-12-07').feito_em);
        ouroFora = false;
        envios.length = 0;
        const r2 = await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H + 3600000 });
        assert.strictEqual(r2.pendente, undefined);
        assert.deepStrictEqual(envios, ['43999990002'], 'so o socio que faltava');
        assert.ok(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07').feito_em);
    });

    test('marca que nao grava: fica pendente na memoria e e regravada depois SEM reenviar', async () => {
        relatorio._limparMarcasPendentes();
        const db = base();
        const envios = [];
        const enviar = async (texto, opcoes) => { envios.push(opcoes.paraDono ? 'dono' : opcoes.numeros[0]); return { whatsapp: 1, destinos: 1 }; };
        const r1 = await relatorio.rodar(comFalhas(db, { escrita: [relatorio.COLECAO_RESERVA] }), { enviar, agora: SEGUNDA_8H });
        assert.strictEqual(r1.enviado, true);
        assert.strictEqual(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07'), undefined, 'escrita falhou');
        const enviados = envios.length;
        const r2 = await relatorio.rodar(db, { enviar, agora: SEGUNDA_8H + 3600000 });
        assert.strictEqual(r2.motivo, 'ja_feito');
        assert.strictEqual(envios.length, enviados, 'nao reenviou nada');
        assert.ok(db._doc(relatorio.COLECAO_RESERVA, '2026-12-07').feito_em, 'a marca foi regravada');
        relatorio._limparMarcasPendentes();
    });

    test('agenda: proxima segunda 08:00 BRT; chave da semana e a segunda', () => {
        const sabado = Date.parse('2026-12-05T15:00:00Z');                 // sabado 12:00 BRT
        assert.strictEqual(sabado + relatorio.msAteProximaSegunda8h(sabado), SEGUNDA_8H);
        assert.strictEqual(SEGUNDA_8H - 60000 + relatorio.msAteProximaSegunda8h(SEGUNDA_8H - 60000), SEGUNDA_8H);
        assert.strictEqual(SEGUNDA_8H + relatorio.msAteProximaSegunda8h(SEGUNDA_8H), SEGUNDA_8H + 7 * 86400000);
        assert.strictEqual(relatorio.chaveDaSemana(sabado), '2026-11-30');
        assert.strictEqual(relatorio.chaveDaSemana(SEGUNDA_8H), '2026-12-07');
    });
});

describe('disjuntor global', () => {
    test('passa do teto: pausa, avisa uma vez, e solta depois da pausa', async () => {
        let agora = 0;
        const avisos = [];
        disjuntor._reiniciar({ relogio: () => agora, avisar: async (e, t) => avisos.push([e, t]) });
        process.env.REDE_DISJUNTOR_MAX = '3';
        try {
            for (let i = 0; i < 3; i++) assert.strictEqual((await disjuntor.registrar({ acao: 'x' })).disparou, false);
            assert.strictEqual(disjuntor.pausado(), null);
            assert.strictEqual((await disjuntor.registrar({ acao: 'derrubar', quem: 'Ana', pop: 'JME' })).disparou, true);
            assert.ok(disjuntor.pausado());
            assert.strictEqual((await disjuntor.registrar({ acao: 'x' })).disparou, false, 'pausado nao dispara de novo');
            await new Promise((ok) => setImmediate(ok));
            assert.strictEqual(avisos.length, 1);
            assert.match(avisos[0][1], /Ana.*JME/);
            agora += 30 * 60 * 1000 + 1;
            assert.strictEqual(disjuntor.pausado(), null);
        } finally {
            delete process.env.REDE_DISJUNTOR_MAX;
            disjuntor._reiniciar();
        }
    });
});

describe('reset de ONU confirmado pela lista (D2 + revisoes do PR #69)', () => {
    process.env.FTTX_CONFIRMAR_ATE_MS = process.env.FTTX_CONFIRMAR_ATE_MS || '400';
    process.env.FTTX_CONFIRMAR_CADA_MS = process.env.FTTX_CONFIRMAR_CADA_MS || '20';
    const fttx = require('../services/fttxService');
    const fttxJobs = require('../services/fttxJobs');

    async function rodarReset(onuId, leituras) {
        const orig = { ...fttx };
        let n = 0;
        let enviados = 0;
        try {
            fttxJobs.usarDb(null);
            fttx.escritaHabilitada = () => true;
            fttx.acharOnu = async (id) => ({ onu: { id, phy_addr: 'AAAA', slot: 1, pon: 1, login: 'x', info_rx: '-20.0' } });
            fttx.chamarFttx = async () => { enviados++; return { _vazio: true }; };
            fttx.listarOnus = async () => {
                const rx = leituras[Math.min(n++, leituras.length - 1)];
                return { onus: rx === 'sumiu' ? [] : [{ id: onuId, info_rx: rx }] };
            };
            const { job } = await fttxJobs.enfileirar({ comando: 'resetar', onuId, phyAddr: 'AAAA', chave: `r${onuId}`, motivo: 'cliente sem sinal' });
            assert.strictEqual(job.motivo, 'cliente sem sinal');
            const fim = Date.now() + 3000;
            let j;
            while (Date.now() < fim) { j = await fttxJobs.consultar(job.id); if (!['aceito', 'enviado'].includes(j.estado)) break; await new Promise((ok) => setTimeout(ok, 15)); }
            assert.strictEqual(enviados, 1, 'reset enviado uma vez so');
            return j;
        } finally {
            Object.assign(fttx, orig);
        }
    }

    test('duas leituras seguidas fora e a volta = confirmado', async () => {
        assert.strictEqual((await rodarReset(900, [null, 'sumiu', '-20.0'])).estado, 'confirmado');
    });

    test('revisao 2: uma leitura fora e a volta com Rx diferente NAO basta = nao_confirmado', async () => {
        assert.strictEqual((await rodarReset(901, [null, '-21.5'])).estado, 'nao_confirmado');
    });

    test('UMA leitura fora e a volta com o MESMO Rx nao e reinicio = nao_confirmado', async () => {
        const j = await rodarReset(902, [null, '-20.0']);
        assert.strictEqual(j.estado, 'nao_confirmado');
        assert.match(j.mensagem, /nao mostrou a ONU reiniciando/);
    });

    test('nunca saiu = nao_confirmado; saiu (2x) e nao voltou = "ir ao local"', async () => {
        assert.strictEqual((await rodarReset(903, ['-20.0'])).estado, 'nao_confirmado');
        const j = await rodarReset(904, [null, null]);
        assert.strictEqual(j.estado, 'nao_confirmado');
        assert.match(j.mensagem, /ir ao local/);
    });
});
