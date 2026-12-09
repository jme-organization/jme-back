// test/cadastroEdicao.test.js — edicao por bloco da ficha (fatia A3)
//
// Prova (plano cliente-e-contrato, secao 5 e fatia A3):
//   - trava otimista: `versao` velha = 409 com o registro atual; chave repetida =
//     mesma resposta (nada em dobro); mesma chave com outro corpo = 409;
//   - antes -> depois campo a campo em `cad_edicoes`; so o que mudou de verdade;
//   - registro do SGP (POP de socio) = 409 registro_do_sgp; anotacao vale em qualquer um;
//   - contatos com tipo + avisos: a lista de cobranca recebe SO os telefones
//     inscritos em "cobranca"; nunca o status;
//   - CPF/CNPJ: so acesso total, unico (cadastro, copia, reserva), reserva trocada;
//   - vencimento/plano: lista de cobranca, "Aplicar no SGP", carne Efi oferecido
//     (com carne ativo o dia da lista espera a substituicao); preco = o do plano novo;
//   - servico: login unico (reserva trocada, `senha` da lista), rede do SGP =
//     "Aplicar no SGP"; rede nossa = RADIUS pendente; contrato esperando o "criar
//     login" da A2 = o item de login e atualizado.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const E = require('../services/cadastro/edicao');
const NC = require('../services/cadastro/novoCliente');

function cpf(base9) {
    const d = String(base9).split('').map(Number);
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    d.push(dv(9)); d.push(dv(10));
    return d.join('');
}
const CPF_ANA = cpf('123456789');
const CPF_CARLA = cpf('987654321');
const CPF_NOVO = cpf('555666777');
const CPF_COPIA = cpf('111444777');
const CNPJ_OK = '11222333000181';
const AGORA = Date.parse('2026-12-06T15:00:00Z');

function base() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        planos: {
            p1: { nome: 'Fibra 300', valor_centavos: 9990, ativo: true, origem_sgp_id: '1' },
            p2: { nome: 'Fibra 500', valor_centavos: 12990, ativo: true, origem_sgp_id: '2' },
            p3: { nome: 'Velho', valor_centavos: 5000, ativo: false },
            p4: { nome: 'So OURO', valor_centavos: 7000, ativo: true, pops: ['2'] },
            p5: { nome: 'Sem SGP', valor_centavos: 8000, ativo: true },
        },
        rede_nas: { nas1: { nome: 'NAS-03', estado_migracao: 'sgp' }, nas9: { nome: 'NAS-NOSSO', estado_migracao: 'nosso' } },
        cad_clientes: {
            10: { nome: 'Ana Souza', tipo: 'PF', cpfcnpj: CPF_ANA, origem: 'sgp', sgp_cliente_id: '10', versao: 2, contatos_sgp: { celulares: ['81999990000'], telefones: ['8133334444'], emails: ['ana@x.com'] } },
            20: { nome: 'Beto Socio', tipo: 'PF', origem: 'sgp', versao: 1 },
            30: { nome: 'Carla Nova', tipo: 'PF', cpfcnpj: CPF_CARLA, origem: 'nosso', versao: 1, contatos: { celulares: ['81977776666'], telefones: [], emails: [] } },
        },
        cad_documentos: { [CPF_CARLA]: { cliente_id: '30' } },
        cad_contratos: {
            100: {
                cliente_id: '10', pop_id: '1', status: 'ativo', versao: 3, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100',
                plano_id: 'p1', plano_sgp_id: '1', plano_nome: 'Fibra 300', valor_centavos: 9990, vencimento_dia: 10, forma_cobranca: 'boleto_pix', cobranca_cliente_id: 'c100', autoridade_rede: 'sgp',
            },
            101: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '101', cobranca_cliente_id: 'c101', vencimento_dia: 10 },
            200: { cliente_id: '20', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp', sgp_contrato_id: '200' },
            300: { cliente_id: '30', pop_id: '1', status: 'novo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', sgp_contrato_id: null, plano_id: 'p1', vencimento_dia: 10, cobranca_cliente_id: 'c300', autoridade_rede: 'nosso' },
            301: { cliente_id: '30', pop_id: '1', status: 'cancelado', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', vencimento_dia: 10 },
        },
        cad_servicos: {
            s100: { contrato_id: '100', login: 'Ana.Souza', login_min: 'ana.souza', nas_id: 'nas1', origem: 'sgp', versao: 1 },
            s300: { contrato_id: '300', login: 'carla.nova', login_min: 'carla.nova', nas_id: 'nas9', origem: 'nosso', versao: 1, ativo: true },
            s301: { contrato_id: '301', login: 'carla.velha', login_min: 'carla.velha', origem: 'nosso', versao: 2, ativo: false, login_liberado_em: '2026-12-01' },
        },
        cad_logins: { 'carla.nova': { login: 'carla.nova', servico_id: 's300', contrato_id: '300' } },
        clientes: {
            c100: { nome: 'Ana Souza', telefone: '81999990000', telefones: ['81999990000'], telefones_sufixo: ['99990000'], dia_vencimento: 10, status: 'pago', senha: 'ana.souza', plano: 'Fibra 300', cpf: CPF_ANA },
            c101: { nome: 'Ana Souza', dia_vencimento: 10, status: 'pendente', contrato_id: '999' },
            c300: { nome: 'Carla Nova', dia_vencimento: 10, status: 'bloqueado', contrato_id: '300', senha: 'carla.nova', plano: 'Fibra 300' },
        },
        efi_carnes: {
            k1: {
                cliente_id: 'c300', status: 'ativo',
                parcelas: [{ parcela: 1, vencimento: '2026-11-10', status: 'paid' }, { parcela: 2, vencimento: '2027-01-10', status: 'waiting' }, { parcela: 3, vencimento: '2027-02-10', status: 'waiting' }],
            },
        },
        pendencias_sgp: {
            '300-login': { contrato_id: '300', tipo: 'login', estado: 'aberta', campos: { login: 'carla.nova', vencimento_dia: 10 }, descricao: 'Criar no SGP o cliente Carla' },
        },
        sgp_clientes: { 77: { id: 77, nome: 'Outro', cpfcnpj: CPF_COPIA } },
        sgp_contratos: { 777: { id_contrato: 777, id_cliente: 77, contratoCentralLogin: 'ocupado.login' } },
    };
}

function montar(extra = {}) {
    const db = criarFirestoreFalso({ ...base(), ...extra }, { exigirLimit: true });
    return { db, ed: E.criarEdicao({ db, agora: () => AGORA }) };
}
const ATOR = { id: 'u1', nome: 'Atendente' };
const OUTRO = { id: 'u2', nome: 'Outro' };

async function erro(p) {
    try { await p; } catch (e) { return e; }
    assert.fail('deveria ter lancado');
}

describe('normalizadores (os mesmos da auditoria)', () => {
    test('contatos: tipo, valor e avisos conferidos; derivados celulares/telefones/emails', () => {
        const n = E.normalizarCliente({
            chave: 'chave-0001', versao: 1, contatos: [
                { tipo: 'whatsapp', valor: '(81) 98888-7777', avisos: ['cobranca', 'os'] },
                { tipo: 'fixo', valor: '81 3333-4444', avisos: ['os'] },
                { tipo: 'email', valor: 'X@Y.COM', avisos: ['pagamento'] },
            ],
        });
        assert.deepStrictEqual(n.erros, []);
        assert.deepStrictEqual(n.mudanca.contatos, { celulares: ['81988887777'], telefones: ['8133334444'], emails: ['x@y.com'] });
        assert.deepStrictEqual(E.fonesCobranca(n.mudanca.contatos_lista), ['81988887777']);
        const ruim = E.normalizarCliente({ chave: 'chave-0001', versao: 1, contatos: [{ tipo: 'pombo', valor: '1' }, { tipo: 'celular', valor: '12' }, { tipo: 'celular', valor: '81988887777', avisos: ['spam'] }] });
        assert.deepStrictEqual(ruim.erros.map((e) => e.campo), ['contatos.0.tipo', 'contatos.1.valor', 'contatos.2.avisos']);
    });

    test('campo desconhecido, segredo, sem chave/versao e corpo vazio = erro', () => {
        const n = E.normalizarCliente({ nome: 'Ana', status: 'pago', senha_wifi: 'x' });
        const campos = n.erros.map((e) => e.campo);
        for (const c of ['status', 'senha_wifi', 'chave', 'versao']) assert.ok(campos.includes(c), c);
        assert.ok(E.normalizarContrato({ chave: 'chave-0001', versao: 1 }).erros.some((e) => e.campo === 'corpo'));
        assert.ok(E.normalizarServico({ chave: 'chave-0001', versao: 1, login: 'Com Espaco' }).erros.some((e) => e.campo === 'login'));
    });

    test('auditoria grava o corpo normalizado, nunca o cru', () => {
        const a = E.corpoParaAuditoria('servico', { chave: 'chave-0001', versao: 1, login: 'NOVO.LOGIN', lixo: { senha: 'x' } });
        assert.deepStrictEqual(a.campos, { login: 'novo.login' });
        assert.ok(!JSON.stringify(a).includes('"x"'));
        const f = E.corpoParaAuditoria('financeiro', { vencimento_dia: 20 });
        assert.deepStrictEqual(f.campos, { vencimento_dia: 20 });
    });
});

describe('bloco Dados (cliente)', () => {
    test('nome + contatos: versao sobe, telefones da cobranca mesclados (remocao confirmada), antes/depois gravado', async () => {
        const { db, ed } = montar();
        // Numero que so a lista de cobranca tem (o cadastro nunca teve): fica.
        await db.collection('clientes').doc('c100').update({ telefones: ['81999990000', '81955554444'] });
        const corpo = {
            chave: 'salvar-0001', versao: 2, nome: 'Ana Souza Lima',
            contatos: [
                { tipo: 'celular', valor: '81911112222', avisos: ['cobranca'] },
                { tipo: 'celular', valor: '81999990000', avisos: ['os'] },
                { tipo: 'email', valor: 'ana@x.com', avisos: [] },
            ],
        };
        // PR #79 item 3: 81999990000 deixa de receber cobranca -> confirmar antes.
        const conf = await erro(ed.editarCliente('10', corpo, ATOR));
        assert.strictEqual(conf.status, 409);
        assert.strictEqual(conf.corpo.codigo, 'confirmar_remocao_telefones');
        assert.deepStrictEqual(conf.corpo.telefones, ['81999990000']);
        const r = await ed.editarCliente('10', { ...corpo, chave: 'salvar-0001b', remover_telefones: ['(81) 99999-0000'] }, ATOR);
        assert.strictEqual(r.versao, 3);
        assert.deepStrictEqual(r.mudou.map((c) => c.campo).sort(), ['contatos_lista', 'nome']);
        const cli = db._doc('cad_clientes', '10');
        assert.strictEqual(cli.nome, 'Ana Souza Lima');
        assert.deepStrictEqual(cli.contatos.celulares, ['81911112222', '81999990000']);
        const cob = db._doc('clientes', 'c100');
        assert.strictEqual(cob.nome, 'Ana Souza Lima');
        assert.deepStrictEqual(cob.telefones, ['81911112222', '81955554444']);
        assert.deepStrictEqual(cob.telefones_sufixo, ['11112222', '55554444']);
        assert.deepStrictEqual(r.cobranca.telefones.c100, { removidos: ['81999990000'], mantidos: ['81955554444'] });
        // PR #79 item 4: o SGP conhece o cliente -> nome novo vai para "Aplicar no SGP".
        const item = db._doc('pendencias_sgp', '100-outro');
        assert.deepStrictEqual(item.campos, { sgp_cliente_id: '10', nome: 'Ana Souza Lima' });
        assert.strictEqual(r.aplicar_no_sgp[0].pendencia_id, '100-outro');
        assert.strictEqual(cob.status, 'pago', 'status nunca muda aqui');
        assert.deepStrictEqual(r.cobranca.atualizados, ['c100']);
        assert.deepStrictEqual(r.cobranca.pulados.map((p) => p.pulado), ['cobranca_de_outro_contrato'], 'c101 segue outro contrato');
        assert.strictEqual(db._doc('clientes', 'c101').nome, 'Ana Souza', 'registro de outro contrato nao muda');
        const [[, reg]] = db._docs('cad_edicoes');
        assert.strictEqual(reg.campos.find((c) => c.campo === 'nome').antes, 'Ana Souza');
        assert.strictEqual(reg.usuario_id, 'u1');
    });

    test('mesma chave = mesma resposta, nada em dobro; outra chave com versao velha = 409 com o atual', async () => {
        const { db, ed } = montar();
        const corpo = { chave: 'salvar-0002', versao: 2, nome: 'Ana S.' };
        const a = await ed.editarCliente('10', corpo, ATOR);
        const escritas = db.escritas.total;
        const b = await ed.editarCliente('10', corpo, ATOR);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.versao, a.versao);
        assert.strictEqual(db.escritas.total, escritas, 'repetir nao grava');
        const outro = await erro(ed.editarCliente('10', { ...corpo, nome: 'Ana T.' }, ATOR));
        assert.strictEqual(outro.status, 409);
        assert.strictEqual(outro.corpo.codigo, 'chave_reusada');
        const velho = await erro(ed.editarCliente('10', { chave: 'salvar-0003', versao: 2, nome: 'Ana V.' }, OUTRO));
        assert.strictEqual(velho.status, 409);
        assert.strictEqual(velho.corpo.codigo, 'versao');
        assert.strictEqual(velho.corpo.atual.nome, 'Ana S.');
        assert.strictEqual(velho.corpo.atual.versao, 3);
        assert.ok(Array.isArray(velho.corpo.atual.contatos_lista), 'o atual vem com a lista de contatos');
    });

    test('nada mudou = 409 sem_mudanca, sem gravar', async () => {
        const { db, ed } = montar();
        const antes = db.escritas.total;
        const e = await erro(ed.editarCliente('10', { chave: 'salvar-0004', versao: 2, nome: 'Ana Souza' }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'sem_mudanca');
        assert.strictEqual(db.escritas.total, antes);
    });

    test('cliente so com contrato de socio = 409 registro_do_sgp', async () => {
        const { ed } = montar();
        const e = await erro(ed.editarCliente('20', { chave: 'salvar-0005', versao: 1, nome: 'Beto Novo' }, ATOR));
        assert.strictEqual(e.status, 409);
        assert.strictEqual(e.corpo.codigo, 'registro_do_sgp');
    });

    test('cliente na lista de cobranca sem telefone de "cobranca" = 400', async () => {
        const { ed } = montar();
        const e = await erro(ed.editarCliente('10', { chave: 'salvar-0006', versao: 2, contatos: [{ tipo: 'celular', valor: '81911112222', avisos: ['os'] }] }, ATOR));
        assert.strictEqual(e.status, 400);
        assert.strictEqual(e.corpo.codigo, 'sem_contato_cobranca');
    });

    test('CPF/CNPJ: so acesso total; duplicado barra; troca a reserva e projeta o cpf', async () => {
        const { db, ed } = montar();
        const sem = await erro(ed.editarCliente('30', { chave: 'doc-00001', versao: 1, cpfcnpj: CPF_NOVO }, ATOR));
        assert.strictEqual(sem.status, 403);
        assert.strictEqual(sem.corpo.codigo, 'documento_requer_acesso_total');
        const dupCopia = await erro(ed.editarCliente('30', { chave: 'doc-00002', versao: 1, cpfcnpj: CPF_COPIA }, ATOR, { acessoTotal: true }));
        assert.strictEqual(dupCopia.corpo.codigo, 'documento_duplicado');
        const dupNosso = await erro(ed.editarCliente('30', { chave: 'doc-00003', versao: 1, cpfcnpj: CPF_ANA }, ATOR, { acessoTotal: true }));
        assert.strictEqual(dupNosso.corpo.codigo, 'documento_duplicado');
        assert.strictEqual(dupNosso.corpo.existentes[0].cliente_id, '10');
        const tipo = await erro(ed.editarCliente('30', { chave: 'doc-00004', versao: 1, cpfcnpj: CNPJ_OK }, ATOR, { acessoTotal: true }));
        assert.strictEqual(tipo.corpo.codigo, 'tipo_documento', 'CNPJ pede tipo PJ junto');
        const ok = await ed.editarCliente('30', { chave: 'doc-00005', versao: 1, cpfcnpj: CPF_NOVO }, ATOR, { acessoTotal: true });
        assert.strictEqual(ok.versao, 2);
        assert.strictEqual(db._doc('cad_documentos', CPF_CARLA), undefined, 'reserva velha saiu');
        assert.strictEqual(db._doc('cad_documentos', CPF_NOVO).cliente_id, '30');
        assert.strictEqual(db._doc('clientes', 'c300').cpf, CPF_NOVO);
        const pj = await ed.editarCliente('30', { chave: 'doc-00006', versao: 2, tipo: 'PJ', cpfcnpj: CNPJ_OK, pj: { nome_fantasia: 'Carla ME' } }, ATOR, { acessoTotal: true });
        assert.strictEqual(db._doc('cad_clientes', '30').tipo, 'PJ');
        assert.ok(pj.mudou.some((c) => c.campo === 'pj'));
    });

    test('A2: contrato novo para cliente com lista editada usa so a lista do painel', async () => {
        const { db, ed } = montar();
        await ed.editarCliente('10', { chave: 'salvar-0007', versao: 2, contatos: [{ tipo: 'celular', valor: '81911112222', avisos: ['cobranca'] }], remover_telefones: ['81999990000'] }, ATOR);
        const nc = NC.criarNovoCliente({ db });
        const s = await nc.simular({ onde: { cep: '55000000', logradouro: 'Rua', numero: '1', bairro: 'B', cidade: 'C', pop_id: '1' }, plano: { plano_id: 'p1', vencimento_dia: 10 } }, { clienteExistenteId: '10', acessoTotal: true });
        assert.strictEqual(s.previa.rede.aplicar_no_sgp.campos.celular, '81911112222', 'o celular removido nao volta pela copia');
    });
});

describe('anotacoes', () => {
    test('append-only, idempotente, vale em registro do SGP, alerta ativo hoje', async () => {
        const { db, ed } = montar();
        const a = await ed.anotar('20', { chave: 'anot-00001', texto: 'Nao ligar depois das 20h', alerta: true }, ATOR);
        assert.strictEqual(a.repetido, false);
        assert.deepStrictEqual(a.anotacao.alerta, { inicio: '2026-12-06', fim: null });
        assert.strictEqual(a.anotacao.corpo_hash, undefined);
        const b = await ed.anotar('20', { chave: 'anot-00001', texto: 'Nao ligar depois das 20h', alerta: true }, ATOR);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(db._docs('cad_clientes/20/anotacoes').length, 1);
        assert.strictEqual((await erro(ed.anotar('20', { chave: 'anot-00001', texto: 'outra coisa' }, ATOR))).corpo.codigo, 'chave_reusada');
        await ed.anotar('20', { chave: 'anot-00002', texto: 'Alerta vencido', alerta: { inicio: '2026-01-01', fim: '2026-02-01' } }, ATOR);
        await ed.anotar('20', { chave: 'anot-00003', texto: 'Sem alerta', tipo: 'contrato', contrato_id: '200' }, ATOR);
        const l = await ed.anotacoes('20');
        assert.strictEqual(l.itens.length, 3);
        assert.deepStrictEqual(l.alertas.map((x) => x.texto), ['Nao ligar depois das 20h']);
        const outro = await erro(ed.anotar('20', { chave: 'anot-00004', texto: 'Contrato errado', contrato_id: '100' }, ATOR));
        assert.strictEqual(outro.corpo.codigo, 'contrato_de_outro_cliente');
        assert.strictEqual((await erro(ed.anotar('999', { chave: 'anot-00005', texto: 'quem?' }, ATOR))).status, 404);
        assert.strictEqual(await ed.anotacoes('999'), null);
    });
});

describe('bloco Contrato (cadastro)', () => {
    test('endereco de instalacao: lista de cobranca + "Aplicar no SGP" (o SGP conhece o contrato)', async () => {
        const { db, ed } = montar();
        const r = await ed.editarContrato('100', {
            chave: 'ctr-00001', versao: 3, observacao: 'portao azul', tags: ['vip', 'vip', 'rural'],
            endereco_instalacao: { cep: '55000-000', logradouro: 'Rua Nova', numero: '50', bairro: 'Centro', cidade: 'Caruaru', uf: 'pe' },
            fidelidade: { inicio: '2026-01-01', fim: '2027-01-01', meses: 12, multa: 300 },
        }, ATOR);
        assert.strictEqual(r.versao, 4);
        const c = db._doc('cad_contratos', '100');
        assert.deepStrictEqual(c.tags, ['vip', 'rural']);
        assert.strictEqual(c.endereco_instalacao.uf, 'PE');
        assert.strictEqual(db._doc('clientes', 'c100').endereco, 'Rua Nova - Centro');
        assert.strictEqual(db._doc('clientes', 'c100').numero, '50');
        const item = db._doc('pendencias_sgp', '100-endereco');
        assert.strictEqual(item.estado, 'aberta');
        assert.match(item.campos.endereco_instalacao, /Rua Nova, 50/);
        assert.strictEqual(r.aplicar_no_sgp[0].pendencia_id, '100-endereco');
    });

    test('registro do SGP = 409; fidelidade com fim antes do inicio = 400', async () => {
        const { ed } = montar();
        assert.strictEqual((await erro(ed.editarContrato('200', { chave: 'ctr-00002', versao: 1, observacao: 'x y z' }, ATOR))).corpo.codigo, 'registro_do_sgp');
        const f = await erro(ed.editarContrato('100', { chave: 'ctr-00003', versao: 3, fidelidade: { inicio: '2027-01-01', fim: '2026-01-01' } }, ATOR));
        assert.strictEqual(f.status, 400);
    });
});

describe('dinheiro do contrato (vencimento, forma, plano)', () => {
    test('vencimento sem carne Efi: dia na lista muda (status nao), item "vencimento" no SGP', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('100', { chave: 'fin-00001', versao: 3, vencimento_dia: 20, forma_cobranca: 'pix' }, ATOR);
        assert.strictEqual(db._doc('cad_contratos', '100').vencimento_dia, 20);
        const cob = db._doc('clientes', 'c100');
        assert.strictEqual(cob.dia_vencimento, 20);
        assert.strictEqual(cob.forma_pagamento, 'pix');
        assert.strictEqual(cob.status, 'pago');
        assert.strictEqual(r.carne, null);
        assert.deepStrictEqual(db._doc('pendencias_sgp', '100-vencimento').campos, { vencimento_dia: 20 });
        assert.deepStrictEqual(db._doc('pendencias_sgp', '100-forma_cobranca').campos, { forma_cobranca: 'pix' });
    });

    test('dia fora da lista, plano desativado/de outro POP = 400; contrato cancelado = 409', async () => {
        const { ed } = montar();
        for (const corpo of [{ vencimento_dia: 15 }, { plano_id: 'p3' }, { plano_id: 'p4' }, { plano_id: 'nao-existe' }]) {
            const e = await erro(ed.editarFinanceiro('100', { chave: 'fin-00002', versao: 3, ...corpo }, ATOR));
            assert.strictEqual(e.status, 400, JSON.stringify(corpo));
        }
        assert.strictEqual((await erro(ed.editarFinanceiro('301', { chave: 'fin-00003', versao: 1, vencimento_dia: 20 }, ATOR))).corpo.codigo, 'contrato_cancelado');
        assert.strictEqual((await erro(ed.editarFinanceiro('200', { chave: 'fin-00004', versao: 1, vencimento_dia: 20 }, ATOR))).corpo.codigo, 'registro_do_sgp');
    });

    test('trocar plano: preco do plano novo, lista de cobranca, item "plano" com o id do SGP', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('100', { chave: 'fin-00005', versao: 3, plano_id: 'p2' }, ATOR);
        const c = db._doc('cad_contratos', '100');
        assert.strictEqual(c.valor_centavos, 12990);
        assert.strictEqual(c.plano_sgp_id, '2');
        assert.ok(r.mudou.some((x) => x.campo === 'valor_centavos' && x.antes === 9990 && x.depois === 12990));
        const cob = db._doc('clientes', 'c100');
        assert.strictEqual(cob.plano, 'Fibra 500');
        assert.strictEqual(cob.valor_centavos, 12990);
        assert.deepStrictEqual(db._doc('pendencias_sgp', '100-plano').campos, { plano_sgp_id: '2' });
        assert.strictEqual(r.rede.estado, 'sgp');
    });

    test('carne Efi ativo: oferta de substituicao; dia da lista espera; contrato A2 atualiza o item de login', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('300', { chave: 'fin-00006', versao: 1, vencimento_dia: 20, plano_id: 'p2' }, ATOR);
        assert.strictEqual(r.carne.oferta, 'substituir_carne');
        assert.strictEqual(r.carne.motivo, 'troca_plano');
        const k = r.carne.carnes[0];
        assert.strictEqual(k.carne_id, 'k1');
        assert.strictEqual(k.parcelas_futuras, 2);
        assert.deepStrictEqual(k.simular.corpo, { motivo: 'troca_plano', cliente_id: 'c300', parcelas: 2, dia_vencimento: 20, plano_id: 'p2' });
        assert.strictEqual(k.substituir.permissao, 'carne.emitir');
        assert.strictEqual(db._doc('clientes', 'c300').dia_vencimento, 10, 'dia muda so com a substituicao');
        // PR #79 item 5: plano/valor da lista tambem esperam a substituicao.
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, undefined);
        assert.strictEqual(db._doc('clientes', 'c300').plano, 'Fibra 300');
        assert.deepStrictEqual(db._doc('cad_contratos', '300').plano_pendente_carne, { plano: 'Fibra 500', plano_id: 'p2', valor_centavos: 12990, desde: '2026-12-06T15:00:00.000Z' });
        assert.strictEqual(db._doc('cad_contratos', '300').vencimento_pendente_carne.dia, 20);
        assert.ok(r.avisos.some((a) => a.startsWith('dia_aguarda_carne')));
        // O SGP ainda nao conhece o contrato: so o item "criar login" ganha os campos.
        const login = db._doc('pendencias_sgp', '300-login');
        assert.strictEqual(login.campos.vencimento_dia, 20);
        assert.strictEqual(login.campos.plano_sgp_id, '2');
        assert.strictEqual(login.campos.login, 'carla.nova');
        assert.strictEqual(db._doc('pendencias_sgp', '300-vencimento'), undefined);
        assert.strictEqual(r.aplicar_no_sgp[0].estado, 'item_login_atualizado');
        assert.strictEqual(r.rede.estado, 'radius_pendente');
    });

    test('registro de cobranca de outro contrato nao muda; simular nao grava', async () => {
        const { db, ed } = montar();
        const antes = db.escritas.total;
        const s = await ed.simularFinanceiro('101', { vencimento_dia: 30 }, ATOR);
        assert.strictEqual(db.escritas.total, antes, 'simular nao escreve');
        assert.strictEqual(s.pode_salvar, true);
        assert.strictEqual(s.cobranca.pulado, 'cobranca_de_outro_contrato');
        await ed.editarFinanceiro('101', { chave: 'fin-00007', versao: 1, vencimento_dia: 30 }, ATOR);
        assert.strictEqual(db._doc('clientes', 'c101').dia_vencimento, 10);
    });
});

describe('bloco Servico/Rede', () => {
    test('login: unico (copia do SGP), reserva trocada, `senha` da lista, "Aplicar no SGP" (rede do SGP)', async () => {
        const { db, ed } = montar();
        const ocupado = await erro(ed.editarServico('s100', { chave: 'srv-00001', versao: 1, login: 'ocupado.login' }, ATOR));
        assert.strictEqual(ocupado.corpo.codigo, 'login_em_uso');
        const reservado = await erro(ed.editarServico('s100', { chave: 'srv-00002', versao: 1, login: 'carla.nova' }, ATOR));
        assert.strictEqual(reservado.corpo.codigo, 'login_em_uso');
        const r = await ed.editarServico('s100', { chave: 'srv-00003', versao: 1, login: 'ana.lima', mac: 'aa-bb-cc-dd-ee-ff', cto: 'CTO-7', cto_porta: 3 }, ATOR);
        const s = db._doc('cad_servicos', 's100');
        assert.strictEqual(s.login, 'ana.lima');
        assert.strictEqual(s.login_min, 'ana.lima');
        assert.strictEqual(s.mac, 'AA:BB:CC:DD:EE:FF');
        assert.strictEqual(db._doc('cad_logins', 'ana.lima').servico_id, 's100');
        // PR #79 item 9: rede do SGP -> `senha` da lista so muda ao concluir o item.
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.souza');
        assert.deepStrictEqual(r.cobranca.ao_concluir_item, ['senha']);
        const item = db._doc('pendencias_sgp', '100-rede');
        assert.deepStrictEqual(item.projetar_cobranca, { cliente_id: 'c100', contrato_id: '100', campos: { senha: 'ana.lima' } });
        assert.deepStrictEqual(item.campos, { login: 'ana.lima', mac: 'AA:BB:CC:DD:EE:FF' });
        assert.match(item.descricao, /login ana\.souza/);
        assert.strictEqual(r.rede.estado, 'aplicar_no_sgp');
        // Login liberado por cancelamento pode ser reusado.
        const livre = await ed.editarServico('s100', { chave: 'srv-00004', versao: 2, login: 'carla.velha' }, ATOR);
        assert.strictEqual(livre.versao, 3);
        assert.strictEqual(db._doc('cad_logins', 'ana.lima'), undefined, 'a reserva do login anterior saiu');
    });

    test('rede nossa: RADIUS pendente, sem item; reserva antiga trocada; servico inativo = 409', async () => {
        const { db, ed } = montar({ pendencias_sgp: {} });
        const r = await ed.editarServico('s300', { chave: 'srv-00005', versao: 1, login: 'carla.n', onu_serial: 'zteg1234abcd' }, ATOR);
        assert.strictEqual(r.rede.estado, 'radius_pendente');
        assert.deepStrictEqual(r.aplicar_no_sgp, []);
        assert.strictEqual(db._doc('cad_logins', 'carla.nova'), undefined);
        assert.strictEqual(db._doc('cad_logins', 'carla.n').contrato_id, '300');
        assert.deepStrictEqual(db._doc('cad_servicos', 's300').onu, { serial: 'ZTEG1234ABCD' });
        assert.strictEqual(db._doc('clientes', 'c300').senha, 'carla.n');
        assert.strictEqual((await erro(ed.editarServico('s301', { chave: 'srv-00006', versao: 2, cto: 'X' }, ATOR))).corpo.codigo, 'servico_inativo');
    });

    test('limpar campo de rede: item nao fecha sozinho pela copia (sem o campo)', async () => {
        const { db, ed } = montar();
        await ed.editarServico('s100', { chave: 'srv-00008', versao: 1, mac: 'AA:BB:CC:DD:EE:FF' }, ATOR);
        await ed.editarServico('s100', { chave: 'srv-00009', versao: 2, mac: null }, ATOR);
        const item = db._doc('pendencias_sgp', '100-rede');
        assert.deepStrictEqual(item.campos, { mac: '(limpar)' });
        assert.strictEqual(require('../services/cadastro/aplicarSgp').itemCumprido(item, { status: 'ativo' }), false);
    });

    test('so CTO/porta: nada vai ao SGP', async () => {
        const { db, ed } = montar();
        const r = await ed.editarServico('s100', { chave: 'srv-00007', versao: 1, cto: 'CTO-1', cto_porta: 8 }, ATOR);
        assert.strictEqual(r.rede, null);
        assert.strictEqual(db._doc('pendencias_sgp', '100-rede'), undefined);
    });
});

describe('CNPJ alfanumerico (Receita Federal, desde 07/2026)', () => {
    // Exemplo oficial da Receita: 12.ABC.345/01DE-35 (valor = codigo ASCII - 48, modulo 11).
    const ALFA = '12ABC34501DE35';

    test('aceita letra nas 12 primeiras posicoes, maiusculo, DV numerico; numerico e CPF iguais a antes', () => {
        assert.deepStrictEqual(NC.lerDocumento('12.abc.345/01de-35'), { tipo: 'PJ', digitos: ALFA });
        assert.strictEqual(NC.cnpjValido('12ABC34501DE36'), false, 'DV errado');
        assert.strictEqual(NC.cnpjValido('12ABC34501DE3A'), false, 'DV com letra');
        assert.strictEqual(NC.cnpjValido('AAAAAAAAAAAAAA'), false);
        assert.deepStrictEqual(NC.lerDocumento('11.222.333/0001-81'), { tipo: 'PJ', digitos: CNPJ_OK });
        assert.deepStrictEqual(NC.lerDocumento(CPF_ANA), { tipo: 'PF', digitos: CPF_ANA });
        assert.strictEqual(NC.lerDocumento(`${CPF_ANA.slice(0, 10)}A`), null, 'CPF nao tem letra');
        assert.strictEqual(NC.formatarDocumento(ALFA), '12.ABC.345/01DE-35');
    });

    test('verificar acha o duplicado na copia; editar troca a reserva com a chave alfanumerica', async () => {
        const { db, ed } = montar({ sgp_clientes: { 88: { id: 88, nome: 'Empresa Alfa', cpfcnpj: '12.ABC.345/01DE-35' } } });
        const v = await NC.criarNovoCliente({ db }).verificarDocumento('12abc34501de35');
        assert.strictEqual(v.cpfcnpj, ALFA);
        assert.strictEqual(v.existentes[0].sgp_cliente_id, '88');
        const dup = await erro(ed.editarCliente('30', { chave: 'alfa-0001', versao: 1, tipo: 'PJ', cpfcnpj: '12.abc.345/01de-35' }, ATOR, { acessoTotal: true }));
        assert.strictEqual(dup.corpo.codigo, 'documento_duplicado');
        const { db: db2, ed: ed2 } = montar();
        await ed2.editarCliente('30', { chave: 'alfa-0002', versao: 1, tipo: 'PJ', cpfcnpj: '12.abc.345/01de-35' }, ATOR, { acessoTotal: true });
        assert.strictEqual(db2._doc('cad_clientes', '30').cpfcnpj, ALFA);
        assert.strictEqual(db2._doc('cad_documentos', ALFA).cliente_id, '30');
        assert.strictEqual(db2._doc('clientes', 'c300').cpf, ALFA);
    });

    test('importacao guarda o CNPJ com as letras (nao vira so digitos)', () => {
        const { planejar } = require('../services/cadastro/importar');
        const r = planejar({ sgpClientes: [{ id: 88, nome: 'Empresa Alfa', cpfcnpj: '12.ABC.345/01DE-35' }], sgpContratos: [] });
        const w = r.escritas.find((e) => e.colecao === 'cad_clientes' && e.id === '88');
        assert.strictEqual(w.dados.cpfcnpj, ALFA);
        assert.strictEqual(w.dados.tipo, 'PJ');
    });
});

describe('revisao adversarial do PR #79', () => {
    test('item 1: importacao nao sobrescreve cliente com contrato de registro nosso no NOSSO banco; vira divergencia', () => {
        const { planejar } = require('../services/cadastro/importar');
        const cad = {
            clientes: new Map([['10', { nome: 'Ana Editada', _hash_sgp: 'velho', versao: 5 }]]),
            contratos: new Map([['100', { cliente_id: '10', autoridade_registro: 'nosso', versao: 3 }]]),
            servicos: new Map(),
        };
        const r = planejar({ sgpClientes: [{ id: 10, nome: 'Ana do SGP', contratos: [{ id: 500, pop_id: 2 }] }], sgpContratos: [], cad });
        assert.ok(!r.escritas.some((e) => e.colecao === 'cad_clientes' && e.id === '10'), 'nao escreve o cliente');
        assert.ok(r.relatorio.divergencias.some((d) => d.cliente_id === '10' && d.campo === 'cliente'));
    });

    test('item 2: tipo x documento so e conferido quando um dos dois muda', async () => {
        const m = montar();
        await m.db.collection('cad_clientes').doc('10').update({ tipo: 'PF', cpfcnpj: CNPJ_OK });
        const r = await m.ed.editarCliente('10', { chave: 'tipo-0001', versao: 2, observacao: 'cadastro velho' }, ATOR);
        assert.strictEqual(r.versao, 3, 'documento velho inconsistente nao trava outra edicao');
        const e = await erro(m.ed.editarCliente('10', { chave: 'tipo-0002', versao: 3, tipo: 'PF' }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'sem_mudanca');
        const e2 = await erro(m.ed.editarCliente('30', { chave: 'tipo-0003', versao: 1, tipo: 'PJ' }, ATOR));
        assert.strictEqual(e2.corpo.codigo, 'tipo_documento', 'mudou o tipo e o documento e valido: confere');
    });

    test('item 6: forma para pix com carne ativo oferece cancelar parcelas, nunca cancela', async () => {
        const { db, ed } = montar();
        const r = await ed.editarFinanceiro('300', { chave: 'forma-0001', versao: 1, forma_cobranca: 'pix' }, ATOR);
        assert.strictEqual(r.cancelar_parcelas.oferta, 'cancelar_parcelas_futuras');
        assert.strictEqual(r.cancelar_parcelas.simular.rota, 'POST /api/efi/cliente/c300/cancelar-parcelas/simular');
        assert.strictEqual(r.cancelar_parcelas.cancelar.permissao, 'carne.emitir');
        assert.strictEqual(db._doc('efi_carnes', 'k1').status, 'ativo');
        assert.strictEqual(db._doc('clientes', 'c300').forma_pagamento, 'pix');
        const b = await ed.editarFinanceiro('100', { chave: 'forma-0002', versao: 3, forma_cobranca: 'pix' }, ATOR);
        assert.strictEqual(b.cancelar_parcelas, null, 'sem carne ativo: nada a oferecer');
    });

    test('item 7: substituicao que deu certo fecha as marcas e leva plano/valor a lista; marca velha vira alerta na ficha', async () => {
        const { db, ed } = montar();
        await ed.editarFinanceiro('300', { chave: 'subst-0001', versao: 1, vencimento_dia: 20, plano_id: 'p2' }, ATOR);
        const { criarCadastro } = require('../services/cadastro/contratos');
        const dezDias = criarCadastro({ db, agora: () => AGORA + 10 * 86400000 });
        assert.deepStrictEqual((await dezDias.lerContrato('300')).alertas.map((a) => a.codigo), ['dia_aguarda_carne', 'plano_aguarda_carne']);
        assert.deepStrictEqual((await criarCadastro({ db, agora: () => AGORA }).lerContrato('300')).alertas, []);
        const { criarSubstituicao } = require('../services/efi/substituicao');
        const f = await criarSubstituicao({ db, efi: {}, fluxo: {}, agora: () => AGORA }).fecharPendentesDoCadastro('c300', { dia_vencimento: 20, plano_id: 'p2' });
        assert.deepStrictEqual(f, [{ contrato_id: '300', campos: ['vencimento_pendente_carne', 'plano_pendente_carne'] }]);
        const k = db._doc('cad_contratos', '300');
        assert.strictEqual(k.vencimento_pendente_carne, null);
        assert.strictEqual(k.plano_pendente_carne, null);
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 12990);
        assert.strictEqual(db._doc('clientes', 'c300').plano, 'Fibra 500');
    });

    test('item 8: ciclo muda com status pago = 409; confirmado, o status sai do historico do ciclo novo', async () => {
        const { db, ed } = montar();
        const e = await erro(ed.editarFinanceiro('100', { chave: 'ciclo-0001', versao: 3, vencimento_dia: 30 }, ATOR));
        assert.strictEqual(e.status, 409);
        assert.strictEqual(e.corpo.codigo, 'confirmar_mudanca_ciclo');
        assert.deepStrictEqual(e.corpo.ciclo, { de: '11-2026', para: '12-2026' });
        assert.strictEqual(db._doc('cad_contratos', '100').vencimento_dia, 10, 'nada gravado');
        await ed.editarFinanceiro('100', { chave: 'ciclo-0002', versao: 3, vencimento_dia: 30, confirmar_ciclo: true }, ATOR);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pendente', 'ciclo novo sem registro de pagamento');
        assert.strictEqual(db._doc('clientes', 'c100').dia_vencimento, 30);
        const m = montar({ 'clientes/c100/historico_pagamentos': { '12-2026': { status: 'pago' } } });
        await m.ed.editarFinanceiro('100', { chave: 'ciclo-0003', versao: 3, vencimento_dia: 30, confirmar_ciclo: true }, ATOR);
        assert.strictEqual(m.db._doc('clientes', 'c100').status, 'pago');
        // Mesmo ciclo (10 -> 20): nada a confirmar.
        const n = montar();
        await n.ed.editarFinanceiro('100', { chave: 'ciclo-0004', versao: 3, vencimento_dia: 20 }, ATOR);
        assert.strictEqual(n.db._doc('clientes', 'c100').status, 'pago');
    });

    test('item 9: login novo vai para a `senha` da lista so quando o item "rede" e concluido', async () => {
        const { db, ed } = montar();
        await ed.editarServico('s100', { chave: 'senha-0001', versao: 1, login: 'ana.lima' }, ATOR);
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.souza');
        const aplicarSgp = require('../services/cadastro/aplicarSgp');
        const r = await aplicarSgp.concluir(db, '100-rede', { estado: 'feita', ator: ATOR });
        assert.deepStrictEqual(r.cobranca_projetada, { cliente_id: 'c100', campos: ['senha'] });
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.lima');
        // Rede nossa: projeta na hora.
        const m = montar({ pendencias_sgp: {} });
        await m.ed.editarServico('s300', { chave: 'senha-0002', versao: 1, login: 'carla.n' }, ATOR);
        assert.strictEqual(m.db._doc('clientes', 'c300').senha, 'carla.n');
        // Ignorar o item nao projeta.
        const o = montar();
        await o.ed.editarServico('s100', { chave: 'senha-0003', versao: 1, login: 'ana.lima' }, ATOR);
        await aplicarSgp.concluir(o.db, '100-rede', { estado: 'ignorada', ator: ATOR });
        assert.strictEqual(o.db._doc('clientes', 'c100').senha, 'ana.souza');
    });

    test('item 10: campo de rede limpo vai como null no item "criar login" da A2', async () => {
        const { db, ed } = montar();
        await db.collection('cad_servicos').doc('s300').update({ nas_id: 'nas1', mac: 'AA:BB:CC:DD:EE:FF' });
        await ed.editarServico('s300', { chave: 'limpa-0001', versao: 1, mac: null }, ATOR);
        const item = db._doc('pendencias_sgp', '300-login');
        assert.ok(Object.prototype.hasOwnProperty.call(item.campos, 'mac'));
        assert.strictEqual(item.campos.mac, null);
    });

    test('itens 11 e 12: letra so fica no formato do CNPJ alfanumerico; resto vira digitos (cadastro e SGP)', () => {
        const M = require('../services/cadastro/modelo');
        assert.strictEqual(M.normalizarDocumento('12.abc.345/01de-35'), '12ABC34501DE35');
        assert.strictEqual(M.normalizarDocumento(':52998224725'), '52998224725');
        assert.strictEqual(M.normalizarDocumento('CPF 123.456.789-09 x'), '12345678909', 'letra solta nao vira documento');
        const sgp = require('../services/sgpService');
        assert.strictEqual(sgp.normalizarCpf('12.ABC.345/01DE-35'), '12ABC34501DE35');
        assert.strictEqual(sgp.normalizarCpf(':52998224725'), '52998224725');
        assert.strictEqual(sgp.normalizarCpf('abc'), null);
        const idx = sgp.indexarBase([{ id: 1, nome: 'Empresa Alfa', cpfcnpj: '12.ABC.345/01DE-35', contratos: [] }]);
        assert.ok(idx.porCpf.has('12ABC34501DE35'));
        const ident = sgp.resolverIdentidade({ nome: 'Empresa Alfa', cpf: '12ABC34501DE35' }, idx);
        assert.strictEqual(ident.confiavel, true);
        assert.strictEqual(ident.via, 'cpf');
    });

    test('item 13: carne/instalacao Efi com documento com letra = 400 documento_alfanumerico_efi_nao_confirmado', async () => {
        const { criarFluxo, ErroFluxo } = require('../services/efi/carneFluxo');
        const db = criarFirestoreFalso({
            clientes: { c1: { nome: 'Empresa Alfa', cpf: '12ABC34501DE35', telefones: ['81987654321'], dia_vencimento: 10, plano_id: 'p1' } },
            planos: { p1: { nome: 'Fibra', valor_centavos: 6000, ativo: true } },
        });
        const fluxo = criarFluxo({ db, efi: {}, agora: () => AGORA });
        const sim = await fluxo.simular({ cliente_id: 'c1', parcelas: 3 });
        assert.ok(sim.pendencias.some((p) => p.codigo === 'documento_alfanumerico_efi_nao_confirmado' && p.bloqueia));
        for (const f of [
            () => fluxo.gerarCarne({ cliente_id: 'c1', parcelas: 3, chave: '11111111-1111-4111-8111-111111111111' }),
            () => fluxo.gerarInstalacao({ cliente_id: 'c1', valor_centavos: 5000, vencimento: '2026-12-20', chave: '22222222-2222-4222-8222-222222222222' }),
        ]) {
            const e = await erro(f());
            assert.ok(e instanceof ErroFluxo);
            assert.strictEqual(e.status, 400);
            assert.strictEqual(e.corpo.codigo, 'documento_alfanumerico_efi_nao_confirmado');
        }
    });
});

describe('revisao 2 do PR #79 (rodada final)', () => {
    const aplicarSgp = require('../services/cadastro/aplicarSgp');

    test('item 1: A->B e depois so o MAC: o item de rede acumula e a senha pendente continua', async () => {
        const { db, ed } = montar();
        await ed.editarServico('s100', { chave: 'r2-00001', versao: 1, login: 'ana.lima' }, ATOR);
        await ed.editarServico('s100', { chave: 'r2-00002', versao: 2, mac: 'AA:BB:CC:DD:EE:FF' }, ATOR);
        const item = db._doc('pendencias_sgp', '100-rede');
        assert.deepStrictEqual(item.campos, { login: 'ana.lima', mac: 'AA:BB:CC:DD:EE:FF' }, 'o login nao some do pedido');
        assert.deepStrictEqual(item.projetar_cobranca, { cliente_id: 'c100', contrato_id: '100', campos: { senha: 'ana.lima' } });
        assert.match(item.descricao, /login ana\.souza:/, 'o login no SGP ainda e o de antes');
        assert.match(item.descricao, /login ana\.lima/);
        await aplicarSgp.concluir(db, '100-rede', { estado: 'feita', ator: ATOR });
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.lima');
    });

    test('item 1: A->B->C antes de aplicar: pede C, projeta C, o SGP ainda tem A', async () => {
        const { db, ed } = montar();
        await ed.editarServico('s100', { chave: 'r2-00003', versao: 1, login: 'ana.lima' }, ATOR);
        const r = await ed.editarServico('s100', { chave: 'r2-00004', versao: 2, login: 'ana.costa' }, ATOR);
        assert.deepStrictEqual(r.cobranca.ao_concluir_item, ['senha']);
        const item = db._doc('pendencias_sgp', '100-rede');
        assert.strictEqual(item.campos.login, 'ana.costa');
        assert.strictEqual(item.login_no_sgp, 'ana.souza');
        assert.deepStrictEqual(item.projetar_cobranca.campos, { senha: 'ana.costa' });
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.souza', 'nada na lista antes de aplicar');
        await aplicarSgp.concluir(db, '100-rede', { estado: 'feita', ator: ATOR });
        assert.strictEqual(db._doc('clientes', 'c100').senha, 'ana.costa');
    });

    test('item 1: lista de cobranca que nao segue este login nao recebe projecao (null)', async () => {
        const { db, ed } = montar();
        await db.collection('clientes').doc('c100').update({ senha: 'outra.pessoa' });
        await ed.editarServico('s100', { chave: 'r2-00005', versao: 1, login: 'ana.lima' }, ATOR);
        assert.strictEqual(db._doc('pendencias_sgp', '100-rede').projetar_cobranca, null);
    });

    test('item 2: ciclo novo com pagamento registrado PROMOVE sem perguntar; rebaixar pergunta', async () => {
        const { db, ed } = montar({ 'clientes/c100/historico_pagamentos': { '12-2026': { status: 'pago' } } });
        await db.collection('clientes').doc('c100').update({ status: 'pendente' });
        const r = await ed.editarFinanceiro('100', { chave: 'r2-00006', versao: 3, vencimento_dia: 30 }, ATOR);
        assert.strictEqual(db._doc('clientes', 'c100').status, 'pago');
        assert.ok(r.avisos.some((a) => a.includes('pendente -> pago')));
        const m = montar();
        const e = await erro(m.ed.editarFinanceiro('100', { chave: 'r2-00007', versao: 3, vencimento_dia: 30 }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'confirmar_mudanca_ciclo');
        assert.strictEqual(e.corpo.status_novo, 'pendente');
        // Com carne ativo a pergunta vem ja (o status muda na substituicao).
        const k = montar({ 'clientes/c300/historico_pagamentos': {} });
        await k.db.collection('clientes').doc('c300').update({ status: 'pago' });
        assert.strictEqual((await erro(k.ed.editarFinanceiro('300', { chave: 'r2-00008', versao: 1, vencimento_dia: 30 }, ATOR))).corpo.codigo, 'confirmar_mudanca_ciclo');
    });

    test('item 3: documento numerico (11/14 digitos) nunca muda de chave; letra so em CNPJ alfanumerico valido', () => {
        const M = require('../services/cadastro/modelo');
        assert.strictEqual(M.normalizarDocumento('CPF 529.982.247-25'), '52998224725');
        assert.strictEqual(M.normalizarDocumento('CNPJ: 11.222.333/0001-81'), CNPJ_OK);
        assert.strictEqual(M.normalizarDocumento('12.abc.345/01de-35'), '12ABC34501DE35');
        assert.strictEqual(M.normalizarDocumento('12.abc.345/01de-36'), '123450136', 'DV errado: so digitos');
        assert.strictEqual(M.normalizarDocumento('abc'), '');
        assert.deepStrictEqual(NC.lerDocumento('CPF 529.982.247-25'), { tipo: 'PF', digitos: '52998224725' });
    });

    test('item 4: Efi confere o documento normalizado (texto com "CPF" na frente nao e letra)', async () => {
        const { criarFluxo } = require('../services/efi/carneFluxo');
        const db = criarFirestoreFalso({
            clientes: { c1: { nome: 'Maria da Silva', cpf: 'CPF 529.982.247-25', telefones: ['81987654321'], dia_vencimento: 10, plano_id: 'p1' } },
            planos: { p1: { nome: 'Fibra', valor_centavos: 6000, ativo: true } },
        });
        const sim = await criarFluxo({ db, efi: {}, agora: () => AGORA }).simular({ cliente_id: 'c1', parcelas: 3 });
        assert.ok(!sim.pendencias.some((p) => p.codigo === 'documento_alfanumerico_efi_nao_confirmado'));
    });

    test('item 7: marca so fecha se ainda e a mesma (outro plano pendente fica) e o registro segue o contrato', async () => {
        const { db, ed } = montar();
        await ed.editarFinanceiro('300', { chave: 'r2-00009', versao: 1, plano_id: 'p2' }, ATOR);
        const { criarSubstituicao } = require('../services/efi/substituicao');
        const s = criarSubstituicao({ db, efi: {}, fluxo: {}, agora: () => AGORA });
        assert.deepStrictEqual(await s.fecharPendentesDoCadastro('c300', { plano_id: 'p5' }), [], 'plano diferente do pendente');
        assert.strictEqual(db._doc('cad_contratos', '300').plano_pendente_carne.plano_id, 'p2');
        await db.collection('clientes').doc('c300').update({ contrato_id: 'outro' });
        assert.deepStrictEqual(await s.fecharPendentesDoCadastro('c300', { plano_id: 'p2' }), [], 'registro de outro contrato');
        await db.collection('clientes').doc('c300').update({ contrato_id: '300' });
        assert.strictEqual((await s.fecharPendentesDoCadastro('c300', { plano_id: 'p2' })).length, 1);
        assert.strictEqual(db._doc('clientes', 'c300').valor_centavos, 12990);
    });
});
