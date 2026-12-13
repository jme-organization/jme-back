// test/atendimentoOsLigacoesRotas.test.js — rotas da fatia E4 (issue #32) pela porta de verdade
//
// Prova:
//   - paridade com OS_ENABLED desligada: rotas novas da E4 respondem 404 sem
//     auditoria; wizard (A2), recolhimento (A1) e acoes de rede (fase D) se
//     comportam EXATAMENTE como antes (mesmo recebendo `instalacao` ou `os_id`
//     ou com REDE_EXIGE_OS=true);
//   - cenario Gherkin: cliente novo gera OS de instalacao (wizard + /instalacao),
//     mesma chave nunca gera 2 OS; erro de formato/permissao barra antes de criar
//     o contrato; POP restrito = 404;
//   - cenario Gherkin: recolhimento vira OS de retirada (/recolhimentos/:id/os) e
//     concluir fecha o recolhimento + devolve comodato na mesma transacao;
//   - cenario Gherkin: comodato na conclusao da instalacao (A5) + ofertas;
//   - cenario Gherkin: acao de rede dentro da OS (REDE_ACOES_ENABLED + REDE_EXIGE_OS):
//     reset/autorizar/MAC sem os_id = 403 exige_os; derrubar e acesso total livres;
//     com os_id = 202, job leva os_id e entra na linha do tempo da OS; OS de outro
//     contrato = 409; OS fechada = 409; OS de outro tecnico ou outro POP = 404;
//   - cenario Gherkin: diagnostico da ONU na abertura da OS de reparo pela rota;
//   - rota nova POST /api/atendimento/os/:id/fotos/revisao: permissao os.despachar,
//     POP, versao, nota, fotos_dispensadas.revisar=false com quem/quando/nota,
//     evento na linha do tempo e auditoria.
'use strict';

process.env.REDE_CONFIRMAR_ATE_MS = '200';
process.env.REDE_CONFIRMAR_CADA_MS = '10';
process.env.FTTX_CONFIRMAR_ATE_MS = '200';
process.env.FTTX_CONFIRMAR_CADA_MS = '10';
process.env.OS_DIAGNOSTICO_PRAZO_MS = '200';

const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

function cpf(base9) {
    const d = String(base9).split('').map(Number);
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    d.push(dv(9)); d.push(dv(10));
    return d.join('');
}
const fmt = (d) => `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
const CPF_PARIDADE = cpf('101202303');
const CPF_WIZARD = cpf('404505606');
const CPF_ERRO = cpf('707808909');

const checklistsVazios = () => Object.fromEntries(require('../services/atendimento/config').MOTIVOS_CHECKLIST.map((m) => [m, []]));

const db = criarFirestoreFalso({
    atd_config: { checklists: { valores: checklistsVazios(), versao: 1 } },
    sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
    planos: { p1: { nome: 'Fibra 300', valor_centavos: 9990, ativo: true, tipo: 'fibra', origem_sgp_id: '1' } },
    bases: { 1: { nome: 'JME', criado_em: '2026-01-01' } },
    rede_nas: { nas1: { nome: 'NAS-03', pops: ['1'], estado_migracao: 'sgp' } },
    sgp_contratos: {
        100: { id_contrato: 100, id_cliente: 10, pop_id: 1, contratoCentralLogin: 'central.jme' },
        103: { id_contrato: 103, id_cliente: 13, pop_id: 1, contratoCentralLogin: 'central.par' },
        200: { id_contrato: 200, id_cliente: 20, pop_id: 2, contratoCentralLogin: 'cli.ouro' },
    },
    sgp_clientes: {
        10: { id: 10, nome: 'Cliente JME', contratos: [{ id: 100, pop_id: 1, servicos: [{ id: 555, login: 'cli.jme' }] }] },
        13: { id: 13, nome: 'Cliente Par', contratos: [{ id: 103, pop_id: 1, servicos: [{ id: 558, login: 'cli.par' }] }] },
        20: { id: 20, nome: 'Cliente OURO', contratos: [{ id: 200, pop_id: 2, servicos: [{ id: 655, login: 'cli.ouro' }] }] },
    },
    sgp_onus: {
        7001: { id: 7001, login: 'cli.jme', phy_addr: '48575443AAAA0001', slot: 1, pon: 1, info_rx: '-20.1' },
        7002: { id: 7002, login: 'cli.ouro', phy_addr: '48575443AAAA0002', slot: 2, pon: 2, info_rx: '-21.0' },
        7003: { id: 7003, login: 'cli.par', phy_addr: '48575443AAAA0003', slot: 1, pon: 1, info_rx: '-19.5' },
    },
    cad_clientes: {
        c1: { nome: 'Cliente JME', cpfcnpj: cpf('123123123'), origem: 'nosso' },
        c2: { nome: 'Cliente OURO', cpfcnpj: cpf('321321321'), origem: 'nosso' },
    },
    cad_contratos: {
        k1: { cliente_id: 'c1', pop_id: '1', status: 'novo', versao: 1, autoridade_registro: 'nosso', endereco_instalacao: { logradouro: 'Rua A', numero: '10' } },
        kSgp: { cliente_id: 'c1', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'sgp', sgp_contrato_id: '100' },
        kOuro: { cliente_id: 'c2', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', sgp_contrato_id: '200' },
    },
    cad_comodato: {
        qPar: { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', tipo: 'onu', serial: 'PAR00000001', estado: 'recolhimento_aberto', versao: 1, historico: [] },
        q1: { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', tipo: 'onu', serial: 'RET00000001', estado: 'recolhimento_aberto', versao: 1, historico: [] },
        q2: { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', tipo: 'roteador', serial: 'RET00000002', estado: 'recolhimento_aberto', versao: 1, historico: [] },
    },
    cad_recolhimentos: {
        rPar: { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', comodato_ids: ['qPar'], estado: 'aberto', motivo: 'cancelamento' },
        r1: { contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', comodato_ids: ['q1', 'q2'], equipamentos: [{ serial: 'RET00000001' }], estado: 'aberto', motivo: 'cancelamento' },
        rOuro: { contrato_id: 'kOuro', cliente_id: 'c2', pop_id: '2', comodato_ids: [], estado: 'aberto', motivo: 'cancelamento' },
    },
    atd_ocorrencias: {
        oJme: {
            protocolo: '2026-000100', contrato_id: 'kSgp', cliente_id: 'c1', pop_id: '1', pop: 'JME',
            status: 'aberta', em_aberto: true, prioridade: 'normal', descricao: 'Sem sinal', os_ids: [], versao: 1,
        },
        oOuro: {
            protocolo: '2026-000200', contrato_id: 'kOuro', cliente_id: 'c2', pop_id: '2', pop: 'OURO',
            status: 'aberta', em_aberto: true, prioridade: 'normal', descricao: 'Sem sinal OURO', os_ids: [], versao: 1,
        },
    },
});
instalarFirebaseFalso(db);

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/acessoApp');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const sgpRede = require('../services/sgpRede');
const sgp = require('../services/sgpService');
const fttx = require('../services/fttxService');
const fttxDiag = require('../services/fttxDiagnostico');
const guarda = require('../services/redeGuarda');
const disjuntor = require('../services/disjuntorRede');
const armazenamento = require('../services/armazenamento');

const sgpRedeOrig = { ...sgpRede };
const sgpOrig = { ...sgp };
const fttxOrig = { ...fttx };
const fttxDiagOrig = { ...fttxDiag };

const SESSAO = { id: 'acct-1', desde: '2026-12-10 10:00:00', ip: '10.0.0.5', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };
const NOVA = { id: 'acct-2', desde: '2026-12-10 10:05:00', ip: '10.0.0.9', nas: '10.1.1.1', mac: 'AA:BB:CC:00:00:01' };

let silencio, app, dono, interno, atendente, campo, campo2, ouro, socio, fakeRede, fakeOlt;
before(async () => {
    silencio = capturarConsole();
    app = H.montarApp(db, { reais: ['atendimento', 'cadastro', 'rede', 'fttx'] });
    dono = await H.gravarUsuario(db, { login: 'dono-e4', nome: 'Dono E4', papeis: ['dono'] });
    interno = await H.gravarUsuario(db, { login: 'interno-e4', nome: 'Interno E4', papeis: ['tecnico_interno'] });
    atendente = await H.gravarUsuario(db, { login: 'atend-e4', nome: 'Atendente E4', papeis: ['atendente'] });
    campo = await H.gravarUsuario(db, { login: 'campo-e4', nome: 'Campo E4', papeis: ['tecnico_campo'] });
    campo2 = await H.gravarUsuario(db, { login: 'campo2-e4', nome: 'Campo2 E4', papeis: ['tecnico_campo'] });
    ouro = await H.gravarUsuario(db, { login: 'ouro-e4', nome: 'Ouro E4', papeis: ['tecnico_interno'], pops: ['OURO'] });
    socio = await H.gravarUsuario(db, { login: 'socio-e4', nome: 'Socio E4', papeis: ['socio_pop'] });
});

after(() => {
    Object.assign(sgpRede, sgpRedeOrig);
    Object.assign(sgp, sgpOrig);
    Object.assign(fttx, fttxOrig);
    Object.assign(fttxDiag, fttxDiagOrig);
    armazenamento._definir(null);
    silencio.restaurar();
});

async function esperarJobs() {
    const redeJobs = require('../services/redeJobs');
    const fttxJobs = require('../services/fttxJobs');
    const fim = Date.now() + 3000;
    while (Date.now() < fim) {
        const rAtivo = redeJobs.listar({ limite: 100 }).some((j) => ['aceito', 'enviado'].includes(j.estado));
        const fAtivo = fttxJobs.listar({ limite: 100 }).some((j) => ['aceito', 'enviado'].includes(j.estado));
        if (!rAtivo && !fAtivo) break;
        await new Promise((ok) => setTimeout(ok, 10));
    }
}

beforeEach(async () => {
    await esperarJobs();
    for (const [id] of db._docs('log_fttx')) await db.collection('log_fttx').doc(id).delete();
    process.env.CADASTRO_PROPRIO_ENABLED = 'true';
    process.env.ATENDIMENTO_V2_ENABLED = 'true';
    process.env.OS_ENABLED = 'true';
    process.env.REDE_ACOES_ENABLED = 'true';
    process.env.REDE_ACOES_SO_DONO = 'false';
    delete process.env.REDE_EXIGE_OS;
    delete process.env.REDE_ESCRITA_POPS;
    delete process.env.FTTX_MOTIVO_OBRIGATORIO;
    CFG._limparCache();
    guarda._reiniciar();
    disjuntor._reiniciar({ avisar: async () => {} });
    armazenamento._definir(null);

    // Fakes de SGP e OLT: nunca escrevem em sistema real.
    fakeRede = { derrubadas: 0, macs: [], mac: 'AA:BB:CC:00:00:01' };
    fakeOlt = { comandos: [], onus: [{ id: 7001, phy_addr: '48575443AAAA0001', slot: 1, pon: 1, login: 'cli.jme', info_rx: '-20.1' }] };

    sgp.sgpAtivo = () => true;
    sgpRede.sessaoDoLogin = async () => ({ online: true, sessao: fakeRede.derrubadas ? NOVA : SESSAO, sessoes: [fakeRede.derrubadas ? NOVA : SESSAO] });
    sgpRede.derrubarSessao = async () => { fakeRede.derrubadas++; return { http: 200, texto: 'Servico Desconectado' }; };
    sgpRede.servicoAoVivo = async (_c, login) => ({ servico: { id: '555', login, mac: fakeRede.mac, ip: null, grupo: 'fibra', plano: '7', tipo: 'internet' } });
    sgpRede.alterarMac = async (id, mac) => { fakeRede.macs.push({ id, mac }); fakeRede.mac = mac || ''; return { http: 200, texto: 'ok' }; };

    fttx.fttxAtivo = () => true;
    fttx.escritaHabilitada = () => true;
    fttx.acharOnu = async (id, phy) => ({ onu: { id, phy_addr: String(phy).toUpperCase(), slot: 1, pon: 1, login: 'cli.jme', info_rx: '-20.1' } });
    fttx.chamarFttx = async (caminho) => { fakeOlt.comandos.push(caminho); return { _vazio: true }; };
    fttx.listarOnus = async () => ({ onus: fakeOlt.onus });
    fttx.autorizarOnu = async (payload) => { fakeOlt.comandos.push(`autorizar:${payload.serial || ''}`); return { msg: 'ok' }; };

    fttxDiag.diagnosticar = async () => ({
        online: false, causa: 'LOS', rotulo: 'Perdeu o sinal da fibra', detalhe: 'LOS', acao: 'tecnico',
        rx: -35.2, tx: null, oltRx: null, caiuEm: '2026-12-10T12:00:00.000Z', voltouEm: null, quedaDuracaoS: 600,
    });
});

const chamar = (metodo, caminho, u, corpo = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(corpo);
const esperar = (ms = 30) => new Promise((ok) => setTimeout(ok, ms));
const hoje = () => OS.hojeBrt(Date.now());
let seq = 0;
const chave = (p = 'e4r') => `${p}-${++seq}-chave`;

function corpoWizard(doc, extra = {}) {
    return {
        chave: chave('wiz'),
        quem: { tipo: 'PF', nome: 'Joao Silva Teste', cpfcnpj: fmt(doc), celulares: ['(81) 98888-7777'] },
        onde: { cep: '55000-000', logradouro: 'Rua Nova', numero: '42', bairro: 'Centro', cidade: 'Caruaru', uf: 'PE', pop_id: '1' },
        plano: { plano_id: 'p1', vencimento_dia: 10, cobrar_pelo_painel: false, nas_id: 'nas1' },
        ...extra,
    };
}

describe('paridade com OS_ENABLED desligada', () => {
    test('rotas novas da E4 respondem 404 os_desligada sem gravar auditoria', async () => {
        process.env.OS_ENABLED = 'false';
        const antes = db._docs('auditoria').length;
        for (const [c, corpo] of [
            ['/api/atendimento/contratos/k1/instalacao', { chave: chave() }],
            ['/api/atendimento/recolhimentos/r1/os', { chave: chave() }],
            ['/api/atendimento/os/x1/fotos/revisao', { versao: 1, nota: 'ok' }],
        ]) {
            const r = await chamar('post', c, dono, corpo);
            assert.strictEqual(r.status, 404, c);
            assert.strictEqual(r.body.codigo, 'os_desligada');
        }
        await esperar();
        assert.strictEqual(db._docs('auditoria').length, antes);
    });

    test('wizard A2 com OS_ENABLED=false ignora instalacao e comporta-se exatamente como antes', async () => {
        process.env.OS_ENABLED = 'false';
        const osAntes = db._docs('atd_os').length;
        const ocAntes = db._docs('atd_ocorrencias').length;
        // Mesmo enviando `instalacao` e sem `os.despachar` (campo): o wizard ignora e cria so o contrato.
        const r = await chamar('post', '/api/cadastro/clientes', campo, corpoWizard(CPF_PARIDADE, { instalacao: true }));
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.instalacao, undefined, 'sem campo instalacao na resposta');
        assert.strictEqual(db._docs('atd_os').length, osAntes);
        assert.strictEqual(db._docs('atd_ocorrencias').length, ocAntes);
        await esperar();
        const aud = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/cadastro/clientes' && d.fase === 'intencao' && d.usuario_id === 'campo-e4');
        assert.ok(aud);
        assert.strictEqual(aud.corpo.instalacao, undefined, 'auditoria identica com flag desligada');
    });

    test('recolhimento A1 com OS_ENABLED=false conclui exatamente como antes', async () => {
        process.env.OS_ENABLED = 'false';
        const r = await chamar('post', '/api/cadastro/recolhimentos/rPar/concluir', atendente, { nota: 'entregue na loja', comodato_devolvido: true });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(db._doc('cad_recolhimentos', 'rPar').estado, 'concluido');
        assert.strictEqual(db._doc('cad_comodato', 'qPar').estado, 'devolvido');
    });

    test('acoes de rede da fase D com OS_ENABLED=false ignoram os_id e exige_os', async () => {
        process.env.OS_ENABLED = 'false';
        process.env.REDE_EXIGE_OS = 'true';
        // GET /api/rede/servico nao traz exige_os
        const s = await chamar('get', '/api/rede/servico/100', interno);
        assert.strictEqual(s.status, 200, JSON.stringify(s.body));
        assert.strictEqual(s.body.exige_os, undefined);
        // Reset ONU passa sem os_id (e com os_id inexistente tambem ignora; chave os_id omitida como na develop)
        const rst = await chamar('post', '/api/fttx/operacao', interno, { comando: 'resetar', onuId: 7003, phyAddr: '48575443AAAA0003', os_id: 'inexistente' });
        assert.strictEqual(rst.status, 202, JSON.stringify(rst.body));
        assert.strictEqual(Object.hasOwn(rst.body.job, 'os_id'), false);
        // Trocar MAC passa sem os_id
        const mac = await chamar('post', '/api/rede/servico/mac', interno, { contratoId: '103', login: 'cli.par', mac: '02:11:22:33:44:55', confirmacao: '4455', motivo: 'troca paridade' });
        assert.strictEqual(mac.status, 202, JSON.stringify(mac.body));
        assert.strictEqual(Object.hasOwn(mac.body.job, 'os_id'), false);
        // Derrubar sessao passa sem os_id
        const der = await chamar('post', '/api/rede/sessao/derrubar', interno, { contratoId: '103', login: 'cli.par', motivo: 'paridade' });
        assert.strictEqual(der.status, 202, JSON.stringify(der.body));
        assert.strictEqual(Object.hasOwn(der.body.job, 'os_id'), false);
        await esperarJobs();
        assert.strictEqual(Object.hasOwn(db._doc('log_fttx', rst.body.job.id), 'os_id'), false);
        assert.strictEqual(Object.hasOwn(db._doc('log_rede', mac.body.job.id), 'os_id'), false);
        assert.strictEqual(Object.hasOwn(db._doc('log_rede', der.body.job.id), 'os_id'), false);
    });
});

describe('Cenario: cliente novo gera OS de instalacao (rotas)', () => {
    test('wizard com instalacao gera ocorrencia + OS; repetir mesma chave devolve a MESMA OS (nunca duas)', async () => {
        const payload = corpoWizard(CPF_WIZARD, {
            instalacao: { tecnico_id: 'campo-e4', data: hoje(), janela: 'manha', descricao: 'Instalar fibra' },
        });
        const r1 = await chamar('post', '/api/cadastro/clientes', interno, payload);
        assert.strictEqual(r1.status, 201, JSON.stringify(r1.body));
        assert.strictEqual(r1.body.instalacao.ok, true);
        assert.strictEqual(r1.body.instalacao.repetido, false);
        assert.strictEqual(r1.body.instalacao.os.status, 'agendada');
        assert.ok(r1.body.instalacao.ocorrencia.protocolo);

        const osAntes = db._docs('atd_os').length;
        const ocAntes = db._docs('atd_ocorrencias').length;
        const r2 = await chamar('post', '/api/cadastro/clientes', interno, payload);
        assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
        assert.strictEqual(r2.body.repetido, true);
        assert.strictEqual(r2.body.instalacao.ok, true);
        assert.strictEqual(r2.body.instalacao.repetido, true);
        assert.strictEqual(r2.body.instalacao.os.id, r1.body.instalacao.os.id);
        assert.strictEqual(db._docs('atd_os').length, osAntes, 'wizard repetido nunca gera 2 OS');
        assert.strictEqual(db._docs('atd_ocorrencias').length, ocAntes);

        // Contrato novo para cliente existente tambem gera OS de instalacao com a mesma idempotencia
        const p2 = {
            chave: chave('wiz-k2'),
            onde: { cep: '55000-000', logradouro: 'Rua B', numero: '99', bairro: 'Centro', cidade: 'Caruaru', uf: 'PE', pop_id: '1' },
            plano: { plano_id: 'p1', vencimento_dia: 10, cobrar_pelo_painel: false, nas_id: 'nas1' },
            instalacao: true,
        };
        const k2a = await chamar('post', '/api/cadastro/clientes/c1/contratos', interno, p2);
        assert.strictEqual(k2a.status, 201, JSON.stringify(k2a.body));
        assert.strictEqual(k2a.body.instalacao.ok, true);
        assert.strictEqual(k2a.body.instalacao.os.status, 'aberta');
        const k2b = await chamar('post', '/api/cadastro/clientes/c1/contratos', interno, p2);
        assert.strictEqual(k2b.status, 200);
        assert.strictEqual(k2b.body.instalacao.repetido, true);
        assert.strictEqual(k2b.body.instalacao.os.id, k2a.body.instalacao.os.id);
    });

    test('wizard recusa instalacao invalida ou sem os.despachar ANTES de criar contrato', async () => {
        const contAntes = db._docs('cad_contratos').length;
        // Tecnico de campo nao tem os.despachar -> 403 antes de criar o contrato
        const semPerm = await chamar('post', '/api/cadastro/clientes', campo, corpoWizard(CPF_ERRO, { instalacao: true }));
        assert.strictEqual(semPerm.status, 403);
        assert.strictEqual(semPerm.body.codigo, 'instalacao_sem_permissao');
        // Agenda sem tecnico -> 400 antes de criar o contrato
        const ruim = await chamar('post', '/api/cadastro/clientes', interno, corpoWizard(CPF_ERRO, { instalacao: { data: hoje(), janela: 'manha' } }));
        assert.strictEqual(ruim.status, 400);
        assert.strictEqual(ruim.body.codigo, 'instalacao_invalida');
        assert.strictEqual(db._docs('cad_contratos').length, contAntes, 'nenhum contrato criado');
    });

    test('POST /api/atendimento/contratos/:id/instalacao: despacho, idempotencia, POP e permissao', async () => {
        assert.strictEqual((await chamar('post', '/api/atendimento/contratos/k1/instalacao', campo, { chave: chave() })).status, 403);
        assert.strictEqual((await chamar('post', '/api/atendimento/contratos/k1/instalacao', ouro, { chave: chave() })).status, 404, 'POP de fora');
        const c = chave('inst');
        const r1 = await chamar('post', '/api/atendimento/contratos/k1/instalacao', atendente, { chave: c, tecnico_id: 'campo-e4', data: hoje(), janela: 'tarde' });
        assert.strictEqual(r1.status, 201, JSON.stringify(r1.body));
        assert.strictEqual(r1.body.os.motivo, 'instalacao');
        const r2 = await chamar('post', '/api/atendimento/contratos/k1/instalacao', atendente, { chave: c, tecnico_id: 'campo-e4', data: hoje(), janela: 'tarde' });
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(r2.body.repetido, true);
        assert.strictEqual(r2.body.os.id, r1.body.os.id);

        // Concluir informando comodato (cenario Comodato na instalacao pela rota)
        const id = r1.body.os.id;
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/checkin`, campo, { versao: 1 })).status, 200);
        const fim = await chamar('post', `/api/atendimento/os/${id}/concluir`, campo, {
            versao: 2, servico_prestado: 'Fibra instalada',
            comodato: [{ tipo: 'onu', serial: 'ZTEG5555AAAA', modelo: 'F601' }],
        });
        assert.strictEqual(fim.status, 200, JSON.stringify(fim.body));
        assert.strictEqual(fim.body.comodato[0].ok, true);
        assert.strictEqual(db._doc('cad_comodato', fim.body.comodato[0].item.id).serial, 'ZTEG5555AAAA');
        assert.deepStrictEqual(fim.body.ofertas.ativar_contrato, { contrato_id: 'k1', versao: 1 });
    });
});

describe('Cenario: recolhimento vira OS (rotas)', () => {
    test('POST /api/atendimento/recolhimentos/:id/os + concluir fecha recolhimento e devolve comodato', async () => {
        assert.strictEqual((await chamar('post', '/api/atendimento/recolhimentos/r1/os', campo, { chave: chave() })).status, 403);
        assert.strictEqual((await chamar('post', '/api/atendimento/recolhimentos/r1/os', ouro, { chave: chave() })).status, 404, 'POP de fora');
        const g = await chamar('post', '/api/atendimento/recolhimentos/r1/os', atendente, { chave: chave('rec'), tecnico_id: 'campo-e4', data: hoje(), janela: 'manha' });
        assert.strictEqual(g.status, 201, JSON.stringify(g.body));
        assert.strictEqual(g.body.os.motivo, 'recolhimento');
        assert.strictEqual(g.body.os.recolhimento_id, 'r1');

        // Com OS_ENABLED=true e OS de retirada aberta, a rota da A1 recusa (409 recolhimento_com_os)
        const a1Bloq = await chamar('post', '/api/cadastro/recolhimentos/r1/concluir', atendente, { nota: 'tentativa pela A1', comodato_devolvido: true });
        assert.strictEqual(a1Bloq.status, 409, JSON.stringify(a1Bloq.body));
        assert.strictEqual(a1Bloq.body.codigo, 'recolhimento_com_os');
        assert.strictEqual(a1Bloq.body.os_id, g.body.os.id);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'aberto');
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'recolhimento_aberto');

        const id = g.body.os.id;
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/checkin`, campo, { versao: 1 })).status, 200);
        const fim = await chamar('post', `/api/atendimento/os/${id}/concluir`, campo, { versao: 2, comodato_devolvido: ['q1'], servico_prestado: 'ONU retirada' });
        assert.strictEqual(fim.status, 200, JSON.stringify(fim.body));
        assert.deepStrictEqual(fim.body.recolhimento.comodato_devolvidos, ['q1']);
        assert.strictEqual(db._doc('cad_recolhimentos', 'r1').estado, 'concluido');
        assert.strictEqual(db._doc('cad_comodato', 'q1').estado, 'devolvido');
        assert.strictEqual(db._doc('cad_comodato', 'q2').estado, 'recolhimento_aberto');
    });
});

describe('Cenario: diagnostico na abertura (rotas)', () => {
    test('POST /api/atendimento/ocorrencias/:id/os com motivo reparo grava estado da ONU e evento', async () => {
        const r = await chamar('post', '/api/atendimento/ocorrencias/oJme/os', atendente, { chave: chave('diag'), motivo: 'reparo' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.os.diagnostico.causa, 'LOS');
        assert.strictEqual(r.body.os.diagnostico.online, false);
        assert.strictEqual(r.body.os.diagnostico.rx, -35.2);
        const v = await chamar('get', `/api/atendimento/os/${r.body.os.id}`, atendente);
        assert.ok(v.body.eventos.some((e) => e.tipo === 'diagnostico' && e.causa === 'LOS'));
    });
});

describe('Cenario: acao de rede dentro da OS (REDE_ACOES_ENABLED + REDE_EXIGE_OS)', () => {
    async function abrirOs(tecnico, oid = 'oJme') {
        const g = await chamar('post', `/api/atendimento/ocorrencias/${oid}/os`, atendente, {
            chave: chave('rede-os'), motivo: 'reparo', tecnico_id: tecnico.login, data: hoje(), janela: 'manha',
        });
        assert.strictEqual(g.status, 201, JSON.stringify(g.body));
        const id = g.body.os.id;
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/checkin`, tecnico, { versao: 1 })).status, 200);
        return id;
    }

    test('com exige_os ligado: sem os_id recusa (403 exige_os); com os_id leva os_id e entra na linha do tempo', async () => {
        process.env.REDE_EXIGE_OS = 'true';
        // GET /api/rede/servico anuncia exige_os para tecnico e vazio para dono
        const prevTec = await chamar('get', '/api/rede/servico/100', interno);
        assert.strictEqual(prevTec.status, 200);
        assert.deepStrictEqual(prevTec.body.exige_os, ['rede.autorizar_onu', 'rede.reset_onu', 'rede.desautorizar_onu', 'rede.trocar_mac']);
        const prevDono = await chamar('get', '/api/rede/servico/100', dono);
        assert.deepStrictEqual(prevDono.body.exige_os, []);

        // Sem os_id: reset ONU, trocar MAC e autorizar ONU recusados (403 exige_os) sem chamar OLT/SGP
        const semReset = await chamar('post', '/api/fttx/operacao', campo, { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001' });
        assert.strictEqual(semReset.status, 403);
        assert.strictEqual(semReset.body.codigo, 'exige_os');
        const semMac = await chamar('post', '/api/rede/servico/mac', interno, { contratoId: '100', login: 'cli.jme', mac: '02:AA:BB:CC:DD:EE', confirmacao: 'DDEE', motivo: 'troca roteador' });
        assert.strictEqual(semMac.status, 403);
        assert.strictEqual(semMac.body.codigo, 'exige_os');
        const semAut = await chamar('post', '/api/fttx/autorizar', interno, { serial: '48575443BBBB0009', slot: 1, pon: 1, contratoId: '100', motivo: 'instalacao nova' });
        assert.strictEqual(semAut.status, 403);
        assert.strictEqual(semAut.body.codigo, 'exige_os');
        assert.strictEqual(fakeOlt.comandos.length, 0);
        assert.strictEqual(fakeRede.macs.length, 0);

        // Derrubar sessao nunca exige OS; dono (acesso total) nunca exige OS
        const derLivre = await chamar('post', '/api/rede/sessao/derrubar', campo, { contratoId: '100', login: 'cli.jme', motivo: 'sem internet' });
        assert.strictEqual(derLivre.status, 202, JSON.stringify(derLivre.body));
        assert.strictEqual(Object.hasOwn(derLivre.body.job, 'os_id'), false);
        await esperarJobs();
        guarda._reiniciar();

        const rstDono = await chamar('post', '/api/fttx/operacao', dono, { comando: 'resetar', onuId: 7002, phyAddr: '48575443AAAA0002' });
        assert.strictEqual(rstDono.status, 202, JSON.stringify(rstDono.body));
        await esperarJobs();
        guarda._reiniciar();

        // Agora COM os_id da OS do tecnico (mesmo contrato): reset ONU, trocar MAC e autorizar ONU entram na linha do tempo
        const osId = await abrirOs(campo);
        const rstOs = await chamar('post', '/api/fttx/operacao', campo, { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001', os_id: osId });
        assert.strictEqual(rstOs.status, 202, JSON.stringify(rstOs.body));
        assert.strictEqual(rstOs.body.job.os_id, osId);

        const macOs = await chamar('post', '/api/rede/servico/mac', interno, {
            contratoId: '100', login: 'cli.jme', mac: '02:AA:BB:CC:DD:EE', confirmacao: 'DDEE', motivo: 'troca roteador', os_id: osId,
        });
        assert.strictEqual(macOs.status, 202, JSON.stringify(macOs.body));
        assert.strictEqual(macOs.body.job.os_id, osId);

        fakeOlt.onus = [];
        // Autorizar com pppoeLogin que pertence ao contrato da OS (case-insensitive) -> 202
        const autOs = await chamar('post', '/api/fttx/autorizar', interno, {
            serial: '48575443CCCC0009', slot: 1, pon: 1, contratoId: '100', pppoeLogin: 'CLI.JME', motivo: 'onu nova', os_id: osId,
        });
        assert.strictEqual(autOs.status, 202, JSON.stringify(autOs.body));
        assert.strictEqual(autOs.body.job.os_id, osId);

        await esperarJobs();
        const v = await chamar('get', `/api/atendimento/os/${osId}`, campo);
        assert.strictEqual(v.status, 200);
        assert.deepStrictEqual(v.body.os.jobs_rede.map((j) => j.acao), ['reset_onu', 'trocar_mac', 'autorizar_onu']);
        const evRede = v.body.eventos.filter((e) => e.tipo === 'job_rede');
        assert.deepStrictEqual(evRede.map((e) => e.acao), ['reset_onu', 'trocar_mac', 'autorizar_onu']);
        assert.strictEqual(evRede[0].job_id, rstOs.body.job.id);
    });

    test('os_id invalido: outro tecnico (404), outro POP (404), outro contrato (409), OS fechada (409)', async () => {
        process.env.REDE_EXIGE_OS = 'true';
        const osJme = await abrirOs(campo, 'oJme');
        const osOuro = await abrirOs(ouro, 'oOuro');

        // Outro tecnico (sem os.despachar) tentando usar OS do campo -> 404
        const outroTec = await chamar('post', '/api/fttx/operacao', campo2, { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001', os_id: osJme });
        assert.strictEqual(outroTec.status, 404);
        assert.strictEqual(outroTec.body.codigo, 'os_nao_encontrada');

        // Usuario restrito ao POP OURO (mesmo com os.despachar) tentando usar OS do JME em contrato do OURO -> 404 (nao revela)
        const outroPop = await chamar('post', '/api/rede/sessao/derrubar', ouro, { contratoId: '200', login: 'cli.ouro', os_id: osJme });
        assert.strictEqual(outroPop.status, 404);
        assert.strictEqual(outroPop.body.codigo, 'os_nao_encontrada');

        // OS de outro contrato (osOuro e do contrato 200; acao e no contrato 100) -> 409 os_de_outro_contrato
        const outroContrato = await chamar('post', '/api/fttx/operacao', interno, { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001', os_id: osOuro });
        assert.strictEqual(outroContrato.status, 409);
        assert.strictEqual(outroContrato.body.codigo, 'os_de_outro_contrato');

        // Passar o id interno do nosso contrato (`kSgp`) em vez do `sgp_contrato_id` ('100') -> 409 os_de_outro_contrato
        fakeOlt.onus = [];
        const idCru = await chamar('post', '/api/fttx/autorizar', interno, {
            serial: '48575443DDDD0001', slot: 1, pon: 1, contratoId: 'kSgp', motivo: 'onu nova', os_id: osJme,
        });
        assert.strictEqual(idCru.status, 409);
        assert.strictEqual(idCru.body.codigo, 'os_de_outro_contrato');

        // Autorizar com pppoeLogin de OUTRO contrato ('cli.ouro' em OS do contrato 100) -> 409 login_de_outro_contrato
        const loginOutro = await chamar('post', '/api/fttx/autorizar', interno, {
            serial: '48575443DDDD0003', slot: 1, pon: 1, contratoId: '100', pppoeLogin: 'cli.ouro', motivo: 'onu nova', os_id: osJme,
        });
        assert.strictEqual(loginOutro.status, 409);
        assert.strictEqual(loginOutro.body.codigo, 'login_de_outro_contrato');
        assert.strictEqual(fakeOlt.comandos.length, 0);

        // OS de contrato criado no wizard (sem sgp_contrato_id) -> 409 contrato_sem_sgp e nada vai ao SGP
        await db.collection('atd_ocorrencias').doc('oSemSgp').set({
            protocolo: '2026-000105', contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', pop: 'JME',
            status: 'aberta', em_aberto: true, prioridade: 'normal', descricao: 'Instalacao sem SGP', os_ids: [], versao: 1,
        });
        const osSemSgp = await abrirOs(campo, 'oSemSgp');
        const semSgp = await chamar('post', '/api/fttx/autorizar', interno, {
            serial: '48575443DDDD0002', slot: 1, pon: 1, contratoId: 'k1', motivo: 'onu nova', os_id: osSemSgp,
        });
        assert.strictEqual(semSgp.status, 409);
        assert.strictEqual(semSgp.body.codigo, 'contrato_sem_sgp');
        assert.strictEqual(fakeOlt.comandos.length, 0);

        // Conclui osJme -> OS fechada recusa com 409 os_fechada
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${osJme}/concluir`, campo, { versao: 2 })).status, 200);
        const fechada = await chamar('post', '/api/fttx/operacao', campo, { comando: 'resetar', onuId: 7001, phyAddr: '48575443AAAA0001', os_id: osJme });
        assert.strictEqual(fechada.status, 409);
        assert.strictEqual(fechada.body.codigo, 'os_fechada');
        assert.strictEqual(fakeOlt.comandos.length, 0);
    });
});

describe('POST /api/atendimento/os/:id/fotos/revisao', () => {
    test('despacho revisa fotos dispensadas: revisar=false com quem/quando/nota, evento na linha do tempo e auditoria', async () => {
        const checklists = checklistsVazios();
        checklists.reparo = [{ id: 'foto_potencia', nome: 'Foto da potencia', tipo: 'foto', obrigatorio: true, ativo: true }];
        await db.collection('atd_config').doc('checklists').set({ valores: checklists, versao: 2 });
        CFG._limparCache();
        armazenamento._definir({ disponivel: false });

        const g = await chamar('post', '/api/atendimento/ocorrencias/oJme/os', atendente, {
            chave: chave('rev'), motivo: 'reparo', tecnico_id: 'campo-e4', data: hoje(), janela: 'manha',
        });
        assert.strictEqual(g.status, 201, JSON.stringify(g.body));
        const id = g.body.os.id;
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/checkin`, campo, { versao: 1 })).status, 200);
        // Antes da dispensa: 409 sem_fotos_dispensadas
        assert.strictEqual((await chamar('post', `/api/atendimento/os/${id}/fotos/revisao`, atendente, { versao: 2, nota: 'cedo' })).body.codigo, 'sem_fotos_dispensadas');

        // Conclui com justificativa (armazenamento fora -> fotos_dispensadas.revisar = true)
        const fim = await chamar('post', `/api/atendimento/os/${id}/concluir`, campo, {
            versao: 2, justificativa_sem_foto: 'Storage fora durante o atendimento',
        });
        assert.strictEqual(fim.status, 200, JSON.stringify(fim.body));
        assert.strictEqual(fim.body.os.fotos_dispensadas.revisar, true);

        const rota = `/api/atendimento/os/${id}/fotos/revisao`;
        // Permissao: tecnico de campo e socio = 403; POP de fora = 404; sem versao = 400
        assert.strictEqual((await chamar('post', rota, campo, { versao: 3, nota: 'ok' })).status, 403);
        assert.strictEqual((await chamar('post', rota, socio, { versao: 3, nota: 'ok' })).status, 403);
        assert.strictEqual((await chamar('post', rota, ouro, { versao: 3, nota: 'ok' })).status, 404);
        assert.strictEqual((await chamar('post', rota, atendente, { nota: 'ok' })).status, 400);

        // Despacho revisa -> 200
        const rev = await chamar('post', rota, atendente, { versao: 3, nota: 'Foto conferida no WhatsApp' });
        assert.strictEqual(rev.status, 200, JSON.stringify(rev.body));
        assert.strictEqual(rev.body.os.versao, 4);
        assert.strictEqual(rev.body.os.fotos_dispensadas.revisar, false);
        assert.deepStrictEqual(rev.body.os.fotos_dispensadas.revisada_por, { id: 'atend-e4', nome: 'Atendente E4' });
        assert.ok(rev.body.os.fotos_dispensadas.revisada_em);
        assert.strictEqual(rev.body.os.fotos_dispensadas.revisada_nota, 'Foto conferida no WhatsApp');

        // Evento na linha do tempo
        const v = await chamar('get', `/api/atendimento/os/${id}`, atendente);
        const ev = v.body.eventos.find((e) => e.tipo === 'fotos_revisadas');
        assert.ok(ev, 'evento fotos_revisadas na linha do tempo');
        assert.strictEqual(ev.texto, 'Foto conferida no WhatsApp');
        assert.strictEqual(ev.por.id, 'atend-e4');

        // Repetir: 409 ja_revisada
        const rep = await chamar('post', rota, atendente, { versao: 4, nota: 'outra' });
        assert.strictEqual(rep.status, 409);
        assert.strictEqual(rep.body.codigo, 'ja_revisada');

        // Auditoria gravada com versao + nota e alvo da OS
        await esperar();
        const reg = db._docs('auditoria').map(([, d]) => d).find((d) => d.rota === '/api/atendimento/os/:id/fotos/revisao' && d.resultado === 'ok' && d.alvo?.os_id === id);
        assert.ok(reg, 'revisao na auditoria');
        assert.deepStrictEqual(reg.corpo, { versao: 3, nota: 'Foto conferida no WhatsApp' });
        assert.strictEqual(reg.alvo.contrato_id, 'kSgp');
    });
});

describe('GET /api/atendimento/os/:id — sgp_contrato_id (#36)', () => {
    test('OS ligada a contrato do SGP devolve sgp_contrato_id para o tecnico da equipe (sem clientes.ver)', async () => {
        const g = await chamar('post', '/api/atendimento/ocorrencias/oJme/os', atendente, {
            chave: chave('sgp-id'), motivo: 'reparo', tecnico_id: 'campo-e4', data: hoje(), janela: 'manha',
        });
        assert.strictEqual(g.status, 201, JSON.stringify(g.body));
        const id = g.body.os.id;
        assert.strictEqual(g.body.os.sgp_contrato_id, '100');

        const v = await chamar('get', `/api/atendimento/os/${id}`, campo);
        assert.strictEqual(v.status, 200, JSON.stringify(v.body));
        assert.strictEqual(v.body.os.sgp_contrato_id, '100');

        // Mesmo para OS antiga (sem sgp_contrato_id gravado no doc da OS), le de cad_contratos
        const { sgp_contrato_id: _s, ...semCampo } = db._doc('atd_os', id);
        await db.collection('atd_os').doc(id).set(semCampo);
        const vLegado = await chamar('get', `/api/atendimento/os/${id}`, campo);
        assert.strictEqual(vLegado.status, 200);
        assert.strictEqual(vLegado.body.os.sgp_contrato_id, '100');

        // Outro POP continua bloqueado (404)
        assert.strictEqual((await chamar('get', `/api/atendimento/os/${id}`, ouro)).status, 404);
    });

    test('OS de contrato criado no wizard (sem SGP) devolve sgp_contrato_id: null', async () => {
        const w = await chamar('post', '/api/cadastro/clientes', interno, corpoWizard(cpf('654321987'), {
            instalacao: { tecnico_id: 'campo-e4', data: hoje(), janela: 'tarde' },
        }));
        assert.strictEqual(w.status, 201, JSON.stringify(w.body));
        const osId = w.body.instalacao.os.id;
        const v = await chamar('get', `/api/atendimento/os/${osId}`, campo);
        assert.strictEqual(v.status, 200, JSON.stringify(v.body));
        assert.strictEqual(v.body.os.sgp_contrato_id, null);
    });
});
