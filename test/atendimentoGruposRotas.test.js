// test/atendimentoGruposRotas.test.js — rotas da fatia E5 (issue #39) pela porta real
//
// Prova pela pilha HTTP completa (config/httpApp.js):
//   - permissao `ocorrencia.lote` (acesso total passa; atendente sem extra leva 403
//     precisa_permissao; atendente com extra passa no proprio POP; socio/campo/recebedor = 403);
//   - abrir grupo (201), repetir mesma chave (200 repetido), listar filhas (?grupo_id=),
//     encerrar em lote (200);
//   - escopo de POP pela regra central: atendente restrito a OURO nao abre grupo de
//     queda de JME-PE (403 pop_negado) nem encerra mae de JME-PE (404);
//   - flag ATENDIMENTO_LEGADO_DESLIGADO (padrao desligada): ligada = 410 nas rotas
//     antigas de instalacao e escrita de chamados, GET /api/chamados segue 200,
//     e sem credencial segue 401;
//   - auditoria com corpo normalizado.
'use strict';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

function eventosIniciais() {
    const sessoesEventos = {};
    const eventosAtual = {};
    const cadContratos = {};
    const cadClientes = {};
    // 12 clientes fora na PON 0/7/2 do POP JME-PE
    for (let i = 1; i <= 12; i++) {
        sessoesEventos[`jme${i}`] = { login: `jme.cli${i}`, contrato_id: `kj${i}`, pop: 'JME-PE', pon: '0/7/2', voltou_em: null, em_massa: true };
        eventosAtual[`jme.cli${i}`] = { id: `jme${i}`, caiu_em: '2026-12-13T14:50:00.000Z', voltou_em: null };
        cadContratos[`kj${i}`] = { cliente_id: `cj${i}`, pop_id: '1' };
        cadClientes[`cj${i}`] = { nome: `Cliente JME ${i}` };
    }
    // 3 clientes fora na PON 0/8/1 do POP OURO-PE
    for (let i = 1; i <= 3; i++) {
        sessoesEventos[`ouro${i}`] = { login: `ouro.cli${i}`, contrato_id: `ko${i}`, pop: 'OURO-PE', pon: '0/8/1', voltou_em: null, em_massa: false };
        eventosAtual[`ouro.cli${i}`] = { id: `ouro${i}`, caiu_em: '2026-12-13T14:50:00.000Z', voltou_em: null };
        cadContratos[`ko${i}`] = { cliente_id: `co${i}`, pop_id: '2' };
        cadClientes[`co${i}`] = { nome: `Cliente OURO ${i}` };
    }
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME-PE' }, 2: { id: 2, pop: 'OURO-PE' } },
        sessoes_agora: { atual: { lido_em: '2026-12-13T14:58:00.000Z', eventos: eventosAtual } },
        sessoes_eventos: sessoesEventos,
        cad_contratos: cadContratos,
        cad_clientes: cadClientes,
        chamados: { ch1: { numero: '5581999990001@c.us', status: 'aberto', motivo: 'Sem internet' } },
        novos_clientes: { ni1: { nome: 'Novo', status: 'pendente', cadastrado_em: '2026-12-13T10:00:00.000Z' } },
        instalacoes_agendadas: { ia1: { nome: 'Agendado', status: 'agendado', data: '2026-12-14' } },
    };
}

const db = criarFirestoreFalso(eventosIniciais());
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const { catalogo } = require('../config/papeis');
const CFG = require('../services/atendimento/config');
const rede = require('../services/gestao/rede');
const popNome = require('../services/popNome');

let silencio, app, admin, atendente, atendLote, atendOuroLote, socio, campo, recebedor;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento'] });
    admin = await H.gravarUsuario(db, { login: 'admin-e5', papeis: ['administrador'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e5', papeis: ['atendente'] });
    atendLote = await H.gravarUsuario(db, { login: 'atend-lote-e5', papeis: ['atendente'], extras: ['ocorrencia.lote'] });
    atendOuroLote = await H.gravarUsuario(db, { login: 'atend-ouro-e5', papeis: ['atendente'], extras: ['ocorrencia.lote'], pops: ['OURO'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e5', papeis: ['socio_pop'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e5', papeis: ['tecnico_campo'] });
    recebedor = await H.gravarUsuario(db, { login: 'rec-e5', papeis: ['recebedor'] });
});
after(() => {
    delete process.env.ATENDIMENTO_LEGADO_DESLIGADO;
    silencio.restaurar();
});
beforeEach(() => {
    process.env.ATENDIMENTO_V2_ENABLED = 'true';
    delete process.env.ATENDIMENTO_LEGADO_DESLIGADO;
    CFG._limparCache();
    rede._limparCacheAbertas();
    popNome.limparCache(db);
});

const chamar = (metodo, caminho, u, corpo) => {
    const r = H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`);
    return corpo === undefined ? r : r.send(corpo);
};
const esperar = () => new Promise((ok) => setTimeout(ok, 30));

describe('permissoes e flag ATENDIMENTO_V2_ENABLED na E5', () => {
    test('ocorrencia.lote no catalogo (filtra_pop e pedivel); quem nao tem leva 403', async () => {
        const cat = Object.fromEntries(catalogo().permissoes.map((p) => [p.id, p]));
        assert.ok(cat['ocorrencia.lote']);
        assert.strictEqual(cat['ocorrencia.lote'].filtra_pop, true);
        assert.strictEqual(cat['ocorrencia.lote'].pedivel, true);

        const corpo = { chave: 'perm-e5-0001', pon: '0/7/2' };
        const semExtra = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendente, corpo);
        assert.strictEqual(semExtra.status, 403);
        assert.strictEqual(semExtra.body.codigo, 'precisa_permissao');
        assert.strictEqual(semExtra.body.permissao, 'ocorrencia.lote');
        assert.strictEqual(semExtra.body.pedido_possivel, true);

        for (const u of [socio, campo, recebedor]) {
            assert.strictEqual((await chamar('post', '/api/atendimento/ocorrencias/grupo', u, corpo)).status, 403, u.login);
        }
    });

    test('ATENDIMENTO_V2_ENABLED desligada = 503 nas rotas de grupo', async () => {
        process.env.ATENDIMENTO_V2_ENABLED = 'false';
        const r1 = await chamar('post', '/api/atendimento/ocorrencias/grupo', admin, { chave: 'flag-off-001', pon: '0/7/2' });
        assert.strictEqual(r1.status, 503);
        assert.strictEqual(r1.body.codigo, 'atendimento_desligado');
        const r2 = await chamar('post', '/api/atendimento/ocorrencias/x1/encerrar-lote', admin, { versao: 1, solucao: 'ok ok' });
        assert.strictEqual(r2.status, 503);
    });
});

describe('fluxo HTTP completo: grupo, repeticao, escopo de POP e encerrar em lote', () => {
    let maeJmeId;

    test('abrir grupo na PON 0/7/2 (201), repetir mesma chave (200), listar filhas e auditar corpo normalizado', async () => {
        const corpo = { chave: 'rota-grupo-001', pon: '0/7/2', lixo_extra: 'nao entra' };
        const r1 = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendLote, corpo);
        assert.strictEqual(r1.status, 201, JSON.stringify(r1.body));
        assert.strictEqual(r1.body.repetido, false);
        assert.strictEqual(r1.body.ocorrencia.eh_grupo, true);
        assert.deepStrictEqual(r1.body.resumo, { total_afetados: 12, filhas_criadas: 12, ignoradas_duplicadas: 0, ignoradas: 0 });
        maeJmeId = r1.body.ocorrencia.id;

        // Repeticao idempotente
        const r2 = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendLote, corpo);
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(r2.body.repetido, true);
        assert.strictEqual(r2.body.ocorrencia.id, maeJmeId);

        // Lista filtrada por grupo_id
        const lista = await chamar('get', `/api/atendimento/ocorrencias?grupo_id=${maeJmeId}`, atendente);
        assert.strictEqual(lista.status, 200);
        assert.strictEqual(lista.body.itens.length, 12);

        await esperar();
        const reg = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/atendimento/ocorrencias/grupo' && d.resultado === 'ok');
        assert.ok(reg, 'abertura de grupo auditada');
        assert.strictEqual(reg.corpo.lixo_extra, undefined, 'corpo normalizado');
        assert.strictEqual(reg.alvo.ocorrencia, maeJmeId);
        assert.strictEqual(reg.alvo.grupo_alvo, '0/7/2');
    });

    test('escopo: atendente restrito a OURO nao abre grupo de JME-PE (403) nem encerra mae de JME-PE (404), mas abre do proprio POP', async () => {
        const negPon = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendOuroLote, { chave: 'ouro-jme-pon1', pon: '0/7/2' });
        assert.strictEqual(negPon.status, 403);
        assert.strictEqual(negPon.body.codigo, 'pop_negado');

        const negPop = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendOuroLote, { chave: 'ouro-jme-pop1', por: 'pop', pop: 'JME' });
        assert.strictEqual(negPop.status, 403);
        assert.strictEqual(negPop.body.codigo, 'pop_negado');

        const negEnc = await chamar('post', `/api/atendimento/ocorrencias/${maeJmeId}/encerrar-lote`, atendOuroLote, { versao: 1, solucao: 'Tentando fechar outro POP' });
        assert.strictEqual(negEnc.status, 404);
        assert.strictEqual(db._doc('atd_ocorrencias', maeJmeId).status, 'aberta', 'mae de JME nao foi fechada');

        // Proprio POP (OURO-PE) funciona
        const okOuro = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendOuroLote, { chave: 'ouro-ok-0001', pon: '0/8/1' });
        assert.strictEqual(okOuro.status, 201, JSON.stringify(okOuro.body));
        assert.strictEqual(okOuro.body.ocorrencia.pop, 'OURO-PE');
        assert.strictEqual(okOuro.body.resumo.filhas_criadas, 3);

        // Segunda pessoa tentando abrir grupo na mesma PON aberta = 409 grupo_ja_aberto com id da mae
        const dup = await chamar('post', '/api/atendimento/ocorrencias/grupo', atendLote, { chave: 'jme-dup-0001', pon: '0/7/2' });
        assert.strictEqual(dup.status, 409, JSON.stringify(dup.body));
        assert.strictEqual(dup.body.codigo, 'grupo_ja_aberto');
        assert.strictEqual(dup.body.ocorrencia_id, maeJmeId);

        // Tentar encerrar ou cancelar a mae com filhas abertas via /status = 409 use_encerrar_lote
        const blqEnc = await chamar('post', `/api/atendimento/ocorrencias/${maeJmeId}/status`, atendLote, {
            versao: 1, status: 'encerrada', solucao: 'Tentando fechar sem lote',
        });
        assert.strictEqual(blqEnc.status, 409);
        assert.strictEqual(blqEnc.body.codigo, 'use_encerrar_lote');
        const blqCan = await chamar('post', `/api/atendimento/ocorrencias/${maeJmeId}/status`, atendLote, {
            versao: 1, status: 'cancelada', motivo: 'Tentando cancelar sem lote',
        });
        assert.strictEqual(blqCan.status, 409);
        assert.strictEqual(blqCan.body.codigo, 'use_encerrar_lote');

        // Encerrar em lote por usuario restrito a OURO ignora filha de outro POP (fora_do_escopo)
        const maeOuroId = okOuro.body.ocorrencia.id;
        const filhaOuro0 = okOuro.body.filhas[0].id;
        await db.collection('atd_ocorrencias').doc(filhaOuro0).update({ pop_id: '1', pop: 'JME-PE' });
        const encOuro = await chamar('post', `/api/atendimento/ocorrencias/${maeOuroId}/encerrar-lote`, atendOuroLote, {
            versao: 1, solucao: 'OURO restabelecido',
        });
        assert.strictEqual(encOuro.status, 200, JSON.stringify(encOuro.body));
        assert.strictEqual(encOuro.body.encerradas, 2);
        assert.strictEqual(encOuro.body.fora_do_escopo, 1);
        assert.strictEqual(db._doc('atd_ocorrencias', filhaOuro0).status, 'aberta', 'filha de JME nao foi fechada por usuario de OURO');
    });

    test('encerrar em lote pela rota fecha filhas abertas e mantem ja encerradas', async () => {
        const lista = await chamar('get', `/api/atendimento/ocorrencias?grupo_id=${maeJmeId}`, atendente);
        const primeiraFilha = lista.body.itens[0];
        // Encerra 1 filha antes
        const f1 = await chamar('post', `/api/atendimento/ocorrencias/${primeiraFilha.id}/status`, atendente, {
            versao: 1, status: 'encerrada', solucao: 'Ja resolvida individualmente',
        });
        assert.strictEqual(f1.status, 200);

        const enc = await chamar('post', `/api/atendimento/ocorrencias/${maeJmeId}/encerrar-lote`, atendLote, {
            versao: 1, solucao: 'Link da PON 0/7/2 restabelecido',
        });
        assert.strictEqual(enc.status, 200, JSON.stringify(enc.body));
        assert.strictEqual(enc.body.encerradas, 11);
        assert.strictEqual(enc.body.ja_fechadas, 1);
        assert.strictEqual(enc.body.total_filhas, 12);
        assert.strictEqual(db._doc('atd_ocorrencias', primeiraFilha.id).solucao, 'Ja resolvida individualmente');
    });

    test('rotas /status e /encerrar-lote devolvem 409 grupo_montando e 409 retry_lote', async () => {
        // Simula mae em estado_grupo: 'montando' no banco
        await db.collection('atd_ocorrencias').doc('mae_montando_rota').set({
            protocolo: '2026-990001',
            eh_grupo: true,
            estado_grupo: 'montando',
            grupo_id: null,
            pop_id: '1',
            pop: 'JME-PE',
            status: 'aberta',
            em_aberto: true,
            versao: 1,
        });
        const rStatus = await chamar('post', '/api/atendimento/ocorrencias/mae_montando_rota/status', atendLote, {
            versao: 1, status: 'encerrada', solucao: 'Tentando fechar montando',
        });
        assert.strictEqual(rStatus.status, 409);
        assert.strictEqual(rStatus.body.codigo, 'grupo_montando');
        assert.match(rStatus.body.erro, /repita a abertura para completar/i);

        const rLote = await chamar('post', '/api/atendimento/ocorrencias/mae_montando_rota/encerrar-lote', atendLote, {
            versao: 1, solucao: 'Tentando lote montando',
        });
        assert.strictEqual(rLote.status, 409);
        assert.strictEqual(rLote.body.codigo, 'grupo_montando');
        assert.match(rLote.body.erro, /repita a abertura para completar/i);

        // Simula mae completa com 1 filha em status anomalo -> 409 retry_lote mantendo a mae aberta
        await db.collection('atd_ocorrencias').doc('mae_retry_rota').set({
            protocolo: '2026-990002',
            eh_grupo: true,
            estado_grupo: 'completo',
            grupo_id: null,
            pop_id: '1',
            pop: 'JME-PE',
            status: 'aberta',
            em_aberto: true,
            versao: 1,
        });
        await db.collection('atd_ocorrencias').doc('mae_retry_rota-f001').set({
            protocolo: '2026-990003',
            eh_grupo: false,
            grupo_id: 'mae_retry_rota',
            pop_id: '1',
            pop: 'JME-PE',
            status: 'status_estranho',
            em_aberto: true,
            versao: 1,
        });
        const rRetry = await chamar('post', '/api/atendimento/ocorrencias/mae_retry_rota/encerrar-lote', atendLote, {
            versao: 1, solucao: 'Link restaurado',
        });
        assert.strictEqual(rRetry.status, 409);
        assert.strictEqual(rRetry.body.codigo, 'retry_lote');
        assert.strictEqual(rRetry.body.puladas, 1);
        assert.deepStrictEqual(rRetry.body.puladas_ids, ['mae_retry_rota-f001']);
        assert.strictEqual(db._doc('atd_ocorrencias', 'mae_retry_rota').status, 'aberta');
    });
});

describe('Cenario: Legado desligado (ATENDIMENTO_LEGADO_DESLIGADO)', () => {
    const ROTAS_LEITURA_200 = [
        ['get', '/api/chamados'],
        ['head', '/api/chamados'],
        ['get', '/api/instalacoes'],
        ['head', '/api/instalacoes'],
        ['get', '/api/instalacoes-agendadas'],
        ['head', '/api/instalacoes-agendadas'],
    ];

    const ROTAS_410 = [
        ['post', '/api/chamados/ch1/assumir'],
        ['post', '/api/chamados/ch1/fechar'],
        ['post', '/api/conversas/5581999990001/chamado'],
        ['put', '/api/instalacoes/ni1'],
        ['post', '/api/instalacoes/ni1/confirmar'],
        ['post', '/api/instalacoes/ni1/finalizar'],
        ['delete', '/api/instalacoes/ni1'],
        ['post', '/api/instalacoes-agendadas/ia1/confirmar'],
        ['post', '/api/instalacoes-agendadas/ia1/concluir'],
        ['post', '/api/instalacoes-agendadas/ia1/cancelar'],
    ];

    test('desligada por padrao: rotas antigas continuam 200', async () => {
        delete process.env.ATENDIMENTO_LEGADO_DESLIGADO;
        for (const [m, c] of ROTAS_LEITURA_200) {
            const r = await chamar(m, c, admin);
            assert.strictEqual(r.status, 200, `${m} ${c} deveria continuar 200 com flag desligada`);
        }
        for (const [m, c] of ROTAS_410) {
            const r = await chamar(m, c, admin, {});
            assert.strictEqual(r.status, 200, `${m} ${c} deveria continuar 200 com flag desligada`);
        }
    });

    test('ATENDIMENTO_LEGADO_DESLIGADO=true: escrita responde 410 e leitura (GET/HEAD/OPTIONS) de chamados e instalacoes continua ativa', async () => {
        process.env.ATENDIMENTO_LEGADO_DESLIGADO = 'true';
        const audAntes = db._docs('auditoria').length;

        // Leitura (GET e HEAD) continua 200 tanto em chamados quanto em instalacoes
        for (const [m, c] of ROTAS_LEITURA_200) {
            const r = await chamar(m, c, atendente);
            assert.strictEqual(r.status, 200, `${m} ${c} deveria continuar 200`);
        }
        // OPTIONS em instalacoes tambem nao leva 410 (CORS preflight)
        const optInst = await H.req(app, 'options', '/api/instalacoes').set('Origin', 'http://localhost:5173');
        assert.notStrictEqual(optInst.status, 410);

        for (const [m, c] of ROTAS_410) {
            const r = await chamar(m, c, admin, {});
            assert.strictEqual(r.status, 410, `${m} ${c} deveria responder 410`);
            assert.strictEqual(r.body.ok, false);
            assert.strictEqual(r.body.codigo, 'rota_desativada');
            assert.ok(r.body.substituta, `${m} ${c} deve apontar rota substituta`);

            // Sem credencial continua 401 (nunca 410 antes da autenticacao)
            const anon = await H.req(app, m, c).send({});
            assert.strictEqual(anon.status, 401, `${m} ${c} sem token deve ser 401`);
        }

        await esperar();
        assert.strictEqual(db._docs('auditoria').length, audAntes, '410 antes da porta nao grava auditoria');
    });
});
