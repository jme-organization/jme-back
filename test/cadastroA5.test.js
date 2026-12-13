// test/cadastroA5.test.js — fatia A5 do cadastro proprio (servicos)
//
// Prova (plano cliente-e-contrato, A5 "Como se prova"):
//   - documentos: tipo pelos BYTES (nao pelo mime/nome), 5 MB, sem bucket = 503 sem
//     gravar, registro do SGP = 409, URL assinada curta, remover apaga o arquivo;
//   - lista negra: espelha `bloqueado_cadastro`, o wizard da A2 recusa (verificar,
//     simular e criar), retirar libera e guarda o historico;
//   - comodato: serial unico, recolher abre a tarefa, cancelamento leva os itens,
//     concluir com `comodato_devolvido` devolve;
//   - troca de titular: existente e novo, registro de cobranca com o novo pagador,
//     debito do mes pede confirmacao, carne vira oferta, "Aplicar no SGP", versao;
//   - remover cliente: so vazio/cancelado sem nada aberto, soft delete, acesso total;
//   - vencimentos e fidelidades ofertados usados pelo wizard.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');

function cpf(base9) {
    const d = String(base9).split('').map(Number);
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    d.push(dv(9)); d.push(dv(10));
    return d.join('');
}
const CPF_ANA = cpf('123456789');
const CPF_BIA = cpf('987654321');
const CPF_NOVO = cpf('111444777');
const CPF_NEGRO = cpf('222333444');
const CPF_VAZIO = cpf('555666777');
const CPF_CAIO = cpf('333222111');
const fmt = (d) => `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
const END = { cep: '55000000', logradouro: 'Rua A', numero: '1', bairro: 'Centro', cidade: 'Caruaru', uf: 'PE' };
const AGORA = Date.parse('2026-12-06T15:00:00Z');
const ATOR = { id: 'dono1', nome: 'Dono' };

function base() {
    return {
        sgp_pops: { 1: { id: 1, pop: 'JME' }, 2: { id: 2, pop: 'OURO' } },
        planos: { p1: { nome: 'Fibra 300', valor_centavos: 9990, ativo: true, tipo: 'fibra' } },
        bases: { 1: { nome: 'JME' } },
        'bases/1/datas_base': { d10: { dia: 10 }, d20: { dia: 20 } },
        cad_clientes: {
            10: { nome: 'Ana', tipo: 'PF', cpfcnpj: CPF_ANA, origem: 'nosso', versao: 1, contatos: { celulares: ['81999990000'], telefones: [], emails: [] } },
            20: { nome: 'Bia', tipo: 'PF', cpfcnpj: CPF_BIA, origem: 'nosso', versao: 1, contatos: { celulares: ['81977776666'], telefones: [], emails: [] } },
            30: { nome: 'Socio', tipo: 'PF', origem: 'sgp', versao: 1 },
            40: { nome: 'Vazio', tipo: 'PF', cpfcnpj: CPF_VAZIO, origem: 'nosso', versao: 1 },
            50: { nome: 'Saiu', tipo: 'PF', origem: 'nosso', sgp_cliente_id: '50', versao: 1 },
            60: { nome: 'Caio', tipo: 'PF', cpfcnpj: CPF_CAIO, origem: 'nosso', versao: 1, contatos: { celulares: ['81955554444'], telefones: [], emails: [] } },
        },
        cad_documentos: { [CPF_VAZIO]: { cliente_id: '40' } },
        cad_contratos: {
            100: { cliente_id: '10', pop_id: '1', status: 'ativo', versao: 3, autoridade_registro: 'nosso', origem: 'sgp', sgp_contrato_id: '100', cobranca_cliente_id: 'cb1', endereco_instalacao: END },
            110: { cliente_id: '20', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso' },
            300: { cliente_id: '30', pop_id: '2', status: 'ativo', versao: 1, autoridade_registro: 'sgp', origem: 'sgp' },
            500: { cliente_id: '50', pop_id: '1', status: 'cancelado', versao: 2, autoridade_registro: 'nosso', origem: 'sgp', cobranca_cliente_id: 'cb5' },
            600: { cliente_id: '60', pop_id: '1', status: 'ativo', versao: 1, autoridade_registro: 'nosso', origem: 'nosso', cobranca_cliente_id: 'cb6' },
        },
        cad_servicos: { s100: { contrato_id: '100', cliente_id: '10', login: 'ana', login_min: 'ana', origem: 'sgp' } },
        cad_logins: { ana: { login: 'ana', contrato_id: '100', cliente_id: '10' } },
        clientes: {
            cb1: { nome: 'Ana', cpf: CPF_ANA, telefones: ['81999990000'], status: 'pago', contrato_id: '100', dia_vencimento: 10 },
            cb5: { nome: 'Saiu', status: 'cancelado', contrato_id: '500' },
            cb6: { nome: 'Caio', cpf: CPF_CAIO, status: 'pago', contrato_id: '600' },
        },
    };
}

function armFalso({ disponivel = true, falharApagar = false } = {}) {
    const a = {
        disponivel, salvos: [], apagados: [], urls: [],
        async salvar(caminho, buf, o) { a.salvos.push({ caminho, tamanho: buf.length, ...o }); },
        async urlAssinada(caminho, o) { a.urls.push({ caminho, ...o }); return `https://storage.test/${caminho}?assinatura=x`; },
        async apagar(caminho) { if (falharApagar) throw new Error('storage fora'); a.apagados.push(caminho); },
    };
    return a;
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
const PDF = Buffer.from('%PDF-1.4\n%teste\n').toString('base64');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString('base64');
const EXE = Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1').toString('base64');

async function erro(promessa) {
    try { await promessa; } catch (e) { return e; }
    assert.fail('deveria ter recusado');
}

describe('A5 — documentos do cliente', () => {
    const { criarDocumentos, formatoDe, corpoParaAuditoria } = require('../services/cadastro/documentos');
    let db; let arm; let svc;
    beforeEach(() => {
        db = criarFirestoreFalso(base(), { exigirLimit: true });
        arm = armFalso();
        svc = criarDocumentos({ db, armazenamento: arm, agora: () => AGORA });
    });

    test('tipo sai dos bytes: PDF, PNG, JPG passam; executavel nao', () => {
        assert.strictEqual(formatoDe(Buffer.from(PDF, 'base64')).ext, 'pdf');
        assert.strictEqual(formatoDe(Buffer.from(PNG, 'base64')).ext, 'png');
        assert.strictEqual(formatoDe(Buffer.from(JPG, 'base64')).ext, 'jpg');
        assert.strictEqual(formatoDe(Buffer.from(EXE, 'base64')), null);
    });

    test('PNG mandado como "PDF" com nome de caminho: grava como PNG, nome nosso, attachment', async () => {
        const r = await svc.enviar('10', { chave: 'doc-0000001', tipo: 'rg', mime: 'application/pdf', nome_arquivo: '../../etc/rg da ana.pdf', conteudo_base64: `data:application/pdf;base64,${PNG}` }, ATOR);
        assert.strictEqual(r.repetido, false);
        assert.strictEqual(r.documento.formato, 'png');
        assert.strictEqual(r.documento.mime, 'image/png');
        assert.strictEqual(r.documento.nome_arquivo, 'rg da ana.pdf');
        assert.strictEqual(r.documento.caminho, undefined, 'caminho no bucket nao sai');
        assert.strictEqual(arm.salvos.length, 1);
        assert.match(arm.salvos[0].caminho, /^cadastro\/clientes\/10\/d[0-9a-f]{24}-[0-9a-f]{16}\.png$/);
        assert.strictEqual(arm.salvos[0].contentType, 'image/png');
        const salvo = db._doc('cad_clientes/10/anexos', r.documento.id);
        assert.strictEqual(salvo.tamanho_bytes, 12);
        assert.ok(salvo.sha256);
        // Mesma chave: mesma resposta, nada gravado de novo. Outra arquivo: 409.
        const de2 = await svc.enviar('10', { chave: 'doc-0000001', tipo: 'rg', nome_arquivo: '../../etc/rg da ana.pdf', conteudo_base64: PNG }, ATOR);
        assert.strictEqual(de2.repetido, true);
        assert.strictEqual(arm.salvos.length, 1);
        const outro = await erro(svc.enviar('10', { chave: 'doc-0000001', tipo: 'rg', conteudo_base64: PDF }, ATOR));
        assert.strictEqual(outro.corpo.codigo, 'chave_reusada');
    });

    test('executavel com nome .pdf, arquivo > 5 MB e base64 torto = 400, nada salvo', async () => {
        const exe = await erro(svc.enviar('10', { chave: 'doc-0000002', tipo: 'contrato_assinado', nome_arquivo: 'contrato.pdf', conteudo_base64: EXE }, ATOR));
        assert.strictEqual(exe.status, 400);
        assert.strictEqual(exe.corpo.codigo, 'tipo_arquivo');
        const grande = 'A'.repeat(Math.ceil((5 * 1024 * 1024 + 10) / 3) * 4);
        const g = await erro(svc.enviar('10', { chave: 'doc-0000003', tipo: 'foto', conteudo_base64: grande }, ATOR));
        assert.strictEqual(g.corpo.codigo, 'arquivo_grande');
        const t = await erro(svc.enviar('10', { chave: 'doc-0000004', tipo: 'foto', conteudo_base64: '%%%' }, ATOR));
        assert.strictEqual(t.status, 400);
        const tp = await erro(svc.enviar('10', { chave: 'doc-0000005', tipo: 'selfie', conteudo_base64: PNG }, ATOR));
        assert.strictEqual(tp.status, 400);
        assert.strictEqual(arm.salvos.length, 0);
    });

    test('sem bucket configurado = 503 e nenhum metadado gravado', async () => {
        const s = criarDocumentos({ db, armazenamento: { disponivel: false }, agora: () => AGORA });
        const e = await erro(s.enviar('10', { chave: 'doc-0000006', tipo: 'rg', conteudo_base64: PNG }, ATOR));
        assert.strictEqual(e.status, 503);
        assert.strictEqual(e.corpo.codigo, 'armazenamento_indisponivel');
        assert.strictEqual(db._docs('cad_clientes/10/anexos').length, 0);
        const l = await s.listar('10');
        assert.strictEqual(l.armazenamento_disponivel, false);
    });

    test('registro do SGP = 409; contrato de outro cliente = 400; cliente inexistente = 404', async () => {
        assert.strictEqual((await erro(svc.enviar('30', { chave: 'doc-0000007', tipo: 'rg', conteudo_base64: PNG }, ATOR))).corpo.codigo, 'registro_do_sgp');
        assert.strictEqual((await erro(svc.enviar('10', { chave: 'doc-0000008', tipo: 'rg', contrato_id: '110', conteudo_base64: PNG }, ATOR))).corpo.codigo, 'contrato_de_outro_cliente');
        assert.strictEqual((await erro(svc.enviar('999', { chave: 'doc-0000009', tipo: 'rg', conteudo_base64: PNG }, ATOR))).status, 404);
    });

    test('baixar = URL assinada de 5 min; remover apaga o arquivo e o metadado fica marcado', async () => {
        const r = await svc.enviar('10', { chave: 'doc-0000010', tipo: 'comprovante_endereco', contrato_id: '100', conteudo_base64: PDF }, ATOR);
        const b = await svc.baixar('10', r.documento.id, ATOR);
        assert.match(b.url, /^https:\/\/storage\.test\//);
        assert.strictEqual(arm.urls[0].segundos, 300);
        assert.strictEqual(arm.urls[0].contentType, 'application/pdf');
        assert.strictEqual(b.expira_em, new Date(AGORA + 300000).toISOString());
        assert.strictEqual((await erro(svc.remover('10', r.documento.id, { chave: 'rem-0000001' }, ATOR))).corpo.codigo, 'motivo_obrigatorio');
        const x = await svc.remover('10', r.documento.id, { chave: 'rem-0000001', motivo: 'arquivo errado' }, ATOR);
        assert.strictEqual(x.arquivo, 'apagado');
        assert.deepStrictEqual(arm.apagados, [db._doc('cad_clientes/10/anexos', r.documento.id).caminho]);
        assert.strictEqual((await svc.listar('10')).itens.length, 0);
        assert.strictEqual((await svc.listar('10', { removidos: true })).itens.length, 1);
        assert.strictEqual((await erro(svc.baixar('10', r.documento.id, ATOR))).status, 410);
        assert.strictEqual((await erro(svc.baixar('10', 'nao-e-id', ATOR))).status, 404);
        // Remover de novo: nada muda (repetido).
        assert.strictEqual((await svc.remover('10', r.documento.id, { chave: 'rem-0000002', motivo: 'de novo' }, ATOR)).repetido, true);
    });

    test('storage fora ao apagar: metadado removido, arquivo fica pendente e a proxima chamada tenta de novo', async () => {
        const r = await svc.enviar('10', { chave: 'doc-0000011', tipo: 'foto', conteudo_base64: JPG }, ATOR);
        const quebrado = criarDocumentos({ db, armazenamento: armFalso({ falharApagar: true }), agora: () => AGORA });
        const x = await quebrado.remover('10', r.documento.id, { chave: 'rem-0000003', motivo: 'errado' }, ATOR);
        assert.strictEqual(x.arquivo, 'apagar_pendente');
        assert.strictEqual(db._doc('cad_clientes/10/anexos', r.documento.id).arquivo_apagar_pendente, true);
        const y = await svc.remover('10', r.documento.id, { chave: 'rem-0000004', motivo: 'errado' }, ATOR);
        assert.strictEqual(y.arquivo, 'apagado');
    });

    test('auditoria do upload: so o metadado, nunca o base64', () => {
        const a = corpoParaAuditoria({ chave: 'doc-0000012', tipo: 'rg', conteudo_base64: PNG, nome_arquivo: 'rg.png' });
        assert.ok(!JSON.stringify(a).includes(PNG));
        assert.strictEqual(a.documento.tipo, 'rg');
        assert.strictEqual(a.documento.tamanho_bytes, 12);
    });

    test('auditoria do upload: tamanho conta so o base64 (quebra de linha sai, a letra "s" nao)', () => {
        const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(Array.from({ length: 256 }, (_, i) => i))]);
        const b64 = buf.toString('base64');
        assert.ok(/s/.test(b64), 'o base64 do teste tem a letra s');
        const quebrado = b64.replace(/(.{4})/g, '$1\n');
        for (const v of [b64, quebrado, `data:image/jpeg;base64,${quebrado}`]) {
            assert.strictEqual(corpoParaAuditoria({ chave: 'doc-0000013', tipo: 'foto', conteudo_base64: v }).documento.tamanho_bytes, buf.length);
        }
    });
});

describe('A5 — lista negra e o wizard da A2', () => {
    const { criarListaNegra } = require('../services/cadastro/listaNegra');
    const { criarNovoCliente } = require('../services/cadastro/novoCliente');
    let db; let ln; let nc;
    const wizard = (doc, chave = 'wizard-a5-0001') => ({
        chave,
        quem: { tipo: 'PF', nome: 'Pessoa Nova', cpfcnpj: fmt(doc), celulares: ['81988887777'] },
        onde: { ...END, pop_id: '1' },
        plano: { plano_id: 'p1', vencimento_dia: 10 },
    });
    beforeEach(() => {
        db = criarFirestoreFalso(base(), { exigirLimit: true });
        ln = criarListaNegra({ db, agora: () => AGORA });
        nc = criarNovoCliente({ db, efi: { habilitada: () => false }, agora: () => AGORA });
    });

    test('adicionar: espelha bloqueado_cadastro, mesma chave = mesma resposta, outra chave = 409', async () => {
        const r = await ln.adicionar({ chave: 'ln-0000001', cpfcnpj: fmt(CPF_ANA), motivo: 'calote em 2025' }, ATOR);
        assert.deepStrictEqual(r.cadastros_marcados, ['10']);
        assert.strictEqual(db._doc('cad_clientes', '10').bloqueado_cadastro, true);
        assert.strictEqual(db._doc('cad_clientes', '10').versao, 2);
        assert.strictEqual(db._doc('cad_lista_negra', CPF_ANA).ativo, true);
        assert.strictEqual((await ln.adicionar({ chave: 'ln-0000001', cpfcnpj: fmt(CPF_ANA), motivo: 'calote em 2025' }, ATOR)).repetido, true);
        assert.strictEqual((await erro(ln.adicionar({ chave: 'ln-0000002', cpfcnpj: CPF_ANA, motivo: 'de novo' }, ATOR))).corpo.codigo, 'ja_na_lista');
        assert.strictEqual((await erro(ln.adicionar({ chave: 'ln-0000003', cpfcnpj: '123.456.789-00', motivo: 'invalido' }, ATOR))).status, 400);
    });

    test('documento que nem esta no cadastro: verificar, simular e criar do wizard recusam', async () => {
        await ln.adicionar({ chave: 'ln-0000004', cpfcnpj: CPF_NEGRO, motivo: 'mau pagador conhecido' }, ATOR);
        const v = await nc.verificarDocumento(fmt(CPF_NEGRO));
        assert.strictEqual(v.lista_negra, true);
        assert.strictEqual(v.bloqueado, true);
        const s = await nc.simular(wizard(CPF_NEGRO));
        assert.strictEqual(s.pode_criar, false);
        assert.ok(s.erros.some((e) => e.codigo === 'bloqueado_cadastro'));
        const c = await erro(nc.criar(wizard(CPF_NEGRO), ATOR));
        assert.strictEqual(c.status, 409);
        assert.strictEqual(c.corpo.codigo, 'bloqueado_cadastro');
        // Contrato novo para cliente existente bloqueado: tambem recusa.
        await ln.adicionar({ chave: 'ln-0000005', cpfcnpj: CPF_BIA, motivo: 'fraude' }, ATOR);
        const corpoExistente = { chave: 'wizard-a5-0002', onde: { ...END, pop_id: '1' }, plano: { plano_id: 'p1', vencimento_dia: 10 } };
        assert.strictEqual((await erro(nc.criar(corpoExistente, ATOR, { clienteExistenteId: '20' }))).corpo.codigo, 'bloqueado_cadastro');
    });

    test('retirar: libera o cadastro, guarda o historico; retirar de novo = 404', async () => {
        await ln.adicionar({ chave: 'ln-0000006', cpfcnpj: CPF_NEGRO, motivo: 'mau pagador' }, ATOR);
        const r = await ln.retirar(CPF_NEGRO, { chave: 'ln-0000007', motivo: 'acordo pago' }, ATOR);
        assert.strictEqual(r.ativo, false);
        const d = db._doc('cad_lista_negra', CPF_NEGRO);
        assert.deepStrictEqual(d.historico.map((h) => h.acao), ['adicionado', 'retirado']);
        assert.strictEqual(d.motivo_retirada, 'acordo pago');
        assert.strictEqual((await nc.verificarDocumento(CPF_NEGRO)).bloqueado, false);
        assert.strictEqual((await nc.simular(wizard(CPF_NEGRO))).pode_criar, true);
        assert.strictEqual((await erro(ln.retirar(CPF_NEGRO, { chave: 'ln-0000008', motivo: 'outra vez' }, ATOR))).corpo.codigo, 'fora_da_lista');
        assert.deepStrictEqual((await ln.listar({ ativos: false })).map((x) => x.id), [CPF_NEGRO]);
    });
});

describe('A5 — comodato', () => {
    const { criarComodato } = require('../services/cadastro/comodato');
    const { criarCadastro } = require('../services/cadastro/contratos');
    let db; let svc; let cad;
    const item = (extra = {}) => ({ chave: 'cmd-0000001', tipo: 'onu', modelo: 'HG8145', serial: 'hwtc1234abcd', valor_reposicao_centavos: 25000, ...extra });
    beforeEach(() => {
        db = criarFirestoreFalso(base(), { exigirLimit: true });
        svc = criarComodato({ db, agora: () => AGORA });
        cad = criarCadastro({ db, agora: () => AGORA, alertar: async () => {} });
    });

    test('registrar: com_cliente; mesmo serial fora em outro contrato = 409; registro do SGP e cancelado recusam', async () => {
        const r = await svc.registrar('110', item(), ATOR);
        assert.strictEqual(r.item.estado, 'com_cliente');
        assert.strictEqual(r.item.serial, 'HWTC1234ABCD');
        assert.strictEqual(r.item.data_entrega, '2026-12-06');
        assert.strictEqual((await svc.registrar('110', item(), ATOR)).repetido, true);
        assert.strictEqual((await erro(svc.registrar('100', item({ chave: 'cmd-0000002' }), ATOR))).corpo.codigo, 'equipamento_em_comodato');
        assert.strictEqual((await erro(svc.registrar('300', item({ chave: 'cmd-0000003', serial: 'OUTRO123' }), ATOR))).corpo.codigo, 'registro_do_sgp');
        assert.strictEqual((await erro(svc.registrar('500', item({ chave: 'cmd-0000004', serial: 'OUTRO124' }), ATOR))).corpo.codigo, 'contrato_cancelado');
        assert.strictEqual((await erro(svc.registrar('110', { chave: 'cmd-0000005', tipo: 'onu' }, ATOR))).status, 400, 'sem serial nem MAC');
        assert.strictEqual((await svc.listar('110')).com_cliente, 1);
    });

    test('recolher abre a tarefa; concluir com comodato_devolvido devolve; sem a marca nao devolve', async () => {
        const r = await svc.registrar('110', item(), ATOR);
        assert.strictEqual((await erro(svc.recolher('110', r.item.id, { chave: 'rec-0000001', versao: 9 }, ATOR))).corpo.codigo, 'versao');
        const x = await svc.recolher('110', r.item.id, { chave: 'rec-0000001', versao: 1, nota: 'cliente pediu' }, ATOR);
        assert.strictEqual(x.item.estado, 'recolhimento_aberto');
        const rec = db._doc('cad_recolhimentos', x.recolhimento.id);
        assert.strictEqual(rec.estado, 'aberto');
        assert.deepStrictEqual(rec.comodato_ids, [r.item.id]);
        const fim = await cad.concluirRecolhimento(x.recolhimento.id, { nota: 'ok', comodato_devolvido: true }, ATOR);
        assert.deepStrictEqual(fim.comodato_devolvidos, [r.item.id]);
        assert.strictEqual(db._doc('cad_comodato', r.item.id).estado, 'devolvido');
        // Outro equipamento: concluir SEM a marca deixa o item como estava.
        const r2 = await svc.registrar('110', item({ chave: 'cmd-0000009', serial: 'SEGUNDO01' }), ATOR);
        const x2 = await svc.recolher('110', r2.item.id, { chave: 'rec-0000002', versao: 1 }, ATOR);
        await cad.concluirRecolhimento(x2.recolhimento.id, { nota: 'so a tarefa' }, ATOR);
        assert.strictEqual(db._doc('cad_comodato', r2.item.id).estado, 'recolhimento_aberto');
    });

    test('devolver direto (ou perdido) fecha o recolhimento proprio dele; estado final nao volta', async () => {
        const r = await svc.registrar('110', item(), ATOR);
        const x = await svc.recolher('110', r.item.id, { chave: 'rec-0000003', versao: 1 }, ATOR);
        const d = await svc.devolver('110', r.item.id, { chave: 'dev-0000001', versao: 2, estado: 'perdido', nota: 'cliente perdeu' }, ATOR);
        assert.strictEqual(d.item.estado, 'perdido');
        assert.strictEqual(d.recolhimento_fechado, x.recolhimento.id);
        assert.strictEqual(db._doc('cad_recolhimentos', x.recolhimento.id).estado, 'concluido');
        assert.strictEqual((await erro(svc.devolver('110', r.item.id, { chave: 'dev-0000002', versao: 3 }, ATOR))).corpo.codigo, 'estado_invalido');
        assert.strictEqual((await erro(svc.devolver('100', r.item.id, { chave: 'dev-0000003', versao: 3 }, ATOR))).status, 404, 'item de outro contrato');
    });

    test('data_entrega e devolvido_em usam a data em BRT (22h BRT = mesmo dia, nao o dia seguinte em UTC)', async () => {
        // 2026-12-06 22:00 BRT = 2026-12-07 01:00 UTC
        const noiteBrt = Date.parse('2026-12-07T01:00:00Z');
        const svcNoite = criarComodato({ db, agora: () => noiteBrt });
        const cadNoite = criarCadastro({ db, agora: () => noiteBrt, alertar: async () => {} });

        const r1 = await svcNoite.registrar('110', item({ chave: 'brt-0000001', serial: 'BRT00000001' }), ATOR);
        assert.strictEqual(r1.item.data_entrega, '2026-12-06');
        const rec = await svcNoite.recolher('110', r1.item.id, { chave: 'brt-rec-001', versao: 1 }, ATOR);
        await cadNoite.concluirRecolhimento(rec.recolhimento.id, { nota: 'noite', comodato_devolvido: true }, ATOR);
        assert.strictEqual(db._doc('cad_comodato', r1.item.id).devolvido_em, '2026-12-06');

        const r2 = await svcNoite.registrar('110', item({ chave: 'brt-0000002', serial: 'BRT00000002' }), ATOR);
        assert.strictEqual(r2.item.data_entrega, '2026-12-06');
        const dev = await svcNoite.devolver('110', r2.item.id, { chave: 'brt-dev-001', versao: 1 }, ATOR);
        assert.strictEqual(dev.item.devolvido_em, '2026-12-06');
    });

    test('cancelamento: a previa mostra o comodato e o recolhimento leva os itens', async () => {
        const r = await svc.registrar('110', item(), ATOR);
        const sim = await cad.simularCancelamento('110');
        assert.deepStrictEqual(sim.comodato.map((i) => i.id), [r.item.id]);
        const c = await cad.cancelar('110', { confirmacao: '110', motivo_id: 'pedido_cliente', versao: 1, abrir_recolhimento: true }, ATOR);
        assert.deepStrictEqual(c.recolhimento.comodato_ids, [r.item.id]);
        assert.strictEqual(db._doc('cad_comodato', r.item.id).estado, 'recolhimento_aberto');
        const rec = db._doc('cad_recolhimentos', c.recolhimento.id);
        assert.ok(rec.equipamentos.some((e) => e.serial === 'HWTC1234ABCD'));
    });
});

describe('A5 — revisao do PR #83', () => {
    const { criarComodato } = require('../services/cadastro/comodato');
    const { criarCadastro } = require('../services/cadastro/contratos');
    const { criarTitular } = require('../services/cadastro/titular');
    const { criarRemocao } = require('../services/cadastro/remover');
    const tit = (extra = {}) => ({ chave: 'tit-rev-0001', versao: 3, motivo: 'venda do imovel', novo_titular: { cliente_id: '20' }, ...extra });

    test('item 1: cancelamento le o comodato NA transacao; item ja em recolhimento proprio nao entra nem e sobrescrito', async () => {
        const db = criarFirestoreFalso(base(), { exigirLimit: true });
        const cm = criarComodato({ db, agora: () => AGORA });
        const cad = criarCadastro({ db, agora: () => AGORA, alertar: async () => {} });
        const a = await cm.registrar('110', { chave: 'rv1-000001', tipo: 'onu', serial: 'AAAA0001' }, ATOR);
        const b = await cm.registrar('110', { chave: 'rv1-000002', tipo: 'roteador', serial: 'BBBB0002' }, ATOR);
        await cm.recolher('110', b.item.id, { chave: 'rv1-000003', versao: 1 }, ATOR);
        const c = await cad.cancelar('110', { confirmacao: '110', motivo_id: 'pedido_cliente', versao: 1, abrir_recolhimento: true }, ATOR);
        assert.deepStrictEqual(c.recolhimento.comodato_ids, [a.item.id]);
        assert.strictEqual(db._doc('cad_comodato', b.item.id).recolhimento_id, `comodato-${b.item.id}`);
        assert.ok(db.consultas.some((q) => q.colecao === 'cad_comodato' && q.limite));
    });

    test('item 5: remover acha comodato pelo contrato mesmo com cliente_id de outra pessoa', async () => {
        const db = criarFirestoreFalso({ ...base(), cad_comodato: { q9: { cliente_id: '99', contrato_id: '500', estado: 'com_cliente' } } }, { exigirLimit: true });
        const e = await erro(criarRemocao({ db, agora: () => AGORA }).remover('50', { chave: 'rmv-rev-001', confirmacao: '50', motivo: 'duplicado' }, ATOR, { acessoTotal: true }));
        assert.strictEqual(e.corpo.bloqueios[0].codigo, 'comodato_com_cliente');
    });

    test('item 6: registro do novo titular achado pelo CPF formatado, pelo telefone (8 digitos) e mesmo cancelado', async () => {
        for (const extra of [
            { cbX: { nome: 'Bia antiga', cpf: fmt(CPF_BIA), status: 'pendente' } },
            { cbX: { nome: 'Bia', cpf: '', telefones_sufixo: ['77776666'], status: 'pago' } },
            { cbX: { nome: 'Bia', cpf: CPF_BIA, status: 'cancelado' } },
        ]) {
            const b = base(); Object.assign(b.clientes, extra);
            const db = criarFirestoreFalso(b, { exigirLimit: true });
            const e = await erro(criarTitular({ db, agora: () => AGORA }).trocar('100', tit(), ATOR));
            assert.strictEqual(e.corpo.codigo, 'titular_ja_na_lista', JSON.stringify(extra));
            assert.deepStrictEqual(e.corpo.registros, ['cbX']);
        }
        // Telefone igual mas CPF de OUTRA pessoa no registro: nao e a mesma pessoa.
        const b = base(); b.clientes.cbY = { nome: 'Outra', cpf: CPF_ANA, telefones_sufixo: ['77776666'], status: 'pago', contrato_id: 'zz' };
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        assert.strictEqual((await criarTitular({ db, agora: () => AGORA }).trocar('100', tit(), ATOR)).para.cliente_id, '20');
    });

    test('item 7: mes bloqueado (ou qualquer status fora de pago/isento/cancelado) pede confirmacao', async () => {
        for (const status of ['bloqueado', 'promessa', 'pendente', 'desconhecido']) {
            const b = base(); b.clientes.cb1.status = status;
            const db = criarFirestoreFalso(b, { exigirLimit: true });
            const e = await erro(criarTitular({ db, agora: () => AGORA }).trocar('100', tit(), ATOR));
            assert.strictEqual(e.corpo.codigo, 'confirmar_debito_titular', status);
        }
        const b = base(); b.clientes.cb1.status = 'isento';
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        assert.strictEqual((await criarTitular({ db, agora: () => AGORA }).trocar('100', tit(), ATOR)).ok, true);
    });

    test('item 8: comodato fora do cliente passa para o novo titular na mesma transacao; devolvido fica', async () => {
        const b = base();
        b.cad_comodato = {
            q1: { contrato_id: '100', cliente_id: '10', estado: 'com_cliente', versao: 1 },
            q2: { contrato_id: '100', cliente_id: '10', estado: 'devolvido', versao: 3 },
        };
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        const r = await criarTitular({ db, agora: () => AGORA }).trocar('100', tit(), ATOR);
        assert.deepStrictEqual(r.comodato_movido, ['q1']);
        assert.strictEqual(db._doc('cad_comodato', 'q1').cliente_id, '20');
        assert.strictEqual(db._doc('cad_comodato', 'q1').versao, 2);
        assert.strictEqual(db._doc('cad_comodato', 'q2').cliente_id, '10');
    });

    test('item 9: titular de cadastro do SGP = 409 destino_registro_do_sgp', async () => {
        const db = criarFirestoreFalso(base(), { exigirLimit: true });
        const e = await erro(criarTitular({ db, agora: () => AGORA }).trocar('100', tit({ novo_titular: { cliente_id: '30' } }), ATOR));
        assert.strictEqual(e.corpo.codigo, 'destino_registro_do_sgp');
        assert.strictEqual(db._doc('cad_contratos', '100').cliente_id, '10');
    });
});

describe('A5 — revisao 2 do PR #83', () => {
    const { criarDocumentos, corpoParaAuditoria } = require('../services/cadastro/documentos');
    const { criarEdicao } = require('../services/cadastro/edicao');
    const { criarRemocao } = require('../services/cadastro/remover');
    const { criarTitular } = require('../services/cadastro/titular');
    const { getCicloAtual } = require('../services/statusService');
    const tit = (extra = {}) => ({ chave: 'tit-rv2-0001', versao: 3, motivo: 'venda do imovel', novo_titular: { cliente_id: '20' }, ...extra });

    test('item 1: auditoria do upload nao decodifica o arquivo (tamanho pela conta do base64)', () => {
        const a = corpoParaAuditoria({ chave: 'doc-rv2-001', tipo: 'rg', conteudo_base64: PNG });
        assert.strictEqual(a.documento.tamanho_bytes, 12);
        assert.strictEqual(a.documento.sha256, null, 'nao decodificou');
    });

    test('item 2: sha256 no caminho; envio que perde a corrida da mesma chave apaga o proprio arquivo e = 409', async () => {
        const db = criarFirestoreFalso(base(), { exigirLimit: true });
        const arm = armFalso();
        const svc = criarDocumentos({ db, armazenamento: arm, agora: () => AGORA });
        const r = await svc.enviar('10', { chave: 'doc-rv2-002', tipo: 'rg', conteudo_base64: PNG }, ATOR);
        const sha = db._doc('cad_clientes/10/anexos', r.documento.id).sha256;
        assert.ok(arm.salvos[0].caminho.endsWith(`${r.documento.id}-${sha.slice(0, 16)}.png`));
        // Corrida: outro envio com a mesma chave grava o metadado enquanto este sobe o arquivo.
        const corrida = armFalso();
        corrida.salvar = async (caminho) => {
            corrida.salvos.push({ caminho });
            const id = caminho.split('/').pop().split('-')[0];
            await db.collection('cad_clientes').doc('10').collection('anexos').doc(id).set({ corpo_hash: 'do-outro', caminho: 'cadastro/clientes/10/outro.pdf' });
        };
        const s2 = criarDocumentos({ db, armazenamento: corrida, agora: () => AGORA });
        const e = await erro(s2.enviar('10', { chave: 'doc-rv2-003', tipo: 'rg', conteudo_base64: PDF }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'chave_reusada');
        assert.deepStrictEqual(corrida.apagados, [corrida.salvos[0].caminho]);
    });

    test('item 3: trocar o CPF recalcula bloqueado_cadastro pela lista negra (na transacao)', async () => {
        const b = base(); b.cad_lista_negra = { [CPF_NEGRO]: { ativo: true, motivo: 'x' } };
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        const ed = criarEdicao({ db, agora: () => AGORA });
        await ed.editarCliente('40', { chave: 'ed-rv2-0001', versao: 1, cpfcnpj: CPF_NEGRO }, ATOR, { acessoTotal: true });
        assert.strictEqual(db._doc('cad_clientes', '40').bloqueado_cadastro, true);
        await ed.editarCliente('40', { chave: 'ed-rv2-0002', versao: 2, cpfcnpj: CPF_NOVO }, ATOR, { acessoTotal: true });
        assert.strictEqual(db._doc('cad_clientes', '40').bloqueado_cadastro, false);
    });

    test('item 4: consulta de contratos cheia = muitos_contratos (nao remove)', async () => {
        const b = base();
        for (let i = 0; i < 20; i++) b.cad_contratos[`9${i}`] = { cliente_id: '40', pop_id: '1', status: 'cancelado', autoridade_registro: 'nosso' };
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        const e = await erro(criarRemocao({ db, agora: () => AGORA }).remover('40', { chave: 'rmv-rv2-001', confirmacao: '40', motivo: 'duplicado' }, ATOR, { acessoTotal: true }));
        assert.ok(e.corpo.bloqueios.some((x) => x.codigo === 'muitos_contratos'));
    });

    test('item 5: contrato sem registro de cobranca nao confere a lista do novo titular', async () => {
        const db = criarFirestoreFalso(base(), { exigirLimit: true });
        const r = await criarTitular({ db, agora: () => AGORA }).trocar('110', tit({ versao: 1, novo_titular: { cliente_id: '60' } }), ATOR);
        assert.strictEqual(r.para.cliente_id, '60');
    });

    test('item 6: mes em aberto nos ultimos 12 ciclos pede confirmacao listando os meses', async () => {
        const c = getCicloAtual(10, new Date(AGORA));
        const t = c.anoRef * 12 + (c.mesRef - 1) - 2;
        const mes = `${String((t % 12) + 1).padStart(2, '0')}-${Math.floor(t / 12)}`;
        const t13 = c.anoRef * 12 + (c.mesRef - 1) - 13;
        const velho = `${String((t13 % 12) + 1).padStart(2, '0')}-${Math.floor(t13 / 12)}`;
        const b = base();
        b['clientes/cb1/historico_pagamentos'] = { [mes]: { status: 'pendente' }, [velho]: { status: 'pendente' }, [c.docId]: { status: 'pago' } };
        const db = criarFirestoreFalso(b, { exigirLimit: true });
        const svc = criarTitular({ db, agora: () => AGORA });
        const e = await erro(svc.trocar('100', tit(), ATOR));
        assert.strictEqual(e.corpo.codigo, 'confirmar_debito_titular');
        assert.deepStrictEqual(e.corpo.meses_em_aberto, [{ mes, status: 'pendente' }], 'so os 12 ultimos');
        assert.ok(e.corpo.erro.includes(mes));
        assert.strictEqual((await svc.trocar('100', tit({ chave: 'tit-rv2-0002', confirmar_debito_atual: true }), ATOR)).ok, true);
    });
});

describe('A5 — troca de titular', () => {
    const { criarTitular } = require('../services/cadastro/titular');
    let db; let svc;
    const corpo = (extra = {}) => ({ chave: 'tit-0000001', versao: 3, motivo: 'venda do imovel', novo_titular: { cliente_id: '20' }, ...extra });
    const montar = (mudar = (b) => b) => {
        db = criarFirestoreFalso(mudar(base()), { exigirLimit: true });
        svc = criarTitular({ db, agora: () => AGORA });
    };
    beforeEach(() => montar());

    test('para pessoa existente: contrato, servico, login e lista de cobranca seguem; SGP vira tarefa', async () => {
        const r = await svc.trocar('100', corpo(), ATOR);
        assert.strictEqual(r.para.cliente_id, '20');
        const k = db._doc('cad_contratos', '100');
        assert.strictEqual(k.cliente_id, '20');
        assert.strictEqual(k.versao, 4);
        assert.strictEqual(k.titulares_hist.at(-1).de, '10');
        assert.strictEqual(db._doc('cad_servicos', 's100').cliente_id, '20');
        assert.strictEqual(db._doc('cad_logins', 'ana').cliente_id, '20');
        const cob = db._doc('clientes', 'cb1');
        assert.strictEqual(cob.nome, 'Bia');
        assert.strictEqual(cob.cpf, CPF_BIA);
        assert.deepStrictEqual(cob.telefones, ['81977776666']);
        assert.strictEqual(cob.titular_anterior.nome, 'Ana');
        assert.strictEqual(cob.status, 'pago', 'status do mes nao muda');
        const item = db._doc('pendencias_sgp', '100-titular');
        assert.strictEqual(item.tipo, 'titular');
        assert.strictEqual(item.campos.titular_cpfcnpj, CPF_BIA);
        assert.ok(db._docs('cad_edicoes').some(([, e]) => e.alvo.tipo === 'titular'));
        // Clique duplo: mesma resposta.
        assert.strictEqual((await svc.trocar('100', corpo(), ATOR)).repetido, true);
    });

    test('para pessoa nova: cria o cadastro (endereco do contrato) e reserva o CPF', async () => {
        const r = await svc.trocar('100', corpo({ novo_titular: { quem: { nome: 'Davi Novo', cpfcnpj: fmt(CPF_NOVO), celulares: ['81911112222'] } } }), ATOR);
        assert.strictEqual(r.para.novo_cadastro, true);
        const novo = db._doc('cad_clientes', r.para.cliente_id);
        assert.strictEqual(novo.cpfcnpj, CPF_NOVO);
        assert.strictEqual(novo.endereco.cidade, 'Caruaru');
        assert.strictEqual(db._doc('cad_documentos', CPF_NOVO).cliente_id, r.para.cliente_id);
        assert.strictEqual(db._doc('clientes', 'cb1').cpf, CPF_NOVO);
        // CPF que ja tem cadastro: manda usar o existente.
        montar();
        const d = await erro(svc.trocar('100', corpo({ novo_titular: { quem: { nome: 'Bia de novo', cpfcnpj: CPF_BIA, celulares: ['81911112222'] } } }), ATOR));
        assert.strictEqual(d.corpo.codigo, 'documento_duplicado');
    });

    test('recusas: versao velha, mesmo titular, registro do SGP, lista negra, titular ja na lista de cobranca', async () => {
        assert.strictEqual((await erro(svc.trocar('100', corpo({ versao: 1 }), ATOR))).corpo.codigo, 'versao');
        assert.strictEqual((await erro(svc.trocar('100', corpo({ chave: 'tit-0000002', novo_titular: { cliente_id: '10' } }), ATOR))).corpo.codigo, 'mesmo_titular');
        assert.strictEqual((await erro(svc.trocar('300', corpo({ chave: 'tit-0000003', versao: 1 }), ATOR))).corpo.codigo, 'registro_do_sgp');
        assert.strictEqual((await erro(svc.trocar('100', corpo({ chave: 'tit-0000004', novo_titular: { cliente_id: '60' } }), ATOR))).corpo.codigo, 'titular_ja_na_lista');
        montar((b) => { b.cad_lista_negra = { [CPF_BIA]: { ativo: true, motivo: 'x' } }; return b; });
        assert.strictEqual((await erro(svc.trocar('100', corpo(), ATOR))).corpo.codigo, 'bloqueado_cadastro');
        assert.strictEqual(db._doc('cad_contratos', '100').cliente_id, '10', 'nada mudou');
    });

    test('mes atual em aberto pede confirmacao; carne Efi ativo vira oferta, nunca automatico', async () => {
        montar((b) => {
            b.clientes.cb1.status = 'pendente';
            b.efi_carnes = { k1: { cliente_id: 'cb1', status: 'ativo', parcelas: [] } };
            return b;
        });
        const e = await erro(svc.trocar('100', corpo(), ATOR));
        assert.strictEqual(e.corpo.codigo, 'confirmar_debito_titular');
        const sim = await svc.simular('100', corpo());
        assert.strictEqual(sim.pode_trocar, true);
        assert.ok(sim.avisos.some((a) => a.startsWith('confirmar_debito_titular')));
        assert.strictEqual(db._doc('cad_contratos', '100').cliente_id, '10', 'simular nao grava');
        const r = await svc.trocar('100', corpo({ chave: 'tit-0000005', confirmar_debito_atual: true }), ATOR);
        assert.strictEqual(r.carne.automatico, false);
        assert.deepStrictEqual(r.carne.ativos, ['k1']);
        assert.strictEqual(db._doc('efi_carnes', 'k1').status, 'ativo', 'carne intocado');
        assert.strictEqual(db._doc('clientes', 'cb1').status, 'pendente');
    });

    test('simular recusado devolve o motivo sem gravar', async () => {
        const s = await svc.simular('100', corpo({ novo_titular: { cliente_id: '60' } }));
        assert.strictEqual(s.pode_trocar, false);
        assert.strictEqual(s.recusa.codigo, 'titular_ja_na_lista');
    });
});

describe('A5 — remover cliente', () => {
    const { criarRemocao } = require('../services/cadastro/remover');
    const { criarEdicao } = require('../services/cadastro/edicao');
    const { criarNovoCliente } = require('../services/cadastro/novoCliente');
    let db; let svc;
    const montar = (mudar = (b) => b) => {
        db = criarFirestoreFalso(mudar(base()), { exigirLimit: true });
        svc = criarRemocao({ db, agora: () => AGORA });
    };
    const corpo = (id, extra = {}) => ({ chave: 'rmv-0000001', confirmacao: id, motivo: 'cadastro em duplicidade', ...extra });
    beforeEach(() => montar());

    test('com contrato ativo = 409 com o bloqueio; sem acesso total = 403; confirmacao errada = 400', async () => {
        const e = await erro(svc.remover('10', corpo('10'), ATOR, { acessoTotal: true }));
        assert.strictEqual(e.corpo.codigo, 'cliente_com_pendencias');
        assert.strictEqual(e.corpo.bloqueios[0].codigo, 'contrato_nao_cancelado');
        assert.strictEqual((await erro(svc.remover('40', corpo('40'), ATOR, { acessoTotal: false }))).status, 403);
        assert.strictEqual((await erro(svc.remover('40', corpo('41'), ATOR, { acessoTotal: true }))).corpo.codigo, 'confirmacao');
        assert.strictEqual((await svc.simular('10')).pode_remover, false);
        assert.strictEqual((await svc.simular('30')).bloqueios[0].codigo, 'registro_do_sgp');
    });

    test('sem contrato: soft delete, libera a reserva do CPF; editar e contrato novo = cliente_removido', async () => {
        assert.strictEqual((await svc.simular('40')).pode_remover, true);
        const r = await svc.remover('40', corpo('40'), ATOR, { acessoTotal: true });
        assert.strictEqual(r.reserva_documento_liberada, true);
        assert.ok(db._doc('cad_clientes', '40').removido);
        assert.strictEqual(db._doc('cad_documentos', CPF_VAZIO), undefined);
        assert.strictEqual((await svc.remover('40', corpo('40'), ATOR, { acessoTotal: true })).repetido, true);
        assert.strictEqual((await erro(svc.remover('40', corpo('40', { chave: 'rmv-0000002' }), ATOR, { acessoTotal: true }))).corpo.codigo, 'ja_removido');
        const ed = criarEdicao({ db, agora: () => AGORA });
        assert.strictEqual((await erro(ed.editarCliente('40', { chave: 'ed-0000001', versao: 2, nome: 'Outro Nome' }, ATOR))).corpo.codigo, 'cliente_removido');
        const nc = criarNovoCliente({ db, efi: { habilitada: () => false }, agora: () => AGORA });
        const corpoK = { chave: 'wizard-a5-0009', onde: { ...END, pop_id: '1' }, plano: { plano_id: 'p1', vencimento_dia: 10 } };
        assert.strictEqual((await erro(nc.criar(corpoK, ATOR, { clienteExistenteId: '40', acessoTotal: true }))).corpo.codigo, 'cliente_removido');
        // O CPF pode ganhar cadastro novo (o removido nao conta como duplicado).
        assert.strictEqual((await nc.verificarDocumento(CPF_VAZIO)).existentes.length, 0);
    });

    test('todos cancelados e nada aberto: remove e abre "Aplicar no SGP"; carne ativo ou comodato barram', async () => {
        montar((b) => { b.efi_carnes = { k5: { cliente_id: 'cb5', status: 'ativo' } }; return b; });
        assert.strictEqual((await erro(svc.remover('50', corpo('50'), ATOR, { acessoTotal: true }))).corpo.bloqueios[0].codigo, 'carne_ativo');
        montar((b) => { b.cad_comodato = { q1: { cliente_id: '50', contrato_id: '500', estado: 'com_cliente' } }; return b; });
        assert.strictEqual((await erro(svc.remover('50', corpo('50'), ATOR, { acessoTotal: true }))).corpo.bloqueios[0].codigo, 'comodato_com_cliente');
        montar((b) => { b.clientes.cb5.status = 'pendente'; return b; });
        assert.strictEqual((await erro(svc.remover('50', corpo('50'), ATOR, { acessoTotal: true }))).corpo.bloqueios[0].codigo, 'dinheiro_aberto');
        montar();
        const r = await svc.remover('50', corpo('50'), ATOR, { acessoTotal: true });
        assert.strictEqual(r.aplicar_no_sgp[0].tipo, 'outro');
        assert.strictEqual(db._doc('pendencias_sgp', 'cliente-50-outro').campos.remover_cliente, true);
    });
});

describe('A5 — vencimentos e fidelidades oferecidos', () => {
    const { criarOfertados } = require('../services/cadastro/ofertados');
    const { criarNovoCliente } = require('../services/cadastro/novoCliente');
    let db; let svc; let nc;
    const wizard = (fid, chave = 'wizard-a5-0100') => ({
        chave,
        quem: { tipo: 'PF', nome: 'Pessoa Nova', cpfcnpj: fmt(CPF_NOVO), celulares: ['81988887777'] },
        onde: { ...END, pop_id: '1' },
        plano: { plano_id: 'p1', vencimento_dia: 20, avancado: { fidelidade_meses: fid } },
    });
    beforeEach(() => {
        db = criarFirestoreFalso(base(), { exigirLimit: true });
        svc = criarOfertados({ db, agora: () => AGORA });
        nc = criarNovoCliente({ db, efi: { habilitada: () => false }, agora: () => AGORA });
    });

    test('vencimentos: padrao 10/20/30; definir troca o conjunto; dia que o bot nao opera = 400', async () => {
        assert.deepStrictEqual(await svc.vencimentos(), { dias: [10, 20, 30], padrao: true, cadastrados: [] });
        await svc.definirVencimentos({ chave: 'venc-000001', dias: [20, 10] }, ATOR);
        assert.deepStrictEqual((await svc.vencimentos()).dias, [10, 20]);
        await svc.definirVencimentos({ chave: 'venc-000002', dias: [20] }, ATOR);
        assert.strictEqual(db._doc('cad_vencimentos', '10').ativo, false);
        assert.deepStrictEqual(await nc.vencimentosPermitidos(), [20]);
        const e = await erro(svc.definirVencimentos({ chave: 'venc-000003', dias: [5] }, ATOR));
        assert.strictEqual(e.corpo.codigo, 'dia_nao_suportado_pela_cobranca');
        assert.strictEqual((await erro(svc.definirVencimentos({ chave: 'venc-000004', dias: [] }, ATOR))).status, 400);
    });

    test('fidelidade: com modelo ativo o wizard so aceita os meses ofertados e guarda modelo e multa', async () => {
        assert.strictEqual((await nc.simular(wizard(7))).pode_criar, true, 'sem modelo: livre');
        const f = await svc.criarFidelidade({ chave: 'fid-0000001', nome: '12 meses', meses: 12, multa_centavos: 30000 }, ATOR);
        assert.strictEqual(f.fidelidade.versao, 1);
        const s = await nc.simular(wizard(7));
        assert.ok(s.erros.some((e) => e.campo === 'plano.avancado.fidelidade_meses'));
        const c = await nc.criar(wizard(12), ATOR);
        const k = db._doc('cad_contratos', c.contrato_id);
        assert.strictEqual(k.fidelidade.modelo_id, f.fidelidade.id);
        assert.strictEqual(k.fidelidade.multa, 30000);
        // Editar com versao velha = 409; desativar o unico modelo volta a ser livre.
        assert.strictEqual((await erro(svc.editarFidelidade(f.fidelidade.id, { chave: 'fid-0000002', versao: 0, ativo: false }, ATOR))).corpo.codigo, 'versao');
        await svc.editarFidelidade(f.fidelidade.id, { chave: 'fid-0000003', versao: 1, ativo: false }, ATOR);
        assert.strictEqual((await svc.fidelidades()).length, 0);
        assert.strictEqual((await svc.fidelidades({ todas: true })).length, 1);
        assert.ok(!(await nc.simular(wizard(7, 'wizard-a5-0101'))).erros.some((e) => e.campo === 'plano.avancado.fidelidade_meses'));
        assert.strictEqual((await erro(svc.criarFidelidade({ chave: 'fid-0000004', nome: 'x', meses: 40 }, ATOR))).status, 400);
    });
});
