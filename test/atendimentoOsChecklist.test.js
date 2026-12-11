// test/atendimentoOsChecklist.test.js — servico da fatia E3 (checklist e fotos da OS)
//
// Prova (issue #26): checklist por motivo com semente editavel (item nunca some);
// item obrigatorio trava o concluir com 409 `checklist_incompleto` e a lista do
// que falta, sem mudar nada; foto pelo armazenamento da A5 (tipo pelos bytes,
// 5 MB), ligada a OS e na linha do tempo; foto grande = 413, tipo errado = 415,
// e nada e guardado; tecnico fora da OS = 404; teto de fotos por OS;
// `servico_prestado` e `recebido_por` na OS e no evento de conclusao;
// armazenamento fora do ar = 503, e o concluir so passa com justificativa.
'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const { criarFirestoreFalso } = require('./helpers/firestoreFalso');
const CFG = require('../services/atendimento/config');
const OS = require('../services/atendimento/os');
const armazenamento = require('../services/armazenamento');
const { resolverAcesso } = require('../config/papeis');
const escopo = require('../middleware/permissao');

const T0 = Date.parse('2026-12-07T13:00:00Z');
const HOJE = '2026-12-07';
const ator = { id: 'atend', nome: 'Atendente' };
const campo = { id: 'campo', nome: 'Campo' };
const campo2 = { id: 'campo2', nome: 'Campo 2' };
const popPorId = async (db, id) => ({ id: String(id), nome: { 1: 'JME' }[id] ?? null });
const equipeOk = { acessoDe: resolverAcesso, popPermitidoPara: (acesso, pop) => escopo.popPermitido({ acesso }, pop) };

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9])]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND', 'latin1'), Buffer.from([0xae, 0x42, 0x60, 0x82])]);
const PDF = Buffer.from('%PDF-1.4 teste');
const b64 = (buf) => buf.toString('base64');

function banco(extra = {}) {
    return criarFirestoreFalso({
        cad_clientes: { c1: { nome: 'Ana Teste' } },
        cad_contratos: { k1: { cliente_id: 'c1', pop_id: '1' } },
        atd_ocorrencias: {
            o1: {
                protocolo: '2026-000001', contrato_id: 'k1', cliente_id: 'c1', pop_id: '1', pop: 'JME', status: 'aberta', em_aberto: true,
                prioridade: 'normal', descricao: 'Instalar', contato: { nome: 'Ana Teste', telefone: '81900000001' }, os_ids: [], versao: 1,
            },
        },
        usuarios: {
            campo: { nome: 'Campo', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
            campo2: { nome: 'Campo 2', papeis: ['tecnico_campo'], pops: ['*'], ativo: true },
        },
        ...extra,
    });
}

function armFalso({ disponivel = true, falhaSalvar = false } = {}) {
    const a = {
        disponivel, objetos: new Map(), apagados: [],
        async salvar(c, buf, meta) { if (falhaSalvar) throw new Error('caiu'); a.objetos.set(c, { buf, meta }); },
        async urlAssinada(c, o) { return `https://storage.test/${c}?s=${o.segundos}`; },
        async apagar(c) { a.apagados.push(c); a.objetos.delete(c); },
    };
    return a;
}

let relogio;
let seq = 0;
const svc = (db, arm) => OS.criarOs({ db, agora: () => relogio, popPorId, armazenamento: arm });
const chave = () => `e3-${++seq}-chave`;

/** OS no motivo dado, agendada para o campo, ja em execucao (versao 3). */
async function emExecucao(s, motivo = 'instalacao') {
    const g = await s.gerar('o1', { chave: chave(), motivo, tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
    await s.aCaminho(g.os.id, { versao: 1 }, campo);
    const c = await s.checkin(g.os.id, { versao: 2 }, campo);
    return c.os;
}

async function erro(promessa, status, codigo) {
    let pego;
    await assert.rejects(promessa, (e) => {
        assert.strictEqual(e.status, status, JSON.stringify(e.corpo));
        if (codigo) assert.strictEqual(e.corpo.codigo, codigo);
        pego = e;
        return true;
    });
    return pego;
}

const RESPOSTAS_INSTALACAO = { serial_onu: 'ZTEG00000001', rx_dbm: -19.5, velocidade: 300 };

beforeEach(() => { CFG._limparCache(); relogio = T0; armazenamento._definir(null); OS._limparFalhaArmazenamento(); });

describe('cadastro de checklists (semente editavel)', () => {
    test('semente cobre os 7 motivos da OS, com os obrigatorios do plano', async () => {
        assert.deepStrictEqual([...CFG.MOTIVOS_CHECKLIST].sort(), [...OS.MOTIVOS].sort());
        const c = await CFG.ler(criarFirestoreFalso({}), 'checklists');
        const obrig = (m) => c[m].filter((x) => x.obrigatorio).map((x) => x.id);
        assert.deepStrictEqual(obrig('instalacao'), ['serial_onu', 'foto_potencia', 'rx_dbm', 'velocidade', 'foto_instalacao']);
        assert.deepStrictEqual(obrig('reparo'), ['causa', 'rx_dbm', 'foto_potencia']);
        assert.ok(c.reparo.find((x) => x.id === 'causa').opcoes.length >= 2);
        for (const m of CFG.MOTIVOS_CHECKLIST) for (const it of c[m]) assert.ok(CFG.TIPOS_ITEM.includes(it.tipo), `${m}/${it.id}`);
    });

    test('editar: versao; motivo que nao veio fica; item nunca some (ativo:false); validacao', async () => {
        const db = criarFirestoreFalso({});
        const semente = (await CFG.ler(db, 'checklists')).preventiva;
        const novo = [...semente, { id: 'foto_antes', nome: 'Foto antes', tipo: 'foto', obrigatorio: true }];
        const r = await CFG.atualizar(db, 'checklists', { versao: 0, valores: { preventiva: novo } }, ator);
        assert.strictEqual(r.versao, 1);
        assert.strictEqual(r.valores.preventiva.length, 2);
        assert.strictEqual(r.valores.instalacao.length, 6, 'motivo que nao veio continua a semente');
        await assert.rejects(CFG.atualizar(db, 'checklists', { versao: 0, valores: { preventiva: novo } }, ator), (e) => e.status === 409 && e.corpo.codigo === 'versao');
        await assert.rejects(CFG.atualizar(db, 'checklists', { versao: 1, valores: { preventiva: semente } }, ator), (e) => e.status === 409 && e.corpo.codigo === 'item_removido' && e.corpo.itens.includes('preventiva/foto_antes'));
        const desliga = novo.map((x) => (x.id === 'foto_antes' ? { ...x, ativo: false } : x));
        assert.strictEqual((await CFG.atualizar(db, 'checklists', { versao: 1, valores: { preventiva: desliga } }, ator)).versao, 2);
        for (const ruim of [
            { valores: { voo: [] } },
            { valores: { preventiva: [{ id: 'x', nome: 'X', tipo: 'video' }] } },
            { valores: { preventiva: [{ id: 'x', nome: 'X', tipo: 'opcao', opcoes: [{ id: 'a', nome: 'A' }] }] } },
            { valores: { preventiva: [{ id: 'X Y', nome: 'X', tipo: 'texto' }] } },
            { valores: [] },
        ]) {
            await assert.rejects(CFG.atualizar(db, 'checklists', { versao: 2, ...ruim }, ator), (e) => e.status === 400 && e.corpo.codigo === 'checklist_invalido', JSON.stringify(ruim));
        }
    });

    test('auditoria do cadastro: so id, nome, tipo, obrigatorio, ativo', () => {
        const a = CFG.corpoParaAuditoria('checklists', { versao: 1, valores: { reparo: [{ id: 'causa', nome: 'Causa', tipo: 'opcao', obrigatorio: true, opcoes: [1, 2], x: 'y' }], voo: [{}] } });
        assert.deepStrictEqual(a, { versao: 1, valores: { reparo: [{ id: 'causa', nome: 'Causa', tipo: 'opcao', obrigatorio: true, ativo: true }] } });
    });
});

describe('Cenario: Checklist trava a conclusao', () => {
    test('instalacao com obrigatorio desmarcado = 409 checklist_incompleto com os itens; nada muda', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const v = await s.ver(os.id, {});
        assert.deepStrictEqual(v.checklist.faltando.map((x) => x.id), ['serial_onu', 'foto_potencia', 'rx_dbm', 'velocidade', 'foto_instalacao']);
        const antes = JSON.stringify(db._doc('atd_os', os.id));
        const e = await erro(s.concluir(os.id, { versao: 3, checklist: { serial_onu: 'ZTEG1' }, recebido_por: 'Ana' }, campo), 409, 'checklist_incompleto');
        assert.deepStrictEqual(e.corpo.faltando.map((x) => x.id), ['foto_potencia', 'rx_dbm', 'velocidade', 'foto_instalacao']);
        assert.ok(e.corpo.faltando.every((x) => x.nome && x.tipo));
        assert.strictEqual(JSON.stringify(db._doc('atd_os', os.id)), antes, 'recusa nao grava nem as respostas do corpo');
    });

    test('marcar pelo /checklist (versao), fotos dos itens obrigatorios, e concluir passa', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const m = await s.marcarChecklist(os.id, { versao: 3, respostas: RESPOSTAS_INSTALACAO }, campo);
        assert.strictEqual(m.os.versao, 4);
        assert.deepStrictEqual(m.checklist_faltando.map((x) => x.id), ['foto_potencia', 'foto_instalacao']);
        assert.deepStrictEqual(m.os.checklist, RESPOSTAS_INSTALACAO);
        // tirar com null
        const t = await s.marcarChecklist(os.id, { versao: 4, respostas: { roteador_entregue: 'MAC 00:11', velocidade: null } }, campo);
        assert.strictEqual(t.os.checklist.velocidade, undefined);
        assert.ok(t.checklist_faltando.some((x) => x.id === 'velocidade'));
        await s.enviarFoto(os.id, { chave: chave(), item_id: 'foto_potencia', conteudo_base64: b64(JPG) }, campo);
        await s.enviarFoto(os.id, { chave: chave(), item_id: 'foto_instalacao', conteudo_base64: b64(PNG) }, campo);
        await erro(s.concluir(os.id, { versao: 5 }, campo), 409, 'checklist_incompleto');
        // a resposta que falta pode vir no proprio concluir (rascunho do aparelho)
        const f = await s.concluir(os.id, { versao: 5, checklist: { velocidade: 280 }, servico_prestado: 'Instalado', recebido_por: 'Ana' }, campo);
        assert.strictEqual(f.os.status, 'concluida');
        assert.strictEqual(f.os.checklist.velocidade, 280);
        assert.strictEqual(f.os.checklist.serial_onu, 'ZTEG00000001');
    });

    test('validacao das respostas: item de outro motivo, foto, tipo errado, opcao fora da lista, vazio', async () => {
        const db = banco();
        const s = svc(db, armFalso());
        const os = await emExecucao(s, 'reparo');
        for (const respostas of [{ serial_onu: 'x' }, { foto_potencia: true }, { rx_dbm: '-19' }, { causa: 'raio' }, { causa: 'outro', rx_dbm: Infinity }, {}, null, ['causa']]) {
            await erro(s.marcarChecklist(os.id, { versao: 3, respostas }, campo), 400, 'checklist_invalido');
        }
        const ok = await s.marcarChecklist(os.id, { versao: 3, respostas: { causa: 'conector_sujo', rx_dbm: -21.3 } }, campo);
        assert.deepStrictEqual(ok.checklist_faltando.map((x) => x.id), ['foto_potencia']);
        await erro(s.concluir(os.id, { versao: 4, checklist: { velocidade: 'rapido' } }, campo), 400, 'checklist_invalido');
        // no concluir, item que nao existe/de foto e IGNORADO (rascunho velho do aparelho), nao 400
        const e = await erro(s.concluir(os.id, { versao: 4, checklist: { serial_onu: 'x', foto_potencia: true } }, campo), 409, 'checklist_incompleto');
        assert.deepStrictEqual(e.corpo.ignorados, ['serial_onu', 'foto_potencia']);
    });

    test('checklist so em execucao; item obrigatorio desativado nao trava o concluir', async () => {
        const db = banco();
        const s = svc(db, armFalso());
        const g = await s.gerar('o1', { chave: chave(), motivo: 'preventiva', tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        await erro(s.marcarChecklist(g.os.id, { versao: 1, respostas: { o_que_foi_feito: 'x' } }, campo), 409, 'os_fora_de_execucao');
        await CFG.atualizar(db, 'checklists', { versao: 0, valores: { preventiva: [{ id: 'o_que_foi_feito', nome: 'O que foi feito', tipo: 'texto', obrigatorio: true, ativo: false }] } }, ator);
        await s.checkin(g.os.id, { versao: 1 }, campo);
        assert.strictEqual((await s.concluir(g.os.id, { versao: 2 }, campo)).os.status, 'concluida');
    });
});

describe('Cenario: Foto', () => {
    test('em atendimento, foto ate o limite fica guardada ligada a OS e aparece na linha do tempo', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const r = await s.enviarFoto(os.id, { chave: chave(), item_id: 'foto_potencia', legenda: 'Rx -19', nome_arquivo: 'C:\\fotos\\img.jpg', conteudo_base64: `data:image/jpeg;base64,${b64(JPG)}` }, campo);
        assert.strictEqual(r.repetido, false);
        assert.match(r.foto.id, /^f[0-9a-f]{24}$/);
        assert.strictEqual(r.foto.os_id, os.id);
        assert.strictEqual(r.foto.formato, 'jpg');
        assert.strictEqual(r.foto.tamanho_bytes, JPG.length);
        assert.strictEqual(r.foto.caminho, undefined, 'caminho no bucket nao sai');
        assert.strictEqual(r.os.fotos_total, 1);
        assert.deepStrictEqual(r.os.fotos_por_item, { foto_potencia: 1 });
        assert.strictEqual(r.os.versao, 3, 'foto nao muda a versao (o tecnico segue com a que tem)');
        // objeto privado no armazenamento da A5, com o content-type conferido pelos bytes
        const [[caminho, obj]] = [...arm.objetos.entries()];
        assert.match(caminho, new RegExp(`^atendimento/os/${os.id}/${r.foto.id}-[0-9a-f]{16}\\.jpg$`));
        assert.strictEqual(obj.meta.contentType, 'image/jpeg');
        assert.ok(obj.buf.equals(JPG));
        // metadado na subcolecao e evento na linha do tempo
        assert.ok(db._doc(`atd_os/${os.id}/anexos`, r.foto.id));
        const v = await s.ver(os.id, {});
        const ev = v.eventos.find((e) => e.tipo === 'foto');
        assert.ok(ev);
        assert.strictEqual(ev.foto_id, r.foto.id);
        assert.strictEqual(ev.item_id, 'foto_potencia');
        assert.strictEqual(ev.por.id, 'campo');
        assert.ok(!v.checklist.faltando.some((x) => x.id === 'foto_potencia'));
        // lista com URL assinada curta
        const l = await s.fotos(os.id, { ator: campo, exigirMembro: true });
        assert.strictEqual(l.fotos.length, 1);
        assert.match(l.fotos[0].url, /^https:\/\/storage\.test\/atendimento\/os\/.+\?s=300$/);
        assert.strictEqual(l.limite, OS.MAX_FOTOS);
    });

    test('mesma chave = mesma foto (repetido, sem objeto novo); chave com outra foto = 409', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const c = chave();
        const a = await s.enviarFoto(os.id, { chave: c, conteudo_base64: b64(JPG) }, campo);
        const b = await s.enviarFoto(os.id, { chave: c, conteudo_base64: b64(JPG) }, campo);
        assert.strictEqual(b.repetido, true);
        assert.strictEqual(b.foto.id, a.foto.id);
        assert.strictEqual(arm.objetos.size, 1);
        assert.strictEqual(db._doc('atd_os', os.id).fotos_total, 1);
        await erro(s.enviarFoto(os.id, { chave: c, conteudo_base64: b64(PNG) }, campo), 409, 'chave_reusada');
    });

    test(`teto de ${OS.MAX_FOTOS} fotos por OS; fora de execucao = 409; item que nao e de foto = 400`, async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        await erro(s.enviarFoto(os.id, { chave: chave(), item_id: 'serial_onu', conteudo_base64: b64(JPG) }, campo), 400, 'item_invalido');
        await erro(s.enviarFoto(os.id, { chave: chave(), item_id: 'nao_existe', conteudo_base64: b64(JPG) }, campo), 400, 'item_invalido');
        for (let i = 0; i < OS.MAX_FOTOS; i++) await s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo);
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo), 409, 'fotos_demais');
        assert.strictEqual(arm.objetos.size, OS.MAX_FOTOS);
        const g = await s.gerar('o1', { chave: chave(), motivo: 'reparo', tecnico_id: 'campo', data: HOJE, janela: 'tarde' }, ator, equipeOk);
        await erro(s.enviarFoto(g.os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo), 409, 'os_fora_de_execucao');
    });
});

describe('Cenario: Foto grande ou de tipo errado', () => {
    test('maior que 5 MB = 413; PDF/GIF/texto = 415; base64 ruim = 400; e nada e guardado', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const antes = { os: JSON.stringify(db._doc('atd_os', os.id)), eventos: db._docs(`atd_os/${os.id}/eventos`).length };
        const grande = Buffer.concat([JPG, Buffer.alloc(5 * 1024 * 1024)]);
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(grande) }, campo), 413, 'arquivo_grande');
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(PDF) }, campo), 415, 'tipo_arquivo');
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(Buffer.from('GIF89a....')) }, campo), 415, 'tipo_arquivo');
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: '%%%' }, campo), 400, 'arquivo_invalido');
        // cortada no meio: comeco certo, sem o fim (FFD9 / IEND)
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG.subarray(0, 120)) }, campo), 400, 'arquivo_incompleto');
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(PNG.subarray(0, 11)) }, campo), 400, 'arquivo_incompleto');
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG), mime: 'image/jpeg' }, campo), 400, 'dados_invalidos');
        assert.strictEqual(arm.objetos.size, 0);
        assert.strictEqual(db._docs(`atd_os/${os.id}/anexos`).length, 0);
        assert.strictEqual(db._docs(`atd_os/${os.id}/eventos`).length, antes.eventos);
        assert.strictEqual(JSON.stringify(db._doc('atd_os', os.id)), antes.os);
    });

    test('armazenamento fora = 503; falha ao salvar = 503; nada gravado', async () => {
        const db = banco();
        const s0 = svc(db, armFalso());
        const os = await emExecucao(s0);
        await erro(svc(db, armFalso({ disponivel: false })).enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo), 503, 'armazenamento_indisponivel');
        await erro(svc(db, armFalso({ falhaSalvar: true })).enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo), 503, 'armazenamento_falhou');
        assert.strictEqual(db._docs(`atd_os/${os.id}/anexos`).length, 0);
        assert.strictEqual(db._doc('atd_os', os.id).fotos_total, 0);
    });

    test('armazenamento fora: concluir so com justificativa, e a OS fica marcada (decisao 8 do plano)', async () => {
        const db = banco();
        const os = await emExecucao(svc(db, armFalso()));
        const s = svc(db, armFalso({ disponivel: false }));
        await s.marcarChecklist(os.id, { versao: 3, respostas: RESPOSTAS_INSTALACAO }, campo);
        const e = await erro(s.concluir(os.id, { versao: 4 }, campo), 409, 'checklist_incompleto');
        assert.strictEqual(e.corpo.armazenamento_disponivel, false);
        await erro(s.concluir(os.id, { versao: 4, justificativa_sem_foto: 'curta' }, campo), 409, 'checklist_incompleto');
        const f = await s.concluir(os.id, { versao: 4, justificativa_sem_foto: 'Storage fora do ar na hora da visita' }, campo);
        assert.strictEqual(f.os.status, 'concluida');
        assert.deepStrictEqual(f.os.fotos_dispensadas.itens, ['foto_potencia', 'foto_instalacao']);
        assert.strictEqual(f.os.fotos_dispensadas.causa, 'nao_configurado');
        assert.strictEqual(f.os.fotos_dispensadas.revisar, true, 'dispensa sempre fica para revisao');
        // com armazenamento no ar, a justificativa nao dispensa nada
        const os2 = await emExecucao(svc(db, armFalso()));
        const s2 = svc(db, armFalso());
        await s2.marcarChecklist(os2.id, { versao: 3, respostas: RESPOSTAS_INSTALACAO }, campo);
        await erro(s2.concluir(os2.id, { versao: 4, justificativa_sem_foto: 'Nao quis tirar foto hoje' }, campo), 409, 'checklist_incompleto');
    });
});

describe('Cenario: POP e tecnico', () => {
    test('tecnico que nao esta na OS: foto, checklist e lista de fotos = 404, nada gravado', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        await erro(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo2), 404, 'nao_encontrado');
        await erro(s.marcarChecklist(os.id, { versao: 3, respostas: { serial_onu: 'x' } }, campo2), 404, 'nao_encontrado');
        await erro(s.fotos(os.id, { ator: campo2, exigirMembro: true }), 404, 'nao_encontrado');
        await erro(s.enviarFoto('nao-existe', { chave: chave(), conteudo_base64: b64(JPG) }, campo), 404, 'nao_encontrado');
        assert.strictEqual(arm.objetos.size, 0);
        assert.deepStrictEqual(db._doc('atd_os', os.id).checklist, {});
        // quem despacha (podeQualquer) pode
        const r = await s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, ator, { podeQualquer: true });
        assert.strictEqual(r.repetido, false);
    });
});

describe('Cenario: Recebido por', () => {
    test('concluir com o nome de quem recebeu: fica na OS e no evento de conclusao', async () => {
        const db = banco();
        const s = svc(db, armFalso());
        const g = await s.gerar('o1', { chave: chave(), motivo: 'preventiva', tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        await s.checkin(g.os.id, { versao: 1 }, campo);
        await erro(s.concluir(g.os.id, { versao: 2, checklist: { o_que_foi_feito: 'Limpeza' }, recebido_por: 'A' }, campo), 400, 'recebido_por_invalido');
        await erro(s.concluir(g.os.id, { versao: 2, checklist: { o_que_foi_feito: 'Limpeza' }, recebido_por: { nome: 5 } }, campo), 400, 'recebido_por_invalido');
        const f = await s.concluir(g.os.id, {
            versao: 2, checklist: { o_que_foi_feito: 'Limpeza dos conectores' }, servico_prestado: 'Preventiva feita',
            recebido_por: { nome: '  Joana Teste ', parentesco: 'filha' },
        }, campo);
        assert.deepStrictEqual(f.os.recebido_por, { nome: 'Joana Teste', parentesco: 'filha' });
        assert.strictEqual(f.os.servico_prestado, 'Preventiva feita');
        assert.deepStrictEqual(db._doc('atd_os', g.os.id).recebido_por, { nome: 'Joana Teste', parentesco: 'filha' });
        const ev = (await s.ver(g.os.id, {})).eventos.find((e) => e.tipo === 'concluida');
        assert.deepStrictEqual(ev.recebido_por, { nome: 'Joana Teste', parentesco: 'filha' });
        assert.strictEqual(ev.texto, 'Preventiva feita');
        // texto simples tambem vale
        const g2 = await s.gerar('o1', { chave: chave(), motivo: 'preventiva', tecnico_id: 'campo', data: HOJE, janela: 'tarde' }, ator, equipeOk);
        await s.checkin(g2.os.id, { versao: 1 }, campo);
        const f2 = await s.concluir(g2.os.id, { versao: 2, checklist: { o_que_foi_feito: 'x' }, recebido_por: 'Carlos Teste' }, campo);
        assert.deepStrictEqual(f2.os.recebido_por, { nome: 'Carlos Teste', parentesco: null });
    });
});

describe('auditoria da E3', () => {
    test('foto nunca leva o base64; checklist e concluir so com ids e nome', () => {
        const a = OS.corpoParaAuditoria('foto', { chave: 'abcdefgh', item_id: 'foto_potencia', legenda: 'x', conteudo_base64: b64(JPG) });
        assert.deepStrictEqual(a, { chave: 'abcdefgh', item_id: 'foto_potencia', legenda: 'x', tamanho_bytes: JPG.length });
        assert.ok(!JSON.stringify(a).includes(b64(JPG).slice(0, 12)));
        assert.deepStrictEqual(OS.corpoParaAuditoria('checklist', { versao: 3, respostas: { serial_onu: 'ZTEG1', rx_dbm: -19 } }), { versao: 3, itens: ['serial_onu', 'rx_dbm'] });
        assert.deepStrictEqual(OS.corpoParaAuditoria('concluir', { versao: 4, recebido_por: { nome: 'Ana', parentesco: 'mae' }, checklist: { velocidade: 1 } }),
            { versao: 4, com_gps: false, recebido_por: 'Ana', checklist: ['velocidade'] });
    });
});

describe('revisao do PR da E3', () => {
    test('item 1: bucket existe mas caiu — falha real libera a justificativa (na OS e por 10 min)', async () => {
        const db = banco();
        const s = svc(db, armFalso());
        const os = await emExecucao(s);
        await s.marcarChecklist(os.id, { versao: 3, respostas: RESPOSTAS_INSTALACAO }, campo);
        const just = { justificativa_sem_foto: 'Upload falhou na casa do cliente' };
        await erro(s.concluir(os.id, { versao: 4, ...just }, campo), 409, 'checklist_incompleto');
        await erro(svc(db, armFalso({ falhaSalvar: true })).enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo), 503, 'armazenamento_falhou');
        assert.ok(db._doc('atd_os', os.id).fotos_falha, 'falha registrada na OS');
        const f = await s.concluir(os.id, { versao: 4, ...just }, campo);
        assert.strictEqual(f.os.fotos_dispensadas.causa, 'falha');
        // outra OS: vale pela falha recente do processo; depois de 10 min, nao
        const os2 = await emExecucao(s);
        await s.marcarChecklist(os2.id, { versao: 3, respostas: RESPOSTAS_INSTALACAO }, campo);
        relogio = T0 + 11 * 60 * 1000;
        await erro(s.concluir(os2.id, { versao: 4, ...just }, campo), 409, 'checklist_incompleto');
        relogio = T0 + 5 * 60 * 1000;
        assert.strictEqual((await s.concluir(os2.id, { versao: 4, ...just }, campo)).os.status, 'concluida');
    });

    test('item 2: concluir devolve `ignorados`; o /checklist continua estrito', async () => {
        const db = banco();
        const s = svc(db, armFalso());
        const g = await s.gerar('o1', { chave: chave(), motivo: 'preventiva', tecnico_id: 'campo', data: HOJE, janela: 'manha' }, ator, equipeOk);
        await s.checkin(g.os.id, { versao: 1 }, campo);
        await erro(s.marcarChecklist(g.os.id, { versao: 2, respostas: { velho: 'x' } }, campo), 400, 'checklist_invalido');
        const f = await s.concluir(g.os.id, { versao: 2, checklist: { o_que_foi_feito: 'Limpeza', velho: 'x' } }, campo);
        assert.deepStrictEqual(f.ignorados, ['velho']);
        assert.deepStrictEqual(f.os.checklist, { o_que_foi_feito: 'Limpeza' });
    });

    test('item 5: remover foto (despacho) — ativo:false, contadores descontados, evento, objeto apagado; repetir = repetido', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const a = await s.enviarFoto(os.id, { chave: chave(), item_id: 'foto_potencia', conteudo_base64: b64(JPG) }, campo);
        await s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(PNG) }, campo);
        await erro(s.removerFoto(os.id, a.foto.id, { motivo: '' }, ator), 400, 'motivo_obrigatorio');
        await erro(s.removerFoto(os.id, 'f000000000000000000000000', { motivo: 'errada' }, ator), 404, 'nao_encontrado');
        const r = await s.removerFoto(os.id, a.foto.id, { motivo: 'foto de outra casa' }, ator);
        assert.strictEqual(r.arquivo, 'apagado');
        assert.strictEqual(r.foto.ativo, false);
        assert.strictEqual(r.os.fotos_total, 1);
        assert.deepStrictEqual(r.os.fotos_por_item, {});
        assert.strictEqual(arm.objetos.size, 1);
        assert.strictEqual(db._doc(`atd_os/${os.id}/anexos`, a.foto.id).removida.motivo, 'foto de outra casa');
        assert.strictEqual((await s.removerFoto(os.id, a.foto.id, { motivo: 'de novo' }, ator)).repetido, true);
        const v = await s.ver(os.id, {});
        assert.ok(v.eventos.some((e) => e.tipo === 'foto_removida' && e.foto_id === a.foto.id));
        assert.ok(v.checklist.faltando.some((x) => x.id === 'foto_potencia'), 'foto obrigatoria volta a faltar');
        const l = await s.fotos(os.id, {});
        assert.strictEqual(l.fotos.length, 1, 'lista so com as ativas');
    });

    test('item 6: erro depois do commit nao apaga o objeto que o metadado gravado usa; sem metadado, apaga', async () => {
        const db = banco();
        const arm = armFalso();
        const s = svc(db, arm);
        const os = await emExecucao(s);
        const original = db.runTransaction.bind(db);
        // commit feito, mas o cliente recebe erro (ex.: contencao reportada depois)
        db.runTransaction = async (fn) => { await original(fn); throw new Error('erro depois do commit'); };
        await assert.rejects(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo));
        const [anexo] = db._docs(`atd_os/${os.id}/anexos`);
        assert.ok(anexo, 'metadado gravado');
        assert.ok(arm.objetos.has(anexo[1].caminho), 'objeto do metadado fica');
        // recusa ANTES de gravar o metadado: o objeto sai
        db.runTransaction = async () => { throw new Error('recusado'); };
        await assert.rejects(s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(PNG) }, campo));
        db.runTransaction = original;
        assert.strictEqual(arm.objetos.size, 1);
    });

    test('item 9: lista assina as URLs em paralelo', async () => {
        const db = banco();
        const arm = armFalso();
        let emVoo = 0;
        let pico = 0;
        arm.urlAssinada = async (c) => { emVoo++; pico = Math.max(pico, emVoo); await new Promise((ok) => setTimeout(ok, 5)); emVoo--; return `u/${c}`; };
        const s = svc(db, arm);
        const os = await emExecucao(s);
        for (let i = 0; i < 3; i++) await s.enviarFoto(os.id, { chave: chave(), conteudo_base64: b64(JPG) }, campo);
        const l = await s.fotos(os.id, {});
        assert.strictEqual(l.fotos.length, 3);
        assert.strictEqual(pico, 3);
    });

    test('item 7: imagemCompleta confere o fim do JPG (FFD9) e do PNG (IEND)', () => {
        assert.ok(armazenamento.imagemCompleta(JPG, 'jpg'));
        assert.ok(armazenamento.imagemCompleta(Buffer.concat([JPG, Buffer.alloc(10)]), 'jpg'), 'tolera lixo curto depois');
        assert.ok(!armazenamento.imagemCompleta(JPG.subarray(0, 100), 'jpg'));
        assert.ok(armazenamento.imagemCompleta(PNG, 'png'));
        assert.ok(!armazenamento.imagemCompleta(PNG.subarray(0, 12), 'png'));
    });
});
