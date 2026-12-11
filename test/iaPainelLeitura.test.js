// test/iaPainelLeitura.test.js
// Issue #13 (fatia 0): a IA le o que o painel mostra, SO LEITURA, no escopo de
// POP de quem pergunta. Tudo falso: Firestore em memoria, SGP/OLT de mentira,
// API do Claude roteirizada. Nada aqui chama servico real.
'use strict';

// Sem Firebase: nada deste teste (nem das ferramentas) pode carregar firebase-admin,
// que no CI nao tem o @google-cloud/firestore. O ultimo teste confere isso.
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFerramentas, FERRAMENTAS } = require('../services/iaWhatsapp/ferramentas');
const { criarAgente } = require('../services/iaWhatsapp/agente');
const { criarIaPainel } = require('../services/iaWhatsapp/painel');
const { resolverAcesso } = require('../config/papeis');
const popRede = require('../services/popRede');
const redeOnline = require('../services/redeOnline');
const metricas = require('../services/gestao/metricas');
const gestaoClientes = require('../services/gestao/clientes');
const escopo = require('../middleware/permissao');

const AGORA = Date.parse('2026-12-20T15:00:00Z');   // 12h em Brasilia
const ADMIN = resolverAcesso({ papeis: ['administrador'] });
const SO_OURO = resolverAcesso({ papeis: ['socio_pop'], pops: ['OURO'] });
const OURO_E_JME = resolverAcesso({ papeis: ['socio_pop'], pops: ['OURO', 'JME'] });
const SERIAL_A = '48575443000000AA';
const SERIAL_B = '48575443000000BB';

// ── SGP/OLT falsos: registram TODA chamada, para provar que nada escreve ──
// Formato do SGP: o serial vem em `phy_addr` (e o que o painel, NaoAutorizadas.jsx, le).
function fttxFalso(lista = [{ phy_addr: SERIAL_A, slot: 1, pon: 1 }, { phy_addr: SERIAL_B, slot: 2, pon: 3 }]) {
    const chamadas = [];
    const alvo = {
        fttxAtivo: () => true,
        listarNaoAutorizadas: async () => lista,
    };
    return {
        chamadas,
        stub: new Proxy(alvo, {
            get(t, nome) {
                if (typeof nome !== 'string' || !(nome in t)) {
                    // Qualquer outra funcao do fttxService (autorizarOnu, chamarFttx...) seria uma ida nao prevista.
                    return (...a) => { chamadas.push([nome, a]); throw new Error(`fttx.${nome} nao devia ser chamado`); };
                }
                return (...a) => { chamadas.push([nome, a]); return t[nome](...a); };
            },
        }),
    };
}
const sgpVigiado = () => {
    const chamadas = [];
    return new Proxy({ chamadas }, {
        get(t, nome) {
            if (nome === 'chamadas') return chamadas;
            return (...a) => { chamadas.push(nome); throw new Error(`sgp.${String(nome)} nao devia ser chamado`); };
        },
    });
};
const oltVigiada = () => {
    const chamadas = [];
    return new Proxy({ chamadas }, {
        get(t, nome) {
            if (nome === 'chamadas') return chamadas;
            return (...a) => { chamadas.push(nome); throw new Error(`olt.${String(nome)} nao devia ser chamada`); };
        },
    });
};

const evento = (id, pop, pon, extra = {}) => ({
    id, login: `cli.${id}`, contrato_id: `c${id}`, pop, pon, rua_provavel: `Rua ${pon} (Centro)`,
    caiu_em: '2026-12-20T14:00:00.000Z', dia: '2026-12-20', ...extra,
});

function seed() {
    const clientes = {};
    for (let i = 0; i < 300; i++) {
        clientes[`v${String(i).padStart(3, '0')}`] = { nome: `Cliente Vencido ${i}`, status: 'pendente', dia_vencimento: 10, cpf: '12345678900', telefone: '81999990000' };
    }
    clientes.b1 = { nome: 'Bloqueado Um', status: 'bloqueado', dia_vencimento: 20 };
    clientes.p1 = { nome: 'Promessa Um', status: 'promessa', dia_vencimento: 30 };
    const contratos = {};
    for (let i = 0; i < 30; i++) contratos[`k${String(i).padStart(2, '0')}`] = { id_cliente: `s${i}`, pop_id: i % 2 ? '2' : '1', status: 'Suspenso' };
    contratos.k99 = { id_cliente: 's99', pop_id: '1', status: 'Ativo' };
    const sgpClientes = {};
    for (let i = 0; i < 30; i++) sgpClientes[`s${i}`] = { nome: `Suspenso ${i}`, cpfcnpj: '98765432100' };
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        config: { pon_pop: { mapa: { '1/1': '1', '2/3': '2' } } },
        sgp_espelho: { ultima_rodada: { concluida_em: '2026-12-20T06:40:00.000Z' }, sessoes: { total: 400, por_pop: { JME: 300, OURO: 100 }, atualizado_em: '2026-12-20T06:30:00.000Z' } },
        [redeOnline.COL_AGORA]: { [redeOnline.DOC_AGORA]: { lido_em: new Date(AGORA - 60_000).toISOString(), eventos: { a: { id: 'e1' }, b: { id: 'e2' }, c: { id: 'e3' } } } },
        [redeOnline.COL_EVENTOS]: {
            e1: evento('e1', 'JME', '0/1/1'),
            e2: evento('e2', 'OURO', '0/2/3'),
            e3: evento('e3', 'OURO', '0/2/3', { em_massa: true }),
            e4: evento('e4', 'JME', '0/1/1', { voltou_em: '2026-12-20T14:30:00.000Z', duracao_min: 30 }),
        },
        clientes,
        promessas: {
            pr1: { nome: 'Prometeu Ontem', status: 'pendente', data_promessa: '19/12/2026', criado_em: '2026-12-15T10:00:00Z', numero: '5581988887777@c.us' },
            pr2: { nome: 'Prometeu Hoje', status: 'pendente', data_promessa: '2026-12-20', criado_em: '2026-12-16T10:00:00Z' },
            pr3: { nome: 'Prometeu Depois', status: 'pendente', data_promessa: '2026-12-28', criado_em: '2026-12-17T10:00:00Z' },
            pr4: { nome: 'Ja Pagou', status: 'pago', data_promessa: '2026-12-01', criado_em: '2026-11-17T10:00:00Z' },
        },
        sgp_contratos: contratos,
        sgp_clientes: sgpClientes,
        sgp_titulos: {
            t1: { clienteContrato: 'k99', status: 'aberto', dataVencimento: '2026-11-10', valor: 99.9 },
            t2: { clienteContrato: 'k99', status: 'pago', dataPagamento: '2026-12-05', valorPago: 99.9 },
        },
        atd_ocorrencias: {
            o1: { protocolo: '2026-0001', status: 'aberta', em_aberto: true, pop_id: '1', pop: 'JME', cliente_nome: 'Fulano', prioridade: 'alta', setor: 'suporte', descricao: 'Liga no 81 99999-0000, CPF 123.456.789-00, sem sinal desde 10h', criada_em: '2026-12-20T10:00:00Z', prazo_em: '2026-12-20T12:00:00Z', contato: { telefone: '81999990000' } },
            o2: { protocolo: '2026-0002', status: 'aberta', em_aberto: true, pop_id: '2', pop: 'OURO', cliente_nome: 'Beltrano', criada_em: '2026-12-20T11:00:00Z', prazo_em: '2026-12-21T12:00:00Z' },
        },
        atd_os: {
            s1: { numero: 'OS-2026-0001', status: 'agendada', em_aberto: true, pop_id: '2', pop: 'OURO', cliente_nome: 'Beltrano', tecnico_nome: 'Tec', agenda_data: '2026-12-21', motivo: 'sem_conexao', criada_em: '2026-12-20T11:00:00Z' },
        },
    };
}

let db, fttx, sgp, olt, ferr;
const ENV_SALVO = { ...process.env };
beforeEach(() => {
    db = criarFirestoreFalso(seed());
    fttx = fttxFalso();
    sgp = sgpVigiado();
    olt = oltVigiada();
    popRede._limparCaches();
    metricas.limparCache();
    gestaoClientes.limparCacheContagem();
    escopo._limparCachePopPainel();
    process.env = { ...ENV_SALVO, ATENDIMENTO_V2_ENABLED: 'true', OS_ENABLED: 'true', POP_LISTA_PAINEL: 'JME' };
    delete process.env.REDE_ONLINE_ENABLED;
    ferr = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: fttx.stub } });
});
const rodar = async (nome, entrada = {}, acesso = ADMIN) => JSON.parse(await ferr.executar(nome, entrada, { acesso }));

describe('Funcionalidade: Assistente le o painel', () => {
    test('Cenario: ONUs esperando autorizacao — o admin pergunta e a IA recebe as duas com serial e porta', async () => {
        const roteiro = [
            { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'onusSemAutorizacao', input: {} }], usage: {} },
            { stop_reason: 'end_turn', content: [{ type: 'text', text: `Duas: ${SERIAL_A} na 0/1/1 e ${SERIAL_B} na 0/2/3.` }], usage: {} },
        ];
        const pedidos = [];
        const client = { messages: { create: async (r) => { pedidos.push(JSON.parse(JSON.stringify(r))); return roteiro.shift(); } } };
        const agente = criarAgente({ client, ferramentas: ferr, custo: { liberada: async () => true, registrar: async () => ({ usd: 0 }) } });
        const r = await agente.responder({ texto: 'tem ONU sem autorizacao?', contexto: { acesso: ADMIN } });

        // a ferramenta esta no pedido, com descricao que o modelo reconhece
        const def = pedidos[0].tools.find((t) => t.name === 'onusSemAutorizacao');
        assert.match(def.description, /sem autorizacao/);
        assert.match(def.description, /piscando/);
        // o resultado que volta pro modelo tem as duas, com serial e porta
        const volta = JSON.parse(pedidos[1].messages.at(-1).content[0].content);
        assert.strictEqual(volta.total, 2);
        assert.deepStrictEqual(volta.onus.map((o) => [o.serial, o.porta, o.pop]), [[SERIAL_A, '0/1/1', 'JME'], [SERIAL_B, '0/2/3', 'OURO']]);
        assert.match(r.texto, new RegExp(SERIAL_A));
        // so leu a OLT (via SGP), uma vez
        assert.deepStrictEqual(fttx.chamadas.map((c) => c[0]), ['fttxAtivo', 'listarNaoAutorizadas']);
    });

    test('Cenario: Escopo de POP — usuario restrito so ve quem esta fora no POP dele', async () => {
        const todos = await rodar('foraAgora');
        assert.strictEqual(todos.total, 3);
        const ouro = await rodar('foraAgora', {}, SO_OURO);
        assert.strictEqual(ouro.total, 2);
        const pops = ouro.grupos.flatMap((g) => g.clientes.map((c) => c.pop));
        assert.deepStrictEqual([...new Set(pops)], ['OURO']);
        assert.strictEqual(ouro.grupos[0].rua_provavel, 'Rua 0/2/3 (Centro)');
        // pedir outro POP = negado, como a rota (403 pop_negado)
        assert.strictEqual((await rodar('foraAgora', { pop: 'JME' }, SO_OURO)).fora_do_acesso, true);
        // dois POPs sem escolher = pede o POP (400 pop_obrigatorio na rota)
        const doisPops = await rodar('foraAgora', {}, OURO_E_JME);
        assert.strictEqual(doisPops.precisa_escolher_pop, true);
        assert.deepStrictEqual(doisPops.pops, ['OURO', 'JME']);
        // ONUs esperando: so a da PON do POP dele
        const onus = await rodar('onusSemAutorizacao', {}, SO_OURO);
        assert.deepStrictEqual(onus.onus.map((o) => o.serial), [SERIAL_B]);
        // ocorrencias e OS: so as do POP dele
        assert.deepStrictEqual((await rodar('ocorrenciasAbertas', {}, SO_OURO)).ocorrencias.map((o) => o.protocolo), ['2026-0002']);
        assert.deepStrictEqual((await rodar('ocorrenciasAbertas', {}, ADMIN)).ocorrencias.map((o) => o.protocolo).sort(), ['2026-0001', '2026-0002']);
        // lista de cobranca e promessas sao do POP JME: fora do acesso de quem so tem OURO
        assert.strictEqual((await rodar('clientesPorSituacao', { situacao: 'vencidos' }, SO_OURO)).fora_do_acesso, true);
        assert.strictEqual((await rodar('promessasPagamento', {}, SO_OURO)).fora_do_acesso, true);
        // numeros: so o POP dele (mesmo recorte de /api/gestao/metricas)
        const num = await rodar('numerosDoPainel', {}, SO_OURO);
        assert.deepStrictEqual(num.pops.map((p) => p.nome), ['OURO']);
    });

    test('Cenario: Nenhuma ferramenta escreve — banco, SGP e OLT intactos com todas rodando', async () => {
        const entradas = {
            onusSemAutorizacao: {}, foraAgora: {}, quedasDoDia: {}, clientesPorSituacao: { situacao: 'vencidos' },
            promessasPagamento: {}, ocorrenciasAbertas: { atrasadas: true }, ordensServicoAbertas: {}, numerosDoPainel: {},
        };
        for (const def of FERRAMENTAS.filter((f) => f.name in entradas)) {
            for (const acesso of [ADMIN, SO_OURO]) {
                const r = JSON.parse(await ferr.executar(def.name, entradas[def.name], { acesso }));
                assert.ok(r && typeof r === 'object', def.name);
            }
        }
        for (const situacao of ['inadimplentes', 'bloqueados', 'promessa', 'suspensos']) await rodar('clientesPorSituacao', { situacao });
        assert.strictEqual(Object.keys(entradas).length, 8);
        assert.strictEqual(db.escritas.total, 0, JSON.stringify(db.escritas.porColecao));
        assert.deepStrictEqual(sgp.chamadas, []);
        assert.deepStrictEqual(olt.chamadas, []);
        assert.ok(fttx.chamadas.every(([n]) => n === 'fttxAtivo' || n === 'listarNaoAutorizadas'), JSON.stringify(fttx.chamadas.map((c) => c[0])));
        // toda consulta do Firestore teve limit (regra 1 do AGENTS.md)
        assert.ok(db.consultas.every((c) => c.limite !== null && c.limite !== undefined), JSON.stringify(db.consultas.filter((c) => !c.limite)));
    });

    test('Cenario: Lista grande — 300 vencidos viram total + primeira pagina, nunca a lista inteira', async () => {
        const bruto = await ferr.executar('clientesPorSituacao', { situacao: 'vencidos' }, { acesso: ADMIN });
        const r = JSON.parse(bruto);
        assert.strictEqual(r.total, 300);
        assert.strictEqual(r.clientes.length, 20);
        assert.strictEqual(r.proximo_cursor, '20');
        assert.ok(!r.truncado);
        assert.ok(bruto.length < 6000, `resultado grande demais: ${bruto.length}`);
        // so o que o modelo precisa: nunca CPF nem telefone
        assert.doesNotMatch(bruto, /cpf|telefone|12345678900|81999990000/i);
        assert.deepStrictEqual(Object.keys(r.clientes[0]).sort(), ['dia_vencimento', 'dias_apos_vencimento', 'id', 'nome']);
        assert.strictEqual(r.clientes[0].dias_apos_vencimento, 10);
        assert.match(r.regua, /alerta do painel/);
        // a proxima pagina vem pelo cursor; a ultima nao tem cursor
        const ultima = await rodar('clientesPorSituacao', { situacao: 'vencidos', cursor: '280' });
        assert.strictEqual(ultima.clientes.length, 20);
        assert.strictEqual(ultima.proximo_cursor, null);
        // inadimplente = mais de 3 dias (regua do alerta do painel)
        const inad = await rodar('clientesPorSituacao', { situacao: 'inadimplentes' });
        assert.strictEqual(inad.total, 300);
        assert.match(inad.regua, /\+ 3 dias/);
    });
});

describe('ferramentas do painel: detalhes', () => {
    test('revisao: POP que nao resolve = erro (nunca total 0); serial de phy_addr', async () => {
        assert.deepStrictEqual(await rodar('onusSemAutorizacao', { pop: 'NAOEXISTE' }), { erro: 'POP desconhecido' });
        assert.strictEqual((await rodar('onusSemAutorizacao', { pop: 'JME' }, SO_OURO)).fora_do_acesso, true);
        const f = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: fttxFalso([{ phyAddr: 'X1', serial: 'nao', slot: 1, pon: 1 }]).stub } });
        assert.strictEqual(JSON.parse(await f.executar('onusSemAutorizacao', {}, { acesso: ADMIN })).onus[0].serial, 'X1');
    });

    test('revisao: descricao mascara 8+ digitos; suspensos sem rua', async () => {
        const bruto = await ferr.executar('ocorrenciasAbertas', {}, { acesso: ADMIN });
        assert.doesNotMatch(bruto, /99999|456\.789/);
        assert.match(bruto, /Liga no \[numero\], CPF \[numero\], sem sinal desde 10h/);
        const s = await rodar('clientesPorSituacao', { situacao: 'suspensos' });
        assert.ok(s.clientes.every((c) => !('rua' in c) && 'bairro' in c));
    });

    test('revisao: ocorrencias e OS paginam por cursor', async () => {
        const extra = {};
        for (let i = 0; i < 25; i++) extra[`x${String(i).padStart(2, '0')}`] = { protocolo: `P${i}`, status: 'aberta', em_aberto: true, pop_id: '1', criada_em: `2026-12-19T${String(i % 24).padStart(2, '0')}:00:00Z` };
        db = criarFirestoreFalso({ ...seed(), atd_ocorrencias: extra });
        ferr = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: fttx.stub } });
        const p1 = await rodar('ocorrenciasAbertas');
        assert.strictEqual(p1.ocorrencias.length, 20);
        assert.ok(p1.proximo_cursor);
        const p2 = await rodar('ocorrenciasAbertas', { cursor: p1.proximo_cursor });
        assert.strictEqual(p2.ocorrencias.length, 5);
        assert.strictEqual(p2.proximo_cursor, null);
        assert.strictEqual(new Set([...p1.ocorrencias, ...p2.ocorrencias].map((o) => o.protocolo)).size, 25);
        assert.ok('proximo_cursor' in (await rodar('ordensServicoAbertas')));
    });

    test('revisao: numeros do painel sem quedas/sinal, com sem_dado e aviso', async () => {
        const def = FERRAMENTAS.find((f) => f.name === 'numerosDoPainel');
        assert.doesNotMatch(def.description, /quedas hoje|sinal critico/);
        const r = await rodar('numerosDoPainel');
        assert.ok(Array.isArray(r.sem_dado) && r.sem_dado.includes('quedas_hoje'));
        assert.match(r.aviso, /quedasDoDia/);
        assert.ok(!('quedas_hoje' in r) && !('quedas_hoje' in r.totais));
    });

    test('revisao: falha fica 30 s no cache; cheio, sai so a entrada mais antiga', async () => {
        let t = AGORA;
        let n = 0;
        const fora = { fttxAtivo: () => true, listarNaoAutorizadas: async () => { n++; return null; } };
        const f = criarFerramentas({ db, sgp, olt, agora: () => t, painel: { fttx: fora } });
        await f.executar('onusSemAutorizacao', {}, { acesso: ADMIN });
        await f.executar('onusSemAutorizacao', {}, { acesso: ADMIN });
        assert.strictEqual(n, 1);
        t += 31_000;
        await f.executar('onusSemAutorizacao', {}, { acesso: ADMIN });
        assert.strictEqual(n, 2);

        // 61 dias distintos de quedas: a 1a sai, a 2a continua guardada.
        const lidas = [];
        const rede = { listarQuedas: async (_db, fl) => { lidas.push(fl.dia); return { dia: fl.dia, por: 'pon', total: 0, abertos: 0, em_massa: 0, grupos: [] }; } };
        const g = criarFerramentas({ db, sgp, olt, agora: () => t, painel: { gestaoRede: rede } });
        const dia = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        for (let i = 0; i < 61; i++) await g.executar('quedasDoDia', { dia: dia(i) }, { acesso: ADMIN });
        assert.strictEqual(lidas.length, 61);
        await g.executar('quedasDoDia', { dia: dia(1) }, { acesso: ADMIN });
        assert.strictEqual(lidas.length, 61);
        await g.executar('quedasDoDia', { dia: dia(0) }, { acesso: ADMIN });
        assert.strictEqual(lidas.length, 62);
    });

    test('inadimplentes: a MESMA regua do dashboard (statusService.inadimplentePeloDashboard), dita na descricao', async () => {
        const { inadimplentePeloDashboard } = require('../services/statusService');
        // dia 13 (BRT): venc 10 = 3 dias depois (vencido, ainda nao inadimplente); dia 14 = inadimplente
        const db2 = criarFirestoreFalso({ clientes: { a: { nome: 'A', status: 'pendente', dia_vencimento: 10 }, b: { nome: 'B', status: 'pendente', dia_vencimento: '20' } } });
        const em = (dia) => criarFerramentas({ db: db2, sgp, olt, agora: () => Date.parse(`2026-12-${dia}T15:00:00Z`), painel: { fttx: fttx.stub } });
        const r13 = JSON.parse(await em(13).executar('clientesPorSituacao', { situacao: 'inadimplentes' }, { acesso: ADMIN }));
        assert.strictEqual(r13.total, 0);
        assert.strictEqual(JSON.parse(await em(13).executar('clientesPorSituacao', { situacao: 'vencidos' }, { acesso: ADMIN })).total, 1);
        const r14 = JSON.parse(await em(14).executar('clientesPorSituacao', { situacao: 'inadimplentes' }, { acesso: ADMIN }));
        assert.deepStrictEqual(r14.clientes.map((c) => c.nome), ['A']);
        assert.strictEqual(inadimplentePeloDashboard({ dia_vencimento: 10 }, 13), false);
        assert.strictEqual(inadimplentePeloDashboard({ dia_vencimento: 10 }, 14), true);
        const def = FERRAMENTAS.find((f) => f.name === 'clientesPorSituacao');
        assert.match(def.description, /MAIS DE 3 DIAS/);
        assert.match(def.description, /alerta de inadimplentes do painel/);
    });

    test('POP pelo nome curto: a regra unica (popNome) resolve "ouro" e "OURO-PE" igual', async () => {
        db = criarFirestoreFalso({ ...seed(), sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } } });
        ferr = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: fttx.stub } });
        const curto = resolverAcesso({ papeis: ['socio_pop'], pops: ['OURO'] });
        assert.deepStrictEqual((await rodar('onusSemAutorizacao', {}, curto)).onus.map((o) => o.serial), [SERIAL_B]);
        assert.deepStrictEqual((await rodar('onusSemAutorizacao', { pop: 'ouro' })).onus.map((o) => o.serial), [SERIAL_B]);
        assert.deepStrictEqual((await rodar('ocorrenciasAbertas', { pop: 'OURO-PE' })).ocorrencias.map((o) => o.protocolo), ['2026-0002']);
        assert.deepStrictEqual((await rodar('ocorrenciasAbertas', {}, curto)).ocorrencias.map((o) => o.protocolo), ['2026-0002']);
        assert.strictEqual((await rodar('ocorrenciasAbertas', { pop: 'jme' }, curto)).fora_do_acesso, true);
    });

    test('sem acesso no contexto as ferramentas do painel nao enxergam nada', async () => {
        const r = JSON.parse(await ferr.executar('foraAgora', {}, {}));
        assert.strictEqual(r.fora_do_acesso, true);
        assert.strictEqual(JSON.parse(await ferr.executar('clientesPorSituacao', { situacao: 'vencidos' })).fora_do_acesso, true);
    });

    test('suspensos: copia do SGP, total + pagina, sem CPF', async () => {
        const bruto = await ferr.executar('clientesPorSituacao', { situacao: 'suspensos' }, { acesso: ADMIN });
        const r = JSON.parse(bruto);
        assert.strictEqual(r.total, 30);
        assert.strictEqual(r.clientes.length, 20);
        assert.ok(r.proximo_cursor);
        assert.doesNotMatch(bruto, /cpf|98765432100/i);
        const so = await rodar('clientesPorSituacao', { situacao: 'suspensos' }, SO_OURO);
        assert.strictEqual(so.total, 15);
        assert.ok(so.clientes.every((c) => c.pop === 'OURO'));
    });

    test('bloqueados e promessa: lista do painel, sem atraso calculado', async () => {
        assert.deepStrictEqual((await rodar('clientesPorSituacao', { situacao: 'bloqueados' })).clientes.map((c) => c.nome), ['Bloqueado Um']);
        assert.deepStrictEqual((await rodar('clientesPorSituacao', { situacao: 'promessa' })).clientes.map((c) => c.nome), ['Promessa Um']);
        assert.ok((await rodar('clientesPorSituacao', { situacao: 'xpto' })).erro);
    });

    test('promessas: vencidas, de hoje e proximas, sem telefone', async () => {
        const bruto = await ferr.executar('promessasPagamento', {}, { acesso: ADMIN });
        const r = JSON.parse(bruto);
        assert.strictEqual(r.total_pendentes, 3);
        assert.strictEqual(r.vencidas, 1);
        assert.strictEqual(r.vencem_hoje, 1);
        assert.strictEqual(r.proximas, 1);
        assert.deepStrictEqual(r.promessas.map((p) => p.data_promessa), ['2026-12-19', '2026-12-20', '2026-12-28']);
        assert.doesNotMatch(bruto, /5581988887777|numero/);
        assert.deepStrictEqual((await rodar('promessasPagamento', { quais: 'vencidas' })).promessas.map((p) => p.nome), ['Prometeu Ontem']);
    });

    test('quedas do dia: abertas e voltadas, com duracao', async () => {
        const r = await rodar('quedasDoDia', {});
        assert.strictEqual(r.dia, '2026-12-20');
        assert.strictEqual(r.total, 4);
        assert.strictEqual(r.abertos, 3);
        const jme = r.grupos.find((g) => g.grupo === '0/1/1');
        assert.ok(jme.clientes.some((c) => c.duracao_min === 30));
        assert.ok((await rodar('quedasDoDia', { dia: 'ontem' })).erro);
    });

    test('ocorrencias e OS desligadas: a ferramenta diz que esta desligada, sem ler o banco', async () => {
        process.env.ATENDIMENTO_V2_ENABLED = 'false';
        process.env.OS_ENABLED = 'false';
        const antes = db.leituras.total;
        assert.strictEqual((await rodar('ocorrenciasAbertas')).desligado, true);
        assert.strictEqual((await rodar('ordensServicoAbertas')).desligado, true);
        assert.strictEqual(db.leituras.total, antes);
    });

    test('OS abertas: campos curtos, escopo de POP', async () => {
        const r = await rodar('ordensServicoAbertas', {}, SO_OURO);
        assert.deepStrictEqual(r.ordens.map((o) => [o.numero, o.tecnico, o.agenda_data]), [['OS-2026-0001', 'Tec', '2026-12-21']]);
        assert.strictEqual((await rodar('ordensServicoAbertas', { pop: 'JME' }, SO_OURO)).fora_do_acesso, true);
    });

    test('numeros do painel: totais por POP; quem nao ve dinheiro recebe valores nulos', async () => {
        const r = await rodar('numerosDoPainel');
        assert.deepStrictEqual(r.pops.map((p) => p.nome), ['JME', 'OURO']);
        assert.strictEqual(r.totais.online, 400);
        assert.strictEqual(r.totais.inadimplentes, 1);
        assert.strictEqual(r.totais.recebido_mes, 99.9);
        const tecnico = resolverAcesso({ papeis: ['tecnico_interno'], pops: ['*'] });
        const semDinheiro = await rodar('numerosDoPainel', {}, tecnico);
        assert.strictEqual(semDinheiro.totais.recebido_mes, null);
        assert.strictEqual(semDinheiro.valores_ocultos, true);
    });

    test('ONUs: OLT so uma vez por minuto (cache), SGP fora = indisponivel, FTTH desligado = avisa', async () => {
        await rodar('onusSemAutorizacao');
        await rodar('onusSemAutorizacao', {}, SO_OURO);
        assert.strictEqual(fttx.chamadas.filter(([n]) => n === 'listarNaoAutorizadas').length, 1);
        const filtrada = await rodar('onusSemAutorizacao', { pop: 'jme' });
        assert.deepStrictEqual(filtrada.onus.map((o) => o.serial), [SERIAL_A]);

        const fora = fttxFalso(null);
        const f2 = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: fora.stub } });
        assert.strictEqual(JSON.parse(await f2.executar('onusSemAutorizacao', {}, { acesso: ADMIN })).indisponivel, 'SGP nao respondeu');
        const desligado = { fttxAtivo: () => false, listarNaoAutorizadas: async () => { throw new Error('nao devia'); } };
        const f3 = criarFerramentas({ db, sgp, olt, agora: () => AGORA, painel: { fttx: desligado } });
        assert.match(JSON.parse(await f3.executar('onusSemAutorizacao', {}, { acesso: ADMIN })).indisponivel, /desligada/);
    });

    test('cache: a mesma pergunta nao rele o Firestore', async () => {
        await rodar('foraAgora');
        const antes = db.leituras.total;
        await rodar('foraAgora');
        assert.strictEqual(db.leituras.total, antes);
    });

    test('painel: o acesso da pessoa chega ate o agente (contexto das ferramentas)', async () => {
        const chamadas = [];
        const agente = { responder: async (a) => { chamadas.push(a); return { texto: 'ok', ferramentas: [], usd: 0, passos: 0 }; } };
        const ia = criarIaPainel({
            db, env: { IA_PAINEL_ENABLED: 'true', ANTHROPIC_API_KEY: 'k' }, agente,
            custo: { liberada: async () => true, registrar: async () => ({ usd: 0 }) },
        });
        await ia.chat({ usuario: { id: 'u1' }, texto: 'quem ta fora?', acesso: SO_OURO });
        assert.strictEqual(chamadas[0].contexto.acesso, SO_OURO);
    });

    test('prompt: conhece as ferramentas novas e segue dizendo que nao escreve', () => {
        const { SYSTEM_PROMPT, SYSTEM_PROMPT_PAINEL } = require('../services/iaWhatsapp/agente');
        for (const p of [SYSTEM_PROMPT, SYSTEM_PROMPT_PAINEL]) {
            for (const nome of ['onusSemAutorizacao', 'foraAgora', 'clientesPorSituacao', 'promessasPagamento', 'ocorrenciasAbertas', 'numerosDoPainel']) {
                assert.match(p, new RegExp(nome));
            }
            assert.match(p, /so LEITURA/);
            assert.match(p, /nao autoriza nem mexe em ONU/);
            assert.match(p, /TOTAL/);
        }
    });

    test('CI: nenhum modulo do Firebase foi carregado pelas ferramentas', () => {
        const carregados = Object.keys(require.cache).filter((k) => /firebase-admin|@google-cloud[\\/]firestore|config[\\/]firebase\.js|funcoes-firebase/.test(k));
        assert.deepStrictEqual(carregados, []);
    });
});
