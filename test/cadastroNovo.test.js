// test/cadastroNovo.test.js — wizard de cliente/contrato novo (fatia A2)
//
// Prova (plano cliente-e-contrato, secao 3 e "Como se prova"):
//   - CPF/CNPJ conferido (digito) e duplicado barrado (nosso cadastro E copia do SGP);
//   - login sugerido unico (cad_servicos, cad_logins, copia do SGP) e login em uso = 409;
//   - cria cliente + contrato ('novo') + historico + servico + reserva do login +
//     doc da lista de cobranca + "Aplicar no SGP" numa transacao; nada no SGP;
//   - clique duplo (mesma chave) = mesma resposta, nada em dobro;
//   - NAS nosso = sem item no SGP; senha nunca entra; carne Efi opcional;
//   - a importacao LIGA o contrato que o SGP criou (CPF + login) em vez de duplicar,
//     e fecha o item;
//   - rotas: permissao (tecnico de campo cria, atendente nao), POP do corpo,
//     auditoria com intencao antes; toda consulta com limit.
'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

// CPF/CNPJ validos para o teste (digito calculado aqui, nunca documento real).
function cpf(base9) {
    const d = String(base9).split('').map(Number);
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    d.push(dv(9)); d.push(dv(10));
    return d.join('');
}
const CPF_ANA = cpf('123456789');
const CPF_NOVO = cpf('987654321');
const CPF_COPIA = cpf('111444777');
const CNPJ_OK = '11222333000181';
const fmt = (d) => `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;

function base() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        planos: {
            p1: { nome: 'Fibra 300', valor_centavos: 9990, ativo: true, tipo: 'fibra', origem_sgp_id: '1' },
            p2: { nome: 'Velho', valor_centavos: 5000, ativo: false, tipo: 'cabo' },
            p3: { nome: 'So OURO', valor_centavos: 7000, ativo: true, tipo: 'fibra', pops: ['2'] },
        },
        bases: { 1: { nome: 'JME', criado_em: '2026-01-01' } },
        cad_clientes: { 10: { nome: 'Ana Souza', cpfcnpj: CPF_ANA, origem: 'sgp', sgp_cliente_id: '10', contatos_sgp: { celulares: ['81999990000'], telefones: [], emails: ['ana@x.com'] } } },
        cad_servicos: { 500: { contrato_id: '100', login: 'maria.lima', origem: 'sgp' } },
        sgp_clientes: {
            10: { id: 10, nome: 'Ana Souza', cpfcnpj: fmt(CPF_ANA) },
            30: { id: 30, nome: 'Carla Copia', cpfcnpj: fmt(CPF_COPIA) },
        },
        sgp_contratos: { 100: { id_contrato: 100, id_cliente: 10, pop_id: 1, contratoCentralLogin: 'maria.lima2' } },
        rede_nas: { nas1: { nome: 'NAS-03', pops: ['1'], estado_migracao: 'sgp' }, nas9: { nome: 'NAS-NOSSO', pops: ['1'], estado_migracao: 'nosso' } },
    };
}

function corpo(extra = {}) {
    return {
        chave: 'wizard-0001',
        quem: { tipo: 'PF', nome: 'Maria da Lima', cpfcnpj: fmt(CPF_NOVO), celulares: ['(81) 98888-7777'], emails: ['maria@x.com'] },
        onde: { cep: '55000-000', logradouro: 'Rua das Flores', numero: '12', bairro: 'Centro', cidade: 'Caruaru', uf: 'pe', pop_id: '1' },
        plano: { plano_id: 'p1', vencimento_dia: 10, cobrar_pelo_painel: true, base_id: 1, nas_id: 'nas1', onu_serial: 'zteg1234abcd' },
        ...extra,
    };
}

const ATOR = { id: 'tec1', nome: 'Tecnico' };
const efiDesligada = { habilitada: () => false };

describe('fatia A2 — servico', () => {
    const { criarNovoCliente, normalizar, baseDoLogin, lerDocumento } = require('../services/cadastro/novoCliente');
    let db;
    let svc;
    beforeEach(() => {
        db = criarFirestoreFalso(base(), { exigirLimit: true });
        svc = criarNovoCliente({ db, efi: efiDesligada, agora: () => Date.parse('2026-12-06T15:00:00Z') });
    });

    test('documento: CPF e CNPJ pelo digito; tipo que nao bate = erro; senha nunca entra', () => {
        assert.deepStrictEqual(lerDocumento(fmt(CPF_NOVO)), { tipo: 'PF', digitos: CPF_NOVO });
        assert.deepStrictEqual(lerDocumento('11.222.333/0001-81'), { tipo: 'PJ', digitos: CNPJ_OK });
        assert.strictEqual(lerDocumento('123.456.789-00'), null);
        assert.strictEqual(lerDocumento('111.111.111-11'), null);
        const pj = normalizar(corpo({ quem: { ...corpo().quem, tipo: 'PF', cpfcnpj: CNPJ_OK } }));
        assert.ok(pj.erros.some((e) => e.campo === 'quem.cpfcnpj'));
        const s = normalizar(corpo({ plano: { ...corpo().plano, avancado: { senha_pppoe: 'x' } } }));
        assert.ok(s.erros.some((e) => e.campo === 'plano.avancado.senha_pppoe'));
        const ok = normalizar(corpo());
        assert.deepStrictEqual(ok.erros, []);
        assert.strictEqual(ok.onde.endereco.uf, 'PE');
        assert.strictEqual(ok.plano.onu_serial, 'ZTEG1234ABCD');
        assert.deepStrictEqual(ok.quem.contatos.celulares, ['81988887777']);
    });

    test('login sugerido: nome.sobrenome sem acento; pula o que existe em qualquer lugar', async () => {
        assert.strictEqual(baseDoLogin('José da Silva Júnior'), 'jose.junior');
        assert.strictEqual(baseDoLogin('  Ênio  '), 'enio');
        assert.strictEqual(baseDoLogin('!!!'), null);
        // maria.lima em cad_servicos, maria.lima2 na copia (contratoCentralLogin), maria.lima3 reservado.
        await db.collection('cad_logins').doc('maria.lima3').set({ login: 'maria.lima3' });
        const r = await svc.sugerirLogin('Maria da Lima');
        assert.strictEqual(r.sugestao, 'maria.lima4');
    });

    test('simular: nao grava; mostra previa, item do SGP e login', async () => {
        const antes = db.escritas.total;
        const r = await svc.simular(corpo());
        assert.strictEqual(db.escritas.total, antes, 'simular nao escreve');
        assert.strictEqual(r.pode_criar, true, JSON.stringify(r.erros));
        assert.strictEqual(r.login.sugestao, 'maria.lima3');
        assert.deepStrictEqual(r.vencimentos, [10, 20, 30]);
        assert.strictEqual(r.previa.contrato.status, 'novo');
        assert.strictEqual(r.previa.contrato.autoridade_registro, 'nosso');
        assert.strictEqual(r.previa.rede.autoridade_rede, 'sgp');
        assert.strictEqual(r.previa.rede.aplicar_no_sgp.campos.nas, 'NAS-03');
        assert.strictEqual(r.previa.rede.aplicar_no_sgp.campos.onu_serial, 'ZTEG1234ABCD');
        assert.match(r.previa.rede.aplicar_no_sgp.descricao, /ISENTA no SGP/);
    });

    test('simular: CPF que ja existe (nosso cadastro ou so na copia) barra com os ids', async () => {
        const nosso = await svc.simular(corpo({ quem: { ...corpo().quem, cpfcnpj: CPF_ANA } }));
        assert.strictEqual(nosso.pode_criar, false);
        assert.deepStrictEqual(nosso.duplicados.map((d) => [d.cliente_id, d.onde]), [['10', 'cadastro']], 'o doc 10 da copia e o mesmo cliente');
        const copia = await svc.simular(corpo({ quem: { ...corpo().quem, cpfcnpj: CPF_COPIA } }));
        assert.deepStrictEqual(copia.duplicados.map((d) => [d.sgp_cliente_id, d.onde]), [['30', 'copia_sgp']]);
        assert.ok(copia.erros.some((e) => e.codigo === 'documento_duplicado'));
    });

    test('criar: grava tudo numa vez, nada no SGP; clique duplo = mesma resposta', async () => {
        const r = await svc.criar(corpo(), ATOR);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.repetido, false);
        assert.match(r.contrato_id, /^n[0-9a-f]{20}$/);
        assert.strictEqual(r.login, 'maria.lima3');
        assert.strictEqual(r.status, 'novo');
        assert.strictEqual(r.rede.estado, 'aplicar_no_sgp');
        assert.strictEqual(r.carne, null);

        const cli = db._doc('cad_clientes', r.cliente_id);
        assert.strictEqual(cli.cpfcnpj, CPF_NOVO);
        assert.strictEqual(cli.origem, 'nosso');
        const k = db._doc('cad_contratos', r.contrato_id);
        assert.strictEqual(k.status, 'novo');
        assert.strictEqual(k.valor_centavos, 9990);
        assert.strictEqual(k.plano_sgp_id, '1');
        assert.strictEqual(k.cobranca_cliente_id, r.cobranca.cliente_id);
        assert.strictEqual(k.vinculo_sgp.estado, 'aguardando');
        assert.strictEqual(db._doc(`cad_contratos/${r.contrato_id}/status_hist`, 'cadastro').para, 'novo');
        const s = db._doc('cad_servicos', r.servico_id);
        assert.strictEqual(s.login, 'maria.lima3');
        assert.deepStrictEqual(s.onu, { serial: 'ZTEG1234ABCD' });
        assert.ok(!Object.keys(s).some((x) => /senha/.test(x)), 'nenhuma senha no servico');
        assert.strictEqual(db._doc('cad_logins', 'maria.lima3').contrato_id, r.contrato_id);
        assert.strictEqual(db._doc('cad_documentos', CPF_NOVO).cliente_id, r.cliente_id, 'CPF reservado na mesma transacao');
        const cob = db._doc('clientes', r.cobranca.cliente_id);
        // PR #76 item 1: antes da instalacao o bot nao cobra (bloqueado pela projecao deste contrato).
        assert.strictEqual(cob.status, 'bloqueado');
        assert.strictEqual(cob.status_antes_bloqueio, 'pendente');
        assert.deepStrictEqual(cob.projecao_cadastro, { contrato_id: r.contrato_id, efeito: 'bloqueado', em: cob.bloqueado_em });
        assert.deepStrictEqual(cob.telefones, ['81988887777']);
        assert.deepStrictEqual(cob.telefones_sufixo, ['88887777']);
        assert.strictEqual(cob.senha, 'maria.lima3', 'senha da lista = login PPPoE (formato da planilha)');
        assert.strictEqual(cob.base_id, 1);
        assert.strictEqual(cob.forma_pagamento, 'boleto_pix');
        assert.strictEqual(cob.contrato_id, r.contrato_id);
        const item = db._doc('pendencias_sgp', `${r.contrato_id}-login`);
        assert.strictEqual(item.estado, 'aberta');
        assert.strictEqual(item.tipo, 'login');
        assert.strictEqual(item.pop_id, '1');
        assert.strictEqual(item.campos.login, 'maria.lima3');
        assert.strictEqual(item.campos.cpfcnpj, CPF_NOVO);
        assert.strictEqual(item.campos.acao, 'criar_cliente_contrato_login');
        assert.ok(!db.consultas.some((q) => q.colecao.startsWith('sgp_') && q.colecao !== 'sgp_clientes' && q.colecao !== 'sgp_contratos' && q.colecao !== 'sgp_onus'));

        const escritas = db.escritas.total;
        const de2 = await svc.criar(corpo(), ATOR);
        assert.strictEqual(de2.repetido, true);
        assert.strictEqual(de2.contrato_id, r.contrato_id);
        assert.strictEqual(de2.login, 'maria.lima3');
        assert.strictEqual(db.escritas.total, escritas, 'repetido nao grava nada');
        assert.strictEqual(db._docs('cad_contratos').length, 1);
        // PR #76 item 9: mesma chave, outro corpo = 409 chave_reusada (nao devolve o antigo).
        await assert.rejects(svc.criar(corpo({ onde: { ...corpo().onde, numero: '99' } }), ATOR),
            (e) => e.status === 409 && e.corpo.codigo === 'chave_reusada' && e.corpo.contrato_id === r.contrato_id);

        // Outra chave, mesmo CPF (corrida que a consulta nao pega): a reserva barra.
        await db.collection('cad_clientes').doc(r.cliente_id).set({ cpfcnpj: 'sumiu-da-consulta' }, { merge: true });
        await assert.rejects(svc.criar(corpo({ chave: 'wizard-0099', plano: { ...corpo().plano, login: 'maria.outra' } }), ATOR),
            (e) => e.status === 409 && e.corpo.codigo === 'documento_duplicado' && e.corpo.existentes[0].cliente_id === r.cliente_id);
    });

    test('criar: sem chave = 400; CPF duplicado = 409 com ids; login em uso = 409', async () => {
        await assert.rejects(svc.criar({ ...corpo(), chave: undefined }, ATOR), (e) => e.status === 400 && e.corpo.codigo === 'chave_obrigatoria');
        await assert.rejects(svc.criar(corpo({ quem: { ...corpo().quem, cpfcnpj: CPF_ANA } }), ATOR),
            (e) => e.status === 409 && e.corpo.codigo === 'documento_duplicado' && e.corpo.existentes[0].cliente_id === '10');
        await assert.rejects(svc.criar(corpo({ plano: { ...corpo().plano, login: 'maria.lima2' } }), ATOR),
            (e) => e.status === 409 && e.corpo.codigo === 'login_em_uso');
        assert.strictEqual(db._docs('cad_contratos').length, 0, 'nada gravado');
        assert.strictEqual(db._docs('clientes').length, 0);
    });

    test('criar: plano desativado, plano de outro POP, dia fora da lista, POP/NAS inexistentes = 400', async () => {
        for (const [plano, campo] of [
            [{ plano_id: 'p2' }, 'plano.plano_id'], [{ plano_id: 'p3' }, 'plano.plano_id'],
            [{ vencimento_dia: 15 }, 'plano.vencimento_dia'], [{ nas_id: 'nada' }, 'plano.nas_id'], [{ base_id: 7 }, 'plano.base_id'],
        ]) {
            await assert.rejects(svc.criar(corpo({ plano: { ...corpo().plano, ...plano } }), ATOR),
                (e) => e.status === 400 && e.corpo.erros.some((x) => x.campo === campo), JSON.stringify(plano));
        }
        await assert.rejects(svc.criar(corpo({ onde: { ...corpo().onde, pop_id: '9' } }), ATOR), (e) => e.status === 400);
        // Dias oferecidos vem de cad_vencimentos quando existe.
        await db.collection('cad_vencimentos').doc('15').set({ dia: 15 });
        const r = await svc.criar(corpo({ plano: { ...corpo().plano, vencimento_dia: 15 } }), ATOR);
        assert.strictEqual(r.ok, true);
    });

    test('NAS ja nosso: sem item no SGP (RADIUS proprio, fatia B); instalado = ativo', async () => {
        const b9 = corpo({ plano: { ...corpo().plano, nas_id: 'nas9', instalado: true, cobrar_pelo_painel: false, base_id: undefined } });
        // Revisao 2 do PR #76, item 9: "ja instalado" so com acesso total.
        await assert.rejects(svc.criar(b9, ATOR), (e) => e.status === 403 && e.corpo.codigo === 'instalado_requer_acesso_total');
        const r = await svc.criar(b9, ATOR, { acessoTotal: true });
        assert.strictEqual(r.rede.estado, 'radius_pendente');
        assert.strictEqual(r.autoridade_rede, 'nosso');
        assert.strictEqual(r.status, 'ativo');
        assert.strictEqual(r.cobranca, null);
        assert.strictEqual(db._docs('pendencias_sgp').length, 0);
        assert.strictEqual(db._docs('clientes').length, 0);
        assert.strictEqual(db._doc('cad_contratos', r.contrato_id).motivo_id, 'instalacao_concluida');
    });

    test('contrato novo para cliente que ja existe (importado): nao cria pessoa; blacklist barra', async () => {
        const b = { chave: 'wizard-0002', onde: corpo().onde, plano: { ...corpo().plano, onu_serial: null } };
        const sim = await svc.simular(b, { clienteExistenteId: '10' });
        assert.strictEqual(sim.pode_criar, true, JSON.stringify(sim.erros));
        assert.strictEqual(sim.login.sugestao, 'ana.souza');
        const r = await svc.criar(b, ATOR, { clienteExistenteId: '10' });
        assert.strictEqual(r.cliente_id, '10');
        assert.strictEqual(db._docs('cad_clientes').length, 1);
        const item = db._doc('pendencias_sgp', `${r.contrato_id}-login`);
        assert.strictEqual(item.campos.acao, 'criar_contrato_login');
        assert.strictEqual(item.campos.sgp_cliente_id, '10');
        assert.deepStrictEqual(db._doc('clientes', r.cobranca.cliente_id).telefones, ['81999990000']);
        assert.strictEqual(db._doc('clientes', r.cobranca.cliente_id).email, 'ana@x.com');
        await assert.rejects(svc.criar(b, ATOR, { clienteExistenteId: '999' }), (e) => e.status === 404);
        await db.collection('cad_clientes').doc('10').set({ bloqueado_cadastro: true }, { merge: true });
        await assert.rejects(svc.criar({ ...b, chave: 'wizard-0003' }, ATOR, { clienteExistenteId: '10' }), (e) => e.status === 409 && e.corpo.codigo === 'bloqueado_cadastro');
    });

    test('carne: antes da instalacao = 400; Efi desligada = pulado; ligada = previa ou gerado (com carne.emitir)', async () => {
        // PR #76 item 2: carne so com o contrato instalado (depois, pela ficha).
        await assert.rejects(svc.criar(corpo({ carne: { parcelas: 12 } }), ATOR), (e) => e.status === 400 && e.corpo.codigo === 'carne_antes_instalacao');
        const inst = (c) => corpo({ ...c, plano: { ...corpo().plano, instalado: true } });
        const r1 = await svc.criar(inst({ carne: { parcelas: 12 } }), ATOR, { acessoTotal: true });
        assert.strictEqual(r1.carne.estado, 'pulado');
        assert.strictEqual(r1.carne.codigo, 'efi_desligada');

        const chamadas = [];
        const criarFluxo = () => ({
            simular: async (c) => { chamadas.push(['simular', c]); return { bloqueado: false, parcelas: [] }; },
            gerarCarne: async (c) => { chamadas.push(['gerar', c]); return { id: c.chave }; },
        });
        const ligado = criarNovoCliente({ db, efi: { habilitada: () => true }, criarFluxo });
        const r2 = await ligado.criar(inst({ chave: 'wizard-0004', quem: { ...corpo().quem, cpfcnpj: cpf('222333444') }, carne: { parcelas: 12, gerar: true, chave: '6f1c1c3e-1111-4a2b-9c3d-123456789abc' } }), ATOR, { acessoTotal: true });
        assert.strictEqual(r2.carne.estado, 'simulado', 'sem carne.emitir: so previa');
        assert.strictEqual(r2.carne.gerar.rota, 'POST /api/efi/carne');
        assert.strictEqual(chamadas[0][1].cliente_id, r2.cobranca.cliente_id);
        // PR #76 item 8: o dono confirma "sem carne do SGP"; nunca automatico.
        assert.strictEqual(chamadas[0][1].sem_carne_sgp_confirmado, undefined);
        const r3 = await ligado.criar(inst({ chave: 'wizard-0005', quem: { ...corpo().quem, cpfcnpj: cpf('333444555') }, carne: { parcelas: 6, gerar: true, chave: '6f1c1c3e-2222-4a2b-9c3d-123456789abc' } }), ATOR, { podeEmitirCarne: true, acessoTotal: true });
        assert.strictEqual(r3.carne.estado, 'gerado');
        assert.strictEqual(r3.carne.carne_id, '6f1c1c3e-2222-4a2b-9c3d-123456789abc');
        await assert.rejects(svc.criar(corpo({ chave: 'wizard-0006', plano: { ...corpo().plano, cobrar_pelo_painel: false, instalado: true }, carne: { parcelas: 6 } }), ATOR),
            (e) => e.status === 400 && e.corpo.erros.some((x) => x.campo === 'carne'));
    });

    test('PR #76 item 1: cadastro -> bot NAO cobra -> ativo (instalacao) -> entra no ciclo; inviavel cancela', async () => {
        const { foraDoCiclo } = require('../services/statusService');
        const { criarCadastro } = require('../services/cadastro/contratos');
        const r = await svc.criar(corpo(), ATOR);
        const cobId = r.cobranca.cliente_id;
        assert.strictEqual(foraDoCiclo(db._doc('clientes', cobId)), true, 'o bot nao cobra antes de instalar');
        const cad = criarCadastro({ db, agora: () => Date.parse('2026-12-07T15:00:00Z'), alertar: () => {} });
        const at = await cad.mudarStatus(r.contrato_id, { para: 'ativo', motivo_id: 'instalacao_concluida', versao: 1 }, ATOR);
        assert.strictEqual(at.cobranca.mudou, true);
        const cob = db._doc('clientes', cobId);
        assert.strictEqual(cob.status, 'pendente');
        assert.strictEqual(foraDoCiclo(cob), false, 'instalado: entra no ciclo');
        assert.strictEqual(cob.projecao_cadastro, null);

        const r2 = await svc.criar(corpo({ chave: 'wizard-inv', quem: { ...corpo().quem, cpfcnpj: cpf('444555666') }, plano: { ...corpo().plano, login: 'outra.pessoa' } }), ATOR);
        await cad.mudarStatus(r2.contrato_id, { para: 'inviavel', motivo_id: 'sem_viabilidade', versao: 1 }, ATOR);
        assert.strictEqual(db._doc('clientes', r2.cobranca.cliente_id).status, 'cancelado');
        // Revisao 2 do PR #76, item 4: o "criar login no SGP" de quem saiu vira 'ignorada' (mesma transacao).
        assert.strictEqual(db._doc('pendencias_sgp', `${r2.contrato_id}-login`).estado, 'ignorada');
        // PR #76 item 12: o login sai da reserva; o documento fica (a pessoa existe).
        assert.strictEqual(db._doc('cad_logins', 'outra.pessoa'), undefined);
        assert.strictEqual(db._doc('cad_servicos', r2.servico_id).ativo, false);
        assert.ok(db._doc('cad_documentos', cpf('444555666')));
        assert.strictEqual((await svc.loginsOcupados((q) => q.get(), ['outra.pessoa'])).has('outra.pessoa'), false, 'login reusavel');
    });

    test('PR #76 item 6: login sem diferenca de maiuscula (nosso antigo e copia do SGP)', async () => {
        await db.collection('cad_servicos').doc('s9').set({ contrato_id: '9', login: 'Joao.Silva', origem: 'sgp' });
        await db.collection('sgp_contratos').doc('91').set({ id_contrato: 91, contratoCentralLogin: 'JOAO.SILVA2' });
        await db.collection('cad_servicos').doc('s10').set({ contrato_id: '10', login: 'xX', login_min: 'joao.silva3', origem: 'sgp' });
        const ocup = await svc.loginsOcupados((q) => q.get(), ['joao.silva', 'joao.silva2', 'joao.silva3', 'joao.silva4']);
        assert.deepStrictEqual(['joao.silva', 'joao.silva2', 'joao.silva3', 'joao.silva4'].map((l) => ocup.has(l)), [true, true, true, false]);
        assert.strictEqual((await svc.sugerirLogin('João Silva')).sugestao, 'joao.silva4');
        await assert.rejects(svc.criar(corpo({ plano: { ...corpo().plano, login: 'JOAO.SILVA' } }), ATOR), (e) => e.status === 409 && e.corpo.codigo === 'login_em_uso');
    });

    test('PR #76 itens 10 e 11: ate 5 celulares/telefones; chave com cara de segredo em qualquer nivel', () => {
        const muitos = ['81900000001', '81900000002', '81900000003', '81900000004', '81900000005', '81900000006'];
        assert.ok(normalizar(corpo({ quem: { ...corpo().quem, celulares: muitos } })).erros.some((e) => e.campo === 'quem.celulares'));
        assert.ok(normalizar(corpo({ quem: { ...corpo().quem, telefones: muitos } })).erros.some((e) => e.campo === 'quem.telefones'));
        assert.deepStrictEqual(normalizar(corpo({ quem: { ...corpo().quem, celulares: muitos.slice(0, 5) } })).erros, []);
        const fundo = { a: { b: { c: { d: { e: { f: [{ ApiToken: 'x' }] } } } } } };
        assert.ok(normalizar(corpo({ plano: { ...corpo().plano, avancado: fundo } })).erros.some((e) => /ApiToken/.test(e.campo)));
        assert.ok(normalizar(corpo({ quem: { ...corpo().quem, avancado: { WifiPass: 'x' } } })).erros.length > 0);
    });

    test('revisao 2, itens 5 e 10: mudanca de endereco — reaproveita a cobranca; cancelar o contrato antigo nao mexe nela nem no Efi', async () => {
        const { criarCadastro } = require('../services/cadastro/contratos');
        const { importar } = require('../services/cadastro/importar');
        await db.collection('clientes').doc('c1').set({ nome: 'Ana Souza', cpf: CPF_ANA, status: 'pago', dia_vencimento: 10, senha: 'ana.velha', telefones: ['81999990000'], telefones_sufixo: ['99990000'] });
        await db.collection('cad_contratos').doc('100').set({ cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100', cobranca_cliente_id: 'c1', cobrado_pelo_painel: true });
        const b = { chave: 'wizard-mudanca', onde: { ...corpo().onde, logradouro: 'Rua Nova' }, plano: { ...corpo().plano, onu_serial: null } };
        const sim = await svc.simular(b, { clienteExistenteId: '10' });
        assert.deepStrictEqual(sim.previa.cobranca, { reaproveitada: true, cliente_id: 'c1' });
        const r = await svc.criar(b, ATOR, { clienteExistenteId: '10' });
        assert.deepStrictEqual(r.cobranca, { cliente_id: 'c1', criado: false, aviso: 'cobranca_existente_reaproveitada' });
        assert.strictEqual(db._docs('clientes').length, 1, 'nunca dois registros da mesma pessoa');
        const c1 = db._doc('clientes', 'c1');
        assert.strictEqual(c1.contrato_id, r.contrato_id);
        assert.strictEqual(c1.status, 'pago', 'cliente que ja paga continua como esta');
        const antigo = db._doc('cad_contratos', '100');
        assert.strictEqual(antigo.cobranca_cliente_id, null);
        assert.strictEqual(antigo.cobranca_transferida_para, r.contrato_id);

        // O SGP cancela o contrato antigo e o painel tambem: o registro novo e o Efi ficam.
        const chamadasEfi = [];
        const subst = () => ({ cancelarParcelas: async (id) => { chamadasEfi.push(id); return { carnes: [] }; }, simularCancelamento: async () => ({ total_a_cancelar: 1 }) });
        const cad = criarCadastro({ db, subst, alertar: () => {} });
        const can = await cad.cancelar('100', { confirmacao: '100', motivo_id: 'mudanca_endereco', versao: antigo.versao, cancelar_parcelas_efi: true }, ATOR);
        assert.strictEqual(can.efi.pulado, 'contrato_sem_cobranca_no_painel');
        assert.deepStrictEqual(chamadasEfi, []);
        assert.strictEqual(db._doc('clientes', 'c1').status, 'pago');
        // Dado antigo (sem a transferencia): a guarda pelo dono do registro segura.
        const d2 = criarFirestoreFalso({
            clientes: { c1: { status: 'pago', contrato_id: 'nNovo', dia_vencimento: 10 } },
            cad_contratos: { 100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', cobranca_cliente_id: 'c1' } },
        });
        const cad2 = criarCadastro({ db: d2, subst, alertar: () => {} });
        assert.strictEqual((await cad2.simularCancelamento('100')).efi.pulado, 'cobranca_de_outro_contrato');
        const can2 = await cad2.cancelar('100', { confirmacao: '100', motivo_id: 'mudanca_endereco', versao: 1, cancelar_parcelas_efi: true }, ATOR);
        assert.strictEqual(can2.efi.pulado, 'cobranca_de_outro_contrato');
        assert.strictEqual(d2._doc('clientes', 'c1').status, 'pago');
        assert.match(can2.cobranca.aviso, /segue o contrato nNovo/);
        assert.deepStrictEqual(chamadasEfi, []);
        // Importacao: o registro reaproveitado nao e casado com o contrato antigo do SGP.
        await db.collection('sgp_clientes').doc('10').set({ id: 10, nome: 'Ana Souza', cpfcnpj: fmt(CPF_ANA), contratos: [{ id: 100, pop_id: 1, status: 'Cancelado', servicos: [{ id: 500, login: 'ana.velha' }] }] });
        await db.collection('sgp_contratos').doc('100').set({ id_contrato: 100, id_cliente: 10, pop_id: 1, status: 'Cancelado' });
        await importar(db, { gravar: true });
        assert.strictEqual(db._doc('cad_contratos', '100').cobranca_cliente_id, null);
        assert.strictEqual(db._doc('cad_contratos', '100').cobranca_ligacao_em_revisao ?? null, null);
        assert.strictEqual(db._doc('clientes', 'c1').contrato_id, r.contrato_id);
        assert.strictEqual(db._doc('clientes', 'c1').status, 'pago');
    });

    test('revisao 2, item 10: pessoa nova com o telefone de um registro sem CPF = reaproveita', async () => {
        await db.collection('clientes').doc('cx').set({ nome: 'Maria L', cpf: null, status: 'cancelado', dia_vencimento: 10, telefones: ['81988887777'], telefones_sufixo: ['88887777'] });
        const r = await svc.criar(corpo(), ATOR);
        assert.strictEqual(r.cobranca.cliente_id, 'cx');
        const cx = db._doc('clientes', 'cx');
        assert.strictEqual(cx.status, 'bloqueado', 'cancelado volta como cadastro novo: bloqueado ate instalar');
        assert.strictEqual(cx.projecao_cadastro.contrato_id, r.contrato_id);
        assert.strictEqual(db._docs('clientes').length, 1);
    });

    test('revisao 2, item 8: login_min da copia do SGP (espelho) entra na conferencia', async () => {
        const { prepararItens, FONTES_FIRESTORE } = require('../services/sgpEspelho');
        const def = FONTES_FIRESTORE.find((f) => f.colecao === 'sgp_contratos');
        const { itens } = prepararItens(def, [{ id_contrato: 7, contratoCentralLogin: 'MaRiA.X' }], { contratos: new Set(), clientes: new Set() });
        assert.strictEqual(itens[0].dados.login_min, 'maria.x');
        const onu = prepararItens(FONTES_FIRESTORE.find((f) => f.colecao === 'sgp_onus'), [{ id: 1, login: 'Ze.ONU' }], {}).itens[0];
        assert.strictEqual(onu.dados.login_min, 'ze.onu');
        await db.collection('sgp_contratos').doc('7').set({ contratoCentralLogin: 'mArIa.X', login_min: 'maria.x' });
        assert.ok((await svc.loginsOcupados((q) => q.get(), ['maria.x'])).has('maria.x'));
    });

    test('verificar documento: invalido, livre, existente', async () => {
        assert.strictEqual((await svc.verificarDocumento('123')).valido, false);
        assert.deepStrictEqual((await svc.verificarDocumento(CPF_NOVO)).existentes, []);
        assert.strictEqual((await svc.verificarDocumento(fmt(CPF_ANA))).existentes[0].cliente_id, '10');
    });
});

describe('fatia A2 — importacao liga o contrato que o SGP criou', () => {
    const { criarNovoCliente } = require('../services/cadastro/novoCliente');
    const { importar } = require('../services/cadastro/importar');

    test('CPF + login batem: liga, fecha o item, nao duplica; rodada seguinte nao escreve', async () => {
        const db = criarFirestoreFalso(base());
        const svc = criarNovoCliente({ db, efi: efiDesligada });
        const r = await svc.criar(corpo(), ATOR);
        // Alguem aplicou no SGP: a copia agora tem o cliente 77 e o contrato 900.
        await db.collection('sgp_clientes').doc('77').set({
            id: 77, nome: 'Maria da Lima', tipo: 'F', cpfcnpj: fmt(CPF_NOVO),
            contratos: [{ id: 900, pop_id: 1, status: 'Ativo', vencimento: 10, servicos: [{ id: 901, login: 'maria.lima3', plano: { id: 1 } }] }],
        });
        await db.collection('sgp_contratos').doc('900').set({ id_contrato: 900, id_cliente: 77, pop_id: 1, status: 'Ativo' });

        const rel = await importar(db, { gravar: true, agoraISO: '2026-12-07T06:30:00.000Z' });
        assert.deepStrictEqual(rel.vinculados.map((v) => [v.contrato_id, v.sgp_contrato_id, v.item_fechado]), [[r.contrato_id, '900', `${r.contrato_id}-login`]]);
        assert.strictEqual(db._doc('cad_contratos', '900'), undefined, 'nao criou contrato duplicado');
        assert.strictEqual(db._doc('cad_clientes', '77'), undefined, 'nao criou cliente duplicado');
        assert.strictEqual(db._doc('cad_servicos', '901'), undefined, 'nao criou servico duplicado');
        const k = db._doc('cad_contratos', r.contrato_id);
        assert.strictEqual(k.sgp_contrato_id, '900');
        assert.strictEqual(k.vinculo_sgp.estado, 'vinculado');
        assert.strictEqual(k.autoridade_registro, 'nosso');
        assert.strictEqual(k.status, 'novo', 'nosso registro manda: o status nao veio do SGP');
        assert.strictEqual(k.versao, 2);
        assert.strictEqual(db._doc('cad_servicos', r.servico_id).sgp_servico_id, '901');
        assert.strictEqual(db._doc('cad_clientes', r.cliente_id).sgp_cliente_id, '77');
        assert.strictEqual(db._doc('pendencias_sgp', `${r.contrato_id}-login`).estado, 'fechada_auto');
        assert.ok(rel.divergencias.some((d) => d.contrato_id === r.contrato_id && d.campo === 'status' && d.sgp === 'ativo'), 'a diferenca aparece como divergencia');

        const escritas = db.escritas.total;
        const rel2 = await importar(db, { gravar: true, agoraISO: '2026-12-08T06:30:00.000Z' });
        assert.strictEqual(rel2.vinculados.length, 0);
        assert.strictEqual(rel2.vinculados_iguais, 1);
        assert.strictEqual(db._doc('cad_contratos', '900'), undefined);
        assert.strictEqual(db._doc('cad_contratos', r.contrato_id).versao, 2, 'rodada seguinte nao mexe no nosso contrato');
        assert.strictEqual(db.escritas.total, escritas, 'segunda rodada: zero escrita');
    });

    test('PR #76 item 7: mesmo CPF sem o login esperado = conflito para revisar; o cliente do SGP entra (nunca some)', async () => {
        const db = criarFirestoreFalso(base());
        const r = await criarNovoCliente({ db, efi: efiDesligada }).criar(corpo(), ATOR);
        await db.collection('sgp_clientes').doc('77').set({
            id: 77, nome: 'Maria da Lima', cpfcnpj: CPF_NOVO,
            contratos: [{ id: 900, pop_id: 1, status: 'Ativo', servicos: [{ id: 901, login: 'outro.login' }] }],
        });
        await db.collection('sgp_contratos').doc('900').set({ id_contrato: 900, id_cliente: 77, pop_id: 1, status: 'Ativo' });
        const rel = await importar(db, { gravar: true });
        assert.deepStrictEqual(rel.vinculados, []);
        assert.deepStrictEqual(rel.conflitos_documento.map((x) => [x.sgp_cliente_id, x.cliente_id]), [['77', r.cliente_id]]);
        assert.ok(db._doc('cad_clientes', '77'), 'cliente real do SGP importado');
        assert.strictEqual(db._doc('cad_contratos', '900').cliente_id, '77', 'contrato real do SGP importado, no cliente dele');
        assert.strictEqual(db._doc('cad_clientes', r.cliente_id).conflito_documento.sgp_cliente_id, '77');
        assert.strictEqual(db._doc('pendencias_sgp', `${r.contrato_id}-login`).estado, 'aberta');
        assert.strictEqual(db._doc('cad_contratos', r.contrato_id).sgp_contrato_id, null, 'nao ligou');
    });
});

describe('revisao 2 do PR #76 — fila de espera da importacao', () => {
    const { criarNovoCliente } = require('../services/cadastro/novoCliente');
    const { importar } = require('../services/cadastro/importar');
    const copiaCom = async (db, cli, k) => {
        await db.collection('sgp_clientes').doc(String(cli.id)).set(cli);
        await db.collection('sgp_contratos').doc(String(k.id_contrato)).set(k);
    };

    test('item 6: inviavel e servico inativo saem da espera; login em espera nao e sugerido de novo', async () => {
        const db = criarFirestoreFalso(base());
        const svc = criarNovoCliente({ db, efi: efiDesligada });
        const r = await svc.criar(corpo({ plano: { ...corpo().plano, login: 'x.y' } }), ATOR);
        assert.strictEqual((await svc.sugerirLogin('X Y')).sugestao, 'x.y2', 'login em espera continua ocupado');
        await db.collection('cad_contratos').doc(r.contrato_id).set({ status: 'inviavel' }, { merge: true });
        await copiaCom(db, { id: 77, nome: 'Maria da Lima', cpfcnpj: CPF_NOVO, contratos: [{ id: 900, pop_id: 1, status: 'Ativo', servicos: [{ id: 901, login: 'x.y' }] }] }, { id_contrato: 900, id_cliente: 77, pop_id: 1, status: 'Ativo' });
        const rel = await importar(db, { gravar: false });
        assert.deepStrictEqual(rel.vinculados, [], 'inviavel nao liga');
        await db.collection('cad_contratos').doc(r.contrato_id).set({ status: 'novo' }, { merge: true });
        await db.collection('cad_servicos').doc(r.servico_id).set({ ativo: false }, { merge: true });
        assert.deepStrictEqual((await importar(db, { gravar: false })).vinculados, [], 'servico inativo nao liga');
    });

    test('item 6: a mesma chave em dois contratos em espera = ambigua, ninguem liga, relatorio aponta', async () => {
        const db = criarFirestoreFalso({
            cad_clientes: { a: { cpfcnpj: CPF_NOVO, origem: 'nosso' }, b: { cpfcnpj: CPF_NOVO, origem: 'nosso' } },
            cad_contratos: { ka: { cliente_id: 'a', origem: 'nosso', status: 'novo', versao: 1 }, kb: { cliente_id: 'b', origem: 'nosso', status: 'novo', versao: 1 } },
            cad_servicos: { sa: { contrato_id: 'ka', login: 'dup.x', origem: 'nosso' }, sb: { contrato_id: 'kb', login: 'dup.x', origem: 'nosso' } },
        });
        await copiaCom(db, { id: 77, nome: 'M', cpfcnpj: CPF_NOVO, contratos: [{ id: 900, pop_id: 1, status: 'Ativo', servicos: [{ id: 901, login: 'dup.x' }] }] }, { id_contrato: 900, id_cliente: 77, pop_id: 1, status: 'Ativo' });
        const rel = await importar(db, { gravar: true });
        assert.deepStrictEqual(rel.vinculados, []);
        assert.ok(rel.aguardando_duplicados.some((d) => d.tipo === 'documento' && d.contratos.includes('ka') && d.contratos.includes('kb')));
        assert.strictEqual(db._doc('cad_contratos', 'ka').sgp_contrato_id, undefined);
    });

    test('item 7: cliente existente sem CPF liga por sgp_cliente_id|login; login igual de outra pessoa = conflito, sem duplicar', async () => {
        const db = criarFirestoreFalso({ ...base(), cad_clientes: { ...base().cad_clientes, 50: { nome: 'Sem Cpf Silva', origem: 'sgp', sgp_cliente_id: '50' } } });
        const svc = criarNovoCliente({ db, efi: efiDesligada });
        const b = { chave: 'wizard-semcpf', onde: corpo().onde, plano: { ...corpo().plano, cobrar_pelo_painel: false, base_id: undefined, login: 'sem.cpf' } };
        const r = await svc.criar(b, ATOR, { clienteExistenteId: '50' });
        const b2 = { chave: 'wizard-outro', onde: corpo().onde, plano: { ...corpo().plano, cobrar_pelo_painel: false, base_id: undefined, login: 'outro.cara' } };
        const r2 = await svc.criar(b2, ATOR, { clienteExistenteId: '10' });
        await copiaCom(db, { id: 50, nome: 'Sem Cpf Silva', contratos: [{ id: 950, pop_id: 1, status: 'Ativo', servicos: [{ id: 951, login: 'Sem.Cpf' }] }] }, { id_contrato: 950, id_cliente: 50, pop_id: 1, status: 'Ativo' });
        // O login de r2, num contrato do SGP de OUTRA pessoa (cliente 60, outro CPF).
        await copiaCom(db, { id: 60, nome: 'Outro', cpfcnpj: cpf('777888999'), contratos: [{ id: 960, pop_id: 1, status: 'Ativo', servicos: [{ id: 961, login: 'outro.cara' }] }] }, { id_contrato: 960, id_cliente: 60, pop_id: 1, status: 'Ativo' });
        const rel = await importar(db, { gravar: true });
        assert.deepStrictEqual(rel.vinculados.map((v) => [v.contrato_id, v.sgp_contrato_id]), [[r.contrato_id, '950']]);
        assert.deepStrictEqual(rel.conflitos_login.map((x) => [x.sgp_contrato_id, x.contrato_id]), [['960', r2.contrato_id]]);
        assert.strictEqual(db._doc('cad_contratos', '960'), undefined, 'nao importou duplicado');
        assert.strictEqual(db._doc('cad_contratos', '950'), undefined);
        assert.strictEqual(db._doc('cad_contratos', r2.contrato_id).sgp_contrato_id, null);
    });
});

describe('fatia A2 — rotas', () => {
    const { instalarFirebaseFalso, capturarConsole } = require('./helpers/ambienteSeguro');
    const db = criarFirestoreFalso(base());
    instalarFirebaseFalso(db);
    const H = require('./helpers/acessoApp');
    let silencio, app, campo, atendente, admin, campoOuro, interno;
    before(async () => {
        silencio = capturarConsole();
        app = H.montarApp(db, { reais: ['cadastro'] });
        campo = await H.gravarUsuario(db, { login: 'campo-a2', papeis: ['tecnico_campo'] });
        atendente = await H.gravarUsuario(db, { login: 'atend-a2', papeis: ['atendente'] });
        admin = await H.gravarUsuario(db, { login: 'admin-a2', papeis: ['administrador'] });
        campoOuro = await H.gravarUsuario(db, { login: 'campo-ouro-a2', papeis: ['tecnico_campo'], pops: ['OURO'] });
        interno = await H.gravarUsuario(db, { login: 'interno-a2', papeis: ['tecnico_interno'] });
    });
    after(() => silencio.restaurar());
    beforeEach(() => { process.env.CADASTRO_PROPRIO_ENABLED = 'true'; });
    const chamar = (metodo, caminho, u, c = {}) => H.req(app, metodo, caminho).set('Authorization', `Bearer ${H.tokenPessoa(u)}`).send(c);

    test('formato vale para todos: senha no corpo e sem chave = 400 antes da permissao', async () => {
        const s = await chamar('post', '/api/cadastro/clientes', admin, corpo({ plano: { ...corpo().plano, avancado: { wifi_senha: 'x' } } }));
        assert.strictEqual(s.status, 400);
        assert.strictEqual(s.body.codigo, 'requisicao_invalida');
        const c = await chamar('post', '/api/cadastro/clientes', admin, { ...corpo(), chave: undefined });
        assert.strictEqual(c.status, 400);
        const sim = await chamar('post', '/api/cadastro/clientes/simular', admin, { ...corpo(), chave: undefined });
        assert.strictEqual(sim.status, 200, 'simular nao exige chave');
    });

    test('papeis: atendente nao cadastra; tecnico de campo de outro POP = 404', async () => {
        const a = await chamar('post', '/api/cadastro/clientes', atendente, corpo());
        assert.strictEqual(a.status, 403);
        assert.strictEqual(a.body.permissao, 'cliente.cadastrar');
        const o = await chamar('post', '/api/cadastro/clientes', campoOuro, corpo());
        assert.strictEqual(o.status, 404, 'POP 1 (JME) fora do acesso');
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/simular', campoOuro, corpo())).status, 404);
        assert.strictEqual(db._docs('cad_contratos').length, 0);
    });

    test('tecnico de campo: sugere login, verifica CPF, simula, cria (201) e repete (200); auditoria', async () => {
        const s = await chamar('get', `/api/cadastro/sugerir-login?nome=${encodeURIComponent('Maria da Lima')}&login=maria.lima`, campo);
        assert.strictEqual(s.status, 200);
        assert.strictEqual(s.body.sugestao, 'maria.lima3');
        assert.deepStrictEqual(s.body.conferido, { login: 'maria.lima', disponivel: false });
        const v = await chamar('get', `/api/cadastro/clientes/verificar?doc=${CPF_ANA}`, campo);
        assert.strictEqual(v.status, 200);
        assert.strictEqual(v.body.existentes[0].cliente_id, '10');
        const sim = await chamar('post', '/api/cadastro/clientes/simular', campo, corpo());
        assert.strictEqual(sim.body.pode_criar, true, JSON.stringify(sim.body.erros));

        const r = await chamar('post', '/api/cadastro/clientes', campo, corpo());
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.rede.estado, 'aplicar_no_sgp');
        const de2 = await chamar('post', '/api/cadastro/clientes', campo, corpo());
        assert.strictEqual(de2.status, 200);
        assert.strictEqual(de2.body.repetido, true);
        assert.strictEqual(de2.body.contrato_id, r.body.contrato_id);

        await new Promise((ok) => setTimeout(ok, 30));
        const regs = db._docs('auditoria').map(([, d]) => d).filter((d) => d.rota === '/api/cadastro/clientes' && d.usuario_id === 'campo-a2');
        assert.ok(regs.some((d) => d.fase === 'intencao'), 'intencao antes');
        const res = regs.find((d) => d.fase === 'resultado' && d.status_http === 201);
        assert.strictEqual(res.alvo.contrato_id, r.body.contrato_id);

        // Ficha do cliente novo pelo nosso banco.
        const f = await chamar('get', `/api/cadastro/clientes/${r.body.cliente_id}`, campo);
        assert.strictEqual(f.status, 200);
        assert.strictEqual(f.body.contratos[0].servicos[0].login, 'maria.lima3');
        // Item "Aplicar no SGP" aparece na fila.
        const fila = await chamar('get', '/api/cadastro/aplicar-sgp', interno);
        assert.ok(fila.body.itens.some((i) => i.contrato_id === r.body.contrato_id && i.tipo === 'login'));
    });

    test('contrato novo para cliente existente: CPF duplicado manda para este caminho', async () => {
        const dup = await chamar('post', '/api/cadastro/clientes', interno, corpo({ chave: 'wizard-r-02', quem: { ...corpo().quem, cpfcnpj: CPF_ANA } }));
        assert.strictEqual(dup.status, 409);
        assert.strictEqual(dup.body.codigo, 'documento_duplicado');
        const b = { chave: 'wizard-r-03', onde: corpo().onde, plano: { ...corpo().plano, cobrar_pelo_painel: false, base_id: undefined } };
        const sim = await chamar('post', `/api/cadastro/clientes/${dup.body.existentes[0].cliente_id}/contratos/simular`, interno, b);
        assert.strictEqual(sim.status, 200);
        const r = await chamar('post', `/api/cadastro/clientes/${dup.body.existentes[0].cliente_id}/contratos`, interno, b);
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.cliente_id, '10');
        assert.strictEqual(r.body.cobranca, null);
    });

    test('PR #76 itens 3-5: POP restrito — cliente de outro POP = 404; cobrar pelo painel fora do POP da lista = 403; verificar sem nomes', async () => {
        const b = { chave: 'wizard-ouro-1', onde: { ...corpo().onde, pop_id: '2' }, plano: { ...corpo().plano, plano_id: 'p3', nas_id: undefined, cobrar_pelo_painel: false, base_id: undefined } };
        // Cliente 10 so tem contrato no POP 1 (JME): para quem e do OURO, nao existe.
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/contratos/simular', campoOuro, b)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/10/contratos', campoOuro, b)).status, 404);
        // "Cobrar pelo painel" escreve na lista do POP JME.
        const novoOuro = { ...corpo(), chave: 'wizard-ouro-2', quem: { ...corpo().quem, cpfcnpj: cpf('555666777') }, ...b };
        const neg = await chamar('post', '/api/cadastro/clientes', campoOuro, { ...novoOuro, quem: { ...corpo().quem, cpfcnpj: cpf('555666777') }, plano: { ...b.plano, cobrar_pelo_painel: true, base_id: 1 } });
        assert.strictEqual(neg.status, 403);
        assert.strictEqual(neg.body.codigo, 'pop_negado');
        const ok = await chamar('post', '/api/cadastro/clientes', campoOuro, { ...novoOuro, quem: { ...corpo().quem, cpfcnpj: cpf('555666777') } });
        assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
        // Verificar: existe, mas sem nome/id fora do escopo.
        const v = await chamar('get', `/api/cadastro/clientes/verificar?doc=${CPF_ANA}`, campoOuro);
        assert.strictEqual(v.body.existe, true);
        assert.deepStrictEqual(v.body.existentes, []);
        assert.ok(!JSON.stringify(v.body).includes('Ana'));
        const dup = await chamar('post', '/api/cadastro/clientes', campoOuro, { ...novoOuro, chave: 'wizard-ouro-3', quem: { ...corpo().quem, cpfcnpj: CPF_ANA } });
        assert.strictEqual(dup.status, 409);
        assert.deepStrictEqual(dup.body.existentes, []);
        assert.ok(!JSON.stringify(dup.body).includes('Ana'));
        // Quem tem todos os POPs ve.
        assert.strictEqual((await chamar('get', `/api/cadastro/clientes/verificar?doc=${CPF_ANA}`, admin)).body.existentes[0].cliente_id, '10');
    });

    test('PR #76 item 11: segredo em qualquer nivel = 400 antes da auditoria', async () => {
        const fundo = { a: { b: { c: { d: { e: { f: [{ client_secret: 'x' }] } } } } } };
        const r = await chamar('post', '/api/cadastro/clientes', admin, corpo({ chave: 'wizard-seg-1', plano: { ...corpo().plano, avancado: fundo } }));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.codigo, 'requisicao_invalida');
        await new Promise((x) => setTimeout(x, 20));
        assert.ok(!db._docs('auditoria').some(([, d]) => JSON.stringify(d.corpo || {}).includes('client_secret')), 'segredo nunca chega a auditoria');
    });

    test('revisao 2, itens 1, 2, 3 e 9: auditoria so com corpo normalizado; cliente sem contrato e de POP restrito = 404; bloqueado so visivel; instalado so acesso total', async () => {
        // item 1
        const lixo = corpo({ chave: 'wizard-aud-1', quem: { ...corpo().quem, cpfcnpj: cpf('121212121') }, campo_estranho: 'x'.repeat(50), plano: { ...corpo().plano, login: 'aud.um', extra: { aninhado: 1 } } });
        const c = await chamar('post', '/api/cadastro/clientes', interno, lixo);
        assert.strictEqual(c.status, 201, JSON.stringify(c.body));
        await new Promise((x) => setTimeout(x, 30));
        const intencao = db._docs('auditoria').map(([, d]) => d).find((d) => d.fase === 'intencao' && d.corpo?.chave === 'wizard-aud-1');
        assert.ok(intencao, 'intencao gravada');
        const txt = JSON.stringify(intencao.corpo);
        assert.ok(!txt.includes('campo_estranho') && !txt.includes('aninhado'), 'nada fora dos campos conhecidos');
        assert.strictEqual(intencao.corpo.quem.cpfcnpj, cpf('121212121'), 'ja normalizado');
        const st = await chamar('post', `/api/cadastro/contratos/${c.body.contrato_id}/status`, admin, { para: 'inviavel', motivo_id: 'sem_viabilidade', versao: 1, lixo_qualquer: 'x' });
        assert.strictEqual(st.status, 200, JSON.stringify(st.body));
        await new Promise((x) => setTimeout(x, 30));
        const ist = db._docs('auditoria').map(([, d]) => d).find((d) => d.fase === 'intencao' && d.rota === '/api/cadastro/contratos/:id/status' && d.usuario_id === 'admin-a2');
        assert.deepStrictEqual(ist.corpo, { para: 'inviavel', motivo_id: 'sem_viabilidade', versao: 1 });
        // item 2
        await db.collection('cad_clientes').doc('semk').set({ nome: 'Sem Contrato', origem: 'sgp' });
        const b = { chave: 'wizard-semk', onde: { ...corpo().onde, pop_id: '2' }, plano: { ...corpo().plano, plano_id: 'p3', nas_id: undefined, cobrar_pelo_painel: false, base_id: undefined } };
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/semk/contratos/simular', campoOuro, b)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/semk/contratos', campoOuro, b)).status, 404);
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes/semk/contratos', admin, b)).status, 201);
        // item 3
        await db.collection('cad_clientes').doc('blq').set({ nome: 'Bloqueada', cpfcnpj: cpf('343434343'), origem: 'sgp', bloqueado_cadastro: true });
        const vo = await chamar('get', `/api/cadastro/clientes/verificar?doc=${cpf('343434343')}`, campoOuro);
        assert.deepStrictEqual([vo.body.existe, vo.body.bloqueado, vo.body.existentes.length], [true, false, 0]);
        const va = await chamar('get', `/api/cadastro/clientes/verificar?doc=${cpf('343434343')}`, admin);
        assert.strictEqual(va.body.bloqueado, true);
        // item 9
        const inst = await chamar('post', '/api/cadastro/clientes', campo, corpo({ chave: 'wizard-inst', quem: { ...corpo().quem, cpfcnpj: cpf('565656565') }, plano: { ...corpo().plano, instalado: true, login: 'inst.um' } }));
        assert.strictEqual(inst.status, 403);
        assert.strictEqual(inst.body.codigo, 'instalado_requer_acesso_total');
        const instAdm = await chamar('post', '/api/cadastro/clientes', admin, corpo({ chave: 'wizard-inst', quem: { ...corpo().quem, cpfcnpj: cpf('565656565') }, plano: { ...corpo().plano, instalado: true, login: 'inst.um', cobrar_pelo_painel: false, base_id: undefined } }));
        assert.strictEqual(instAdm.status, 201, JSON.stringify(instAdm.body));
        assert.strictEqual(instAdm.body.status, 'ativo');
    });

    test('flag desligada = 503 tambem nas rotas novas', async () => {
        delete process.env.CADASTRO_PROPRIO_ENABLED;
        assert.strictEqual((await chamar('post', '/api/cadastro/clientes', admin, corpo())).status, 503);
        assert.strictEqual((await chamar('get', '/api/cadastro/sugerir-login?nome=x', admin)).status, 503);
    });
});

describe('PR #76 item 16: cancelar com "remover ONU" e ONU sem serial na copia', () => {
    const { criarCadastro } = require('../services/cadastro/contratos');
    const dados = () => ({
        cad_contratos: {
            k1: { cliente_id: 'c', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso' },
            k2: { cliente_id: 'c', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso' },
        },
        cad_servicos: { s1: { contrato_id: 'k1', login: 'um.login' }, s2: { contrato_id: 'k2', login: 'dois.login' } },
        sgp_onus: {
            o1: { login: 'um.login', phy_addr: 'ZTEG00000001', olt_name: 'OLT', slot: 1, pon: 2 },
            o2: { login: 'um.login', olt_name: 'OLT', slot: 1, pon: 3 },
            o3: { login: 'dois.login', olt_name: 'OLT', slot: 1, pon: 4 },
        },
    });
    const pedir = { motivo_id: 'pedido_cliente', versao: 1, remover_onu: true };

    test('so a ONU com serial fica pendente; a sem serial vira aviso proprio', async () => {
        const db = criarFirestoreFalso(dados());
        const cad = criarCadastro({ db, alertar: () => {} });
        const r = await cad.cancelar('k1', { ...pedir, confirmacao: 'k1' }, ATOR);
        assert.deepStrictEqual(r.onu.executar.map((x) => x.corpo.onuId), ['o1']);
        assert.deepStrictEqual(r.onu.onu_sem_serial.map((x) => x.onuId), ['o2']);
        assert.strictEqual(r.pendentes.onu, true);
        const r2 = await cad.cancelar('k2', { ...pedir, confirmacao: 'k2' }, ATOR);
        assert.deepStrictEqual(r2.onu.executar, []);
        assert.deepStrictEqual(r2.onu.onu_sem_serial.map((x) => x.onuId), ['o3']);
        assert.strictEqual(r2.pendentes.onu, false, 'sem serial nao fica pendente para sempre');
    });
});

describe('lista de cobranca: um formato so', () => {
    test('docClienteCobranca: telefone nos tres campos, forma null explicita, pendente', () => {
        const { docClienteCobranca } = require('../database/clienteCobranca');
        const d = docClienteCobranca({ base_id: 1, nome: ' Joao Ação ', telefone: '81 99000-0002' }, { agoraISO: 'T' });
        assert.strictEqual(d.nome, 'Joao Ação');
        assert.strictEqual(d.nome_normalizado, 'joao acao');
        assert.deepStrictEqual(d.telefones, ['81990000002']);
        assert.deepStrictEqual(d.telefones_sufixo, ['90000002']);
        assert.strictEqual(d.telefone, '81 99000-0002');
        assert.strictEqual(d.forma_pagamento, null);
        assert.strictEqual(d.status, 'pendente');
        assert.strictEqual(d.dia_vencimento, 10);
        assert.strictEqual(d.criado_em, 'T');
    });
});
