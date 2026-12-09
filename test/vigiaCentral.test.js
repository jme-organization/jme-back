// test/vigiaCentral.test.js — vigia da central por ping (08/12/2026).
// Sonda, relogio e Firestore falsos; o unico teste de rede de verdade abre um
// servidor TCP local em 127.0.0.1.
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');

const vigia = require('../services/vigiaCentral');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

let orig;
before(() => { orig = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {}; });
after(() => { [console.log, console.warn, console.error] = orig; });

const S = 1000;
const MIN = 60 * S;
const T0 = Date.parse('2026-12-08T06:00:00Z');   // 03:00 BRT
const NAS = { host: '203.0.113.10', porta: null };
const CTRL = { host: '1.1.1.1', porta: null };

function cenario({ db = criarFirestoreFalso(), enviar, avisosMaxDia } = {}) {
    const c = { t: T0, central: true, controle: true, envios: [], db };
    c.v = vigia.criarVigia({
        db,
        alvos: [NAS],
        controle: CTRL,
        sondar: async (a) => {
            const ok = a.host === CTRL.host ? c.controle : c.central;
            return ok === null ? { ok: null } : ok ? { ok: true, ms: 100 } : { ok: false };
        },
        enviarAdmins: enviar || (async (texto) => { c.envios.push(texto); return { enviado: true }; }),
        agora: () => c.t,
        avisosMaxDia,
    });
    // Uma rodada e o relogio anda 30 s.
    c.passo = async (central = c.central, n = 1) => {
        let r;
        for (let i = 0; i < n; i++) {
            c.central = central;
            r = await c.v.rodada();
            c.t += 30 * S;
        }
        return r;
    };
    c.espelho = () => db._doc('rede_vigia', 'central');
    return c;
}

describe('vigia da central: caiu e voltou', () => {
    test('3 falhas seguidas = UMA mensagem; 2 respostas = "voltou (fora N min)"', async () => {
        const c = cenario();
        await c.passo(true);
        assert.strictEqual(c.v.estadoPublico().ok, true);
        assert.strictEqual(c.v.estadoPublico().ultimo_ping_ms, 100);
        await c.passo(false, 2);
        assert.strictEqual(c.envios.length, 0, '2 falhas ainda nao');
        await c.passo(false);
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /Central sem resposta/);
        assert.match(c.envios[0], /desde 03:00/, 'hora da PRIMEIRA falha, BRT');
        assert.strictEqual(c.v.estadoPublico().ok, false);
        assert.strictEqual(c.v.estadoPublico().desde, new Date(T0 + 30 * S).toISOString());
        await c.passo(false, 20);                 // segue fora 10 min: nada novo
        assert.strictEqual(c.envios.length, 1);
        await c.passo(true);
        assert.strictEqual(c.envios.length, 1, '1 resposta ainda nao');
        await c.passo(true);
        assert.strictEqual(c.envios.length, 2);
        // 1a falha 03:00:30, 1a resposta 03:12:00 = 11,5 min -> 12.
        assert.match(c.envios[1], /Central voltou\* \(fora 12 min\)/);
        const e = c.espelho();
        assert.strictEqual(e.ok, true);
        assert.strictEqual(e.evento.duracao_min, 12);
        assert.strictEqual(e.evento.avisado, true);
    });

    test('falha intercalada com resposta nao acumula', async () => {
        const c = cenario();
        for (let i = 0; i < 10; i++) { await c.passo(false, 2); await c.passo(true); }
        assert.strictEqual(c.envios.length, 0);
    });
});

describe('vigia da central: sem alarme falso', () => {
    test('VPS sem internet (controle tambem nao responde) nao conta falha', async () => {
        const c = cenario();
        await c.passo(true);
        c.controle = false;
        const r = await c.passo(false, 10);
        assert.strictEqual(r.indeterminado, 'controle_sem_resposta');
        assert.strictEqual(c.envios.length, 0);
        assert.strictEqual(c.v.estadoPublico().ok, true);
        c.controle = true;
        await c.passo(false, 2);
        assert.strictEqual(c.envios.length, 0, 'a contagem recomeca com a internet de volta');
    });

    test('sem ferramenta de ping (ok:null) a rodada e indeterminada', async () => {
        const c = cenario();
        const r = await c.passo(null, 5);
        assert.strictEqual(r.indeterminado, 'sem_ferramenta');
        assert.strictEqual(c.envios.length, 0);
        assert.strictEqual(c.v.estadoPublico().ok, null);
    });
});

describe('vigia da central: anti spam', () => {
    test('oscilacao dentro de 10 min reabre o mesmo evento sem novo "caiu"', async () => {
        const c = cenario();
        await c.passo(true);
        await c.passo(false, 3);
        await c.passo(true, 2);
        assert.strictEqual(c.envios.length, 2, 'caiu + voltou');
        await c.passo(true, 4);                   // 2 min de pe
        await c.passo(false, 3);                  // cai de novo
        assert.strictEqual(c.envios.length, 2, 'reabriu calado');
        assert.strictEqual(c.espelho().evento.oscilacoes, 1);
        assert.strictEqual(c.espelho().evento.voltou_em, null);
        await c.passo(true, 2);
        assert.strictEqual(c.envios.length, 3);
        assert.match(c.envios[2], /Oscilou 1 vez/);
        // Depois de 10 min de pe, nova queda e evento novo, com aviso.
        await c.passo(true, 25);
        await c.passo(false, 3);
        assert.strictEqual(c.envios.length, 4);
        assert.match(c.envios[3], /Central sem resposta/);
    });

    test('teto diario de mensagens', async () => {
        const c = cenario({ avisosMaxDia: 3 });
        for (let i = 0; i < 5; i++) {
            await c.passo(false, 3);
            await c.passo(true, 25);              // > 10 min de pe: cada queda e evento novo
        }
        assert.strictEqual(c.envios.length, 3);
    });

    test('WhatsApp fora nao gasta tentativa: tenta a cada rodada ate 30 min; erro comum gasta (max 5)', async () => {
        let online = false;
        let tentativas = 0;
        const envios = [];
        const c = cenario({ enviar: async (t) => { tentativas++; if (!online) return { enviado: false, motivo: 'whatsapp_offline' }; envios.push(t); return { enviado: true }; } });
        await c.passo(false, 3);
        await c.passo(false, 10);                 // 5 min fora do WhatsApp: segue tentando
        assert.strictEqual(tentativas, 11);
        online = true;
        await c.passo(false);
        assert.strictEqual(envios.length, 1, 'saiu quando o WhatsApp voltou');
        assert.match(envios[0], /Central sem resposta/);

        // Passou de 30 min sem sair: abandona.
        online = false;
        tentativas = 0;
        const d = cenario({ enviar: async () => { tentativas++; return { enviado: false, motivo: 'whatsapp_offline' }; } });
        await d.passo(false, 3 + 70);             // ~36 min
        const ate30 = tentativas;
        await d.passo(false, 10);
        assert.strictEqual(tentativas, ate30, 'depois do prazo nao tenta mais');
        assert.ok(ate30 >= 59 && ate30 <= 61, String(ate30));
        await d.passo(true, 2);
        assert.strictEqual(tentativas, ate30, 'sem "caiu" enviado, sem "voltou"');

        // Erro que nao e WhatsApp fora gasta tentativa: no maximo 5.
        let erros = 0;
        const e = cenario({ enviar: async () => { erros++; return { enviado: false, motivo: 'erro' }; } });
        await e.passo(false, 20);
        assert.strictEqual(erros, 5);
    });

    test('"voltou" que falhou e reenviado nas rodadas boas seguintes', async () => {
        let online = true;
        const envios = [];
        const c = cenario({ enviar: async (t) => { if (!online) return { enviado: false, motivo: 'whatsapp_offline' }; envios.push(t); return { enviado: true }; } });
        await c.passo(true);
        await c.passo(false, 3);
        assert.strictEqual(envios.length, 1);
        online = false;
        await c.passo(true, 6);                   // voltou, mas o zap esta fora
        assert.strictEqual(envios.length, 1);
        assert.strictEqual(c.espelho().evento.voltou_pendente, true);
        online = true;
        await c.passo(true);
        assert.strictEqual(envios.length, 2);
        assert.match(envios[1], /Central voltou\* \(fora \d+ min\)/);
        assert.match(envios[1], /às 03:02/, 'hora da volta real, nao do reenvio');
        await c.passo(true, 5);
        assert.strictEqual(envios.length, 2, 'uma vez so');
        assert.strictEqual(c.espelho().evento.voltou_pendente, false);
    });

    test('"voltou" pendente para de tentar depois de 30 min', async () => {
        let tentativas = 0;
        let online = true;
        const c = cenario({ enviar: async () => { tentativas++; return online ? { enviado: true } : { enviado: false, motivo: 'whatsapp_offline' }; } });
        await c.passo(false, 3);
        online = false;
        tentativas = 0;
        await c.passo(true, 80);                  // 40 min de pe, zap fora
        const n = tentativas;
        await c.passo(true, 10);
        assert.strictEqual(tentativas, n);
        assert.ok(n >= 59 && n <= 61, String(n));
    });

    test('restart com a central ainda fora e queda ja avisada: nao avisa de novo', async () => {
        const db = criarFirestoreFalso();
        const a = cenario({ db });
        await a.passo(false, 3);
        assert.strictEqual(a.envios.length, 1);
        const b = cenario({ db });
        b.t = a.t + MIN;
        await b.passo(false, 5);
        assert.strictEqual(b.envios.length, 0);
        await b.passo(true, 2);
        assert.strictEqual(b.envios.length, 1);
        assert.match(b.envios[0], /Central voltou/);
    });
});

describe('vigia da central: restart com evento aberto e a central de pe', () => {
    test('fecha o evento e manda o "voltou" (queda avisada); a proxima queda real avisa', async () => {
        const db = criarFirestoreFalso();
        const a = cenario({ db });
        await a.passo(false, 3);                  // caiu 03:00, avisado
        assert.strictEqual(a.envios.length, 1);
        // Processo reinicia 5 min depois; a central ja voltou.
        const b = cenario({ db });
        b.t = a.t + 5 * MIN;
        await b.passo(true);
        assert.strictEqual(b.v.estadoPublico().ok, false, '1a resposta depois do boot ainda nao fecha');
        await b.passo(true);
        assert.strictEqual(b.envios.length, 1);
        assert.match(b.envios[0], /Central voltou\* \(fora 7 min\)/);
        const e = b.espelho();
        assert.strictEqual(e.ok, true);
        assert.ok(e.evento.voltou_em, 'evento fechado no espelho');
        assert.strictEqual(e.evento.duracao_min, 7);
        // Muito depois, queda real: evento novo e aviso.
        await b.passo(true, 40);
        await b.passo(false, 3);
        assert.strictEqual(b.envios.length, 2);
        assert.match(b.envios[1], /Central sem resposta/);
        assert.strictEqual(b.espelho().evento.voltou_em, null);
        await b.passo(true, 2);
        assert.match(b.envios[2], /Central voltou\* \(fora 2 min\)/, 'tempo da queda nova, nao da antiga');
    });

    test('queda nao avisada carregada do espelho fecha calada', async () => {
        const db = criarFirestoreFalso({ rede_vigia: { central: { ok: false, evento: { caiu_em: new Date(T0 - 10 * MIN).toISOString(), voltou_em: null, avisado: false, tentativas: 5 } } } });
        const c = cenario({ db });
        await c.passo(true, 2);
        assert.strictEqual(c.envios.length, 0);
        assert.ok(c.espelho().evento.voltou_em);
        assert.strictEqual(c.v.estadoPublico().ok, true);
    });
});

describe('vigia da central: timeout no envio = talvez enviado', () => {
    test('"caiu" com timeout conta como avisado, reenvia UMA vez 5 min depois, e o "voltou" sai', async () => {
        let modo = 'timeout';
        const tentativas = [];
        const c = cenario({ enviar: async (t) => { tentativas.push([modo, t]); return modo === 'ok' ? { enviado: true } : { enviado: false, motivo: 'timeout' }; } });
        await c.passo(false, 3);
        assert.strictEqual(tentativas.length, 1);
        assert.strictEqual(c.espelho().evento.avisado, true, 'talvez enviado = avisado');
        await c.passo(false, 9);                  // 4,5 min: ainda nao
        assert.strictEqual(tentativas.length, 1);
        await c.passo(false, 2);                  // passou dos 5 min: 1 reenvio
        assert.strictEqual(tentativas.length, 2);
        assert.match(tentativas[1][1], /Central sem resposta/);
        await c.passo(false, 20);
        assert.strictEqual(tentativas.length, 2, 'no maximo 1 reenvio');
        modo = 'ok';
        await c.passo(true, 2);
        assert.strictEqual(tentativas.length, 3);
        assert.match(tentativas[2][1], /Central voltou/);
    });

    test('"voltou" com timeout: 1 reenvio 5 min depois, nao fica pendente', async () => {
        let modo = 'ok';
        const textos = [];
        const c = cenario({ enviar: async (t) => { textos.push(t); return modo === 'ok' ? { enviado: true } : { enviado: false, motivo: 'timeout' }; } });
        await c.passo(false, 3);
        modo = 'timeout';
        await c.passo(true, 2);
        assert.strictEqual(textos.length, 2);
        assert.strictEqual(c.espelho().evento.voltou_pendente, false);
        await c.passo(true, 9);
        assert.strictEqual(textos.length, 2);
        await c.passo(true, 2);
        assert.strictEqual(textos.length, 3);
        assert.match(textos[2], /Central voltou/);
        await c.passo(true, 20);
        assert.strictEqual(textos.length, 3);
    });
});

describe('vigia da central: boot com evento velho', () => {
    const espelho = (ev) => criarFirestoreFalso({ rede_vigia: { central: { ok: false, evento: { voltou_em: null, tentativas: 0, oscilacoes: 0, ...ev } } } });

    test('avisado ha mais de 2 h e central de pe: fecha na 1a resposta com "percebido no reinicio"', async () => {
        const c = cenario({ db: espelho({ caiu_em: new Date(T0 - 3 * 60 * MIN).toISOString(), avisado: true }) });
        await c.passo(true);
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /Central voltou\* — percebido no reinício do servidor/);
        assert.match(c.envios[0], /começou às 00:00/);
        assert.doesNotMatch(c.envios[0], /fora \d/, 'sem duracao inventada');
        assert.strictEqual(c.v.estadoPublico().ok, true);
        assert.ok(c.espelho().evento.voltou_em);
        await c.passo(true, 5);
        assert.strictEqual(c.envios.length, 1);
    });

    test('avisado ha menos de 2 h: fecha pela regra normal, com a duracao', async () => {
        const c = cenario({ db: espelho({ caiu_em: new Date(T0 - 60 * MIN).toISOString(), avisado: true }) });
        await c.passo(true, 2);
        assert.strictEqual(c.envios.length, 1);
        assert.match(c.envios[0], /Central voltou\* \(fora 1h\)/);
    });

    test('aberto NAO avisado e antigo: descartado; a queda nova avisa', async () => {
        const c = cenario({ db: espelho({ caiu_em: new Date(T0 - 3 * 60 * MIN).toISOString(), avisado: false, tentativas: 5 }) });
        await c.passo(false, 3);
        assert.strictEqual(c.envios.length, 1, 'nao foi engolida pelo evento velho');
        assert.match(c.envios[0], /desde 03:00/);
        assert.strictEqual(c.espelho().evento.caiu_em, new Date(T0).toISOString());
    });

    test('aberto NAO avisado e antigo com a central de pe: some calado', async () => {
        const c = cenario({ db: espelho({ caiu_em: new Date(T0 - 3 * 60 * MIN).toISOString(), avisado: false }) });
        await c.passo(true, 3);
        assert.strictEqual(c.envios.length, 0);
        assert.strictEqual(c.v.estadoPublico().ok, true);
    });
});

describe('vigia da central: espelho, alvos e flags', () => {
    test('controle herda o modo TCP da central (porta 443) e funciona sem ping', async () => {
        assert.deepStrictEqual(vigia.controleCompativel({ host: '1.1.1.1', porta: null }, [{ host: 'nas', porta: 8728 }]), { host: '1.1.1.1', porta: 443 });
        assert.deepStrictEqual(vigia.controleCompativel({ host: '1.1.1.1', porta: 53 }, [{ host: 'nas', porta: 8728 }]), { host: '1.1.1.1', porta: 53 }, 'porta explicita vale');
        assert.deepStrictEqual(vigia.controleCompativel({ host: '1.1.1.1', porta: null }, [{ host: 'nas', porta: null }]), { host: '1.1.1.1', porta: null }, 'central ICMP: controle ICMP');
        // Imagem sem ping: ICMP da null, TCP responde. Com a central em TCP o vigia avisa.
        const envios = [];
        let central = false;
        const v = vigia.criarVigia({
            alvos: [{ host: 'nas', porta: 8728 }],
            controle: { host: '1.1.1.1', porta: null },
            sondar: async (a) => (!a.porta ? { ok: null } : a.host === 'nas' ? { ok: central } : { ok: true, ms: 5 }),
            enviarAdmins: async (t) => { envios.push(t); return { enviado: true }; },
            agora: () => T0,
        });
        central = true; await v.rodada();
        central = false; for (let i = 0; i < 3; i++) await v.rodada();
        assert.strictEqual(envios.length, 1);
    });

    test('controleDoEnv com VIGIA_CENTRAL_PORTA: o vigia monta o controle em TCP 443', () => {
        const salvo = { ...process.env };
        try {
            process.env.VIGIA_CENTRAL_ALVOS = '203.0.113.10';
            process.env.VIGIA_CENTRAL_PORTA = '22';
            delete process.env.VIGIA_CENTRAL_CONTROLE;
            const alvos = vigia.alvosDoEnv();
            assert.deepStrictEqual(alvos, [{ host: '203.0.113.10', porta: 22 }]);
            assert.deepStrictEqual(vigia.controleCompativel(vigia.controleDoEnv(), alvos), { host: '1.1.1.1', porta: 443 });
        } finally {
            for (const k of ['VIGIA_CENTRAL_ALVOS', 'VIGIA_CENTRAL_PORTA', 'VIGIA_CENTRAL_CONTROLE']) {
                if (salvo[k] === undefined) delete process.env[k]; else process.env[k] = salvo[k];
            }
        }
    });

    test('espelho so na mudanca e de 10 em 10 min', async () => {
        const c = cenario();
        await c.passo(true);
        const antes = c.db.escritas.total;
        await c.passo(true, 19);                  // 9,5 min
        assert.strictEqual(c.db.escritas.total, antes);
        await c.passo(true, 2);
        assert.strictEqual(c.db.escritas.total, antes + 1);
    });

    test('parseAlvos: host, host:porta, porta padrao, lixo fora', () => {
        assert.deepStrictEqual(vigia.parseAlvos('203.0.113.10, nas2:22 , -c, a b, x:99999'), [
            { host: '203.0.113.10', porta: null }, { host: 'nas2', porta: 22 },
        ]);
        assert.deepStrictEqual(vigia.parseAlvos('10.0.0.1', '8728'), [{ host: '10.0.0.1', porta: 8728 }]);
        assert.deepStrictEqual(vigia.parseAlvos(''), []);
    });

    test('flag: desligado por padrao e sem alvos', () => {
        const salvo = [process.env.VIGIA_CENTRAL_ENABLED, process.env.VIGIA_CENTRAL_ALVOS];
        try {
            delete process.env.VIGIA_CENTRAL_ENABLED;
            process.env.VIGIA_CENTRAL_ALVOS = '203.0.113.10';
            assert.strictEqual(vigia.habilitado(), false);
            process.env.VIGIA_CENTRAL_ENABLED = 'true';
            assert.strictEqual(vigia.habilitado(), true);
            process.env.VIGIA_CENTRAL_ALVOS = '';
            assert.strictEqual(vigia.habilitado(), false, 'sem alvo nao liga');
        } finally {
            if (salvo[0] === undefined) delete process.env.VIGIA_CENTRAL_ENABLED; else process.env.VIGIA_CENTRAL_ENABLED = salvo[0];
            if (salvo[1] === undefined) delete process.env.VIGIA_CENTRAL_ALVOS; else process.env.VIGIA_CENTRAL_ALVOS = salvo[1];
        }
    });

    test('timers: registrado atras da flag, enviando so para ADMINISTRADORES', () => {
        const fonte = require('node:fs').readFileSync(require.resolve('../middleware/timers'), 'utf8');
        assert.match(fonte, /if \(vigiaCentral\.habilitado\(\)\) \{[\s\S]*iniciarVigia[\s\S]*admins: ADMINISTRADORES,/);
        assert.match(fonte, /trackedSetInterval\(rodarVigia, vigiaCentral\.INTERVALO_MS\)/);
    });

    test('sonda TCP: porta aberta e porta recusada contam como resposta', async () => {
        const srv = net.createServer((s) => s.end());
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const porta = srv.address().port;
        try {
            assert.strictEqual((await vigia.sondarTcp('127.0.0.1', porta, 1000)).ok, true);
        } finally {
            await new Promise((r) => srv.close(r));
        }
        // Mesma porta, agora fechada: o host responde com RST = esta de pe.
        assert.strictEqual((await vigia.sondarTcp('127.0.0.1', porta, 1000)).ok, true);
    });
});
