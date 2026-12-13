// config/papeis.js
// Catalogo de permissoes, papeis (presets) e limites. Versionado em codigo de
// proposito (plano .specs/planos/acesso-e-auditoria.md, decisao 8): criar papel
// novo exige deploy, e em troca existe teste e diff de "quem pode o que".
//
// Respostas do dono (06/12/2026), que prevalecem sobre a tabela antiga do plano:
//   - dono e administrador = ACESSO TOTAL (administrador nao mexe no dono);
//   - tecnico_interno conserta (rede, cliente), sem dinheiro;
//   - tecnico_campo: baixa do dia, cadastrar cliente, derrubar sessao, reset de ONU;
//   - socio_pop: SO LEITURA de todos os POPs (pops ['*']);
//   - quem nao tem acesso total tem limite ZERO em toda excecao -> pedir permissao.
// Respostas do dono para a fase D (06/12/2026, plano acoes-do-tecnico):
//   - tecnico_interno troca MAC e desautoriza ONU sem OS (motivo + confirmacao
//     digitada); tecnico_campo pede permissao para essas duas;
//   - tecnico_campo VE a senha PPPoE sempre (cada visualizacao e auditada).
'use strict';

// pop: true = o servidor filtra pelos `pops` do usuario.
// pedivel: false = nao existe "pedir permissao" para isto (responde sem_permissao).
// soAcessoTotal: true = so dono/administrador; nao vale como extra avulso (o
//   usuarios.js recusa e o resolverAcesso ignora o que ja estiver gravado).
const PERMISSOES = {
    // ── leitura ──
    'painel.ver':            { grupo: 'leitura', descricao: 'Ver o painel (inicio, status do bot, alertas)' },
    'clientes.ver':          { grupo: 'leitura', pop: true, descricao: 'Ver clientes e a ficha' },
    'rede.ver':              { grupo: 'leitura', pop: true, descricao: 'Ver rede, ONUs, sinal e quedas' },
    'financeiro.ver':        { grupo: 'leitura', pop: true, descricao: 'Ver valores, boletos, caixa e carnes' },
    'cobranca.ver':          { grupo: 'leitura', descricao: 'Ver agenda de cobranca, promessas e logs de cobranca' },
    'atendimento.ver':       { grupo: 'leitura', descricao: 'Ver conversas, chamados, agendamentos e instalacoes' },
    'logs.ver':              { grupo: 'leitura', descricao: 'Ver logs tecnicos do bot' },
    'auditoria.ver':         { grupo: 'leitura', pop: true, descricao: 'Ver a auditoria (so dos POPs do usuario)' },
    'auditoria.ver_tudo':    { grupo: 'leitura', pedivel: false, descricao: 'Ver a auditoria inteira, sem filtro de POP' },
    'senha_pppoe.ver':       { grupo: 'leitura', pop: true, descricao: 'Ver senha PPPoE do cliente (cada visualizacao fica na auditoria)' },
    // ── escrita ──
    'cliente.cadastrar':     { grupo: 'escrita', descricao: 'Cadastrar cliente novo' },
    'cliente.editar':        { grupo: 'escrita', descricao: 'Editar dados do cliente' },
    'cliente.status':        { grupo: 'escrita', descricao: 'Mudar status/bloqueio do cliente' },
    'atendimento.operar':    { grupo: 'escrita', descricao: 'Responder conversa, assumir chamado, agendar' },
    'conversa.apagar_mensagem': { grupo: 'escrita', pedivel: false, descricao: 'Apagar mensagem do historico da conversa no painel (nao apaga no WhatsApp do cliente)' },
    'cobranca.disparar':     { grupo: 'escrita', descricao: 'Disparar cobranca e boas-vindas' },
    'promessa.gerenciar':    { grupo: 'escrita', descricao: 'Criar e cancelar promessa de pagamento' },
    'baixar':                { grupo: 'dinheiro', descricao: 'Dar baixa em mensalidade', limites: ['retroativo_dias'] },
    'desconto':              { grupo: 'dinheiro', reservada: 'fase O', descricao: 'Dar desconto', limites: ['max_pct'] },
    'prorrogar':             { grupo: 'dinheiro', reservada: 'fases L/O', descricao: 'Prorrogar vencimento', limites: ['max_dias', 'max_vezes'] },
    'estorno':               { grupo: 'dinheiro', descricao: 'Reverter baixa' },
    'baixa.retroativa_lote': { grupo: 'dinheiro', descricao: 'Baixa retroativa em lote' },
    'carne.emitir':          { grupo: 'dinheiro', descricao: 'Emitir/substituir/cancelar carne e boleto' },
    'carne.entregar':        { grupo: 'escrita', descricao: 'Marcar carne impresso/entregue' },
    'plano.editar':          { grupo: 'escrita', descricao: 'Criar e editar planos' },
    // Cadastro proprio (plano cliente-e-contrato). So dono/administrador nascem
    // com estas; os presets nao ganham nenhuma (decisao do plano, secao 1).
    'contrato.cancelar':     { grupo: 'dinheiro', pop: true, descricao: 'Cancelar contrato (parcelas Efi futuras, ONU, recolhimento)' },
    // Fatia A3: ativas. contrato.financeiro so dono/administrador; servico.rede_editar
    // tambem o tecnico interno (login, MAC, IP fixo, serial da ONU do servico).
    // Fatia A4: tambem valor diferenciado, desconto/acrescimo, isencao, excecoes e reajuste (lote so acesso total).
    'contrato.financeiro':   { grupo: 'dinheiro', pop: true, descricao: 'Trocar plano, vencimento, forma, valor, desconto/acrescimo, isencao e excecoes do contrato; reajuste' },
    'servico.rede_editar':   { grupo: 'rede', pop: true, descricao: 'Editar o servico de internet (login, MAC, IP fixo, serial da ONU)' },
    // Fatia A5: ativa. So dono/administrador (presets nao ganham); nao pedivel.
    'cliente.remover':       { grupo: 'escrita', pedivel: false, descricao: 'Remover cliente sem contrato (soft delete) e a lista negra de cadastro (CPF/CNPJ)' },
    'contrato.lote':         { grupo: 'rede', pedivel: false, reservada: 'fatia D', descricao: 'Mudar status de contratos em lote' },
    // Fatia E1 (plano ocorrencias-e-os, secao 9): ocorrencias com protocolo.
    'ocorrencia.ver':        { grupo: 'leitura', pop: true, descricao: 'Ver a fila de ocorrencias e cada ocorrencia (so dos POPs do usuario)' },
    'ocorrencia.abrir':      { grupo: 'escrita', descricao: 'Abrir ocorrencia e comentar' },
    'ocorrencia.gerenciar':  { grupo: 'escrita', pop: true, descricao: 'Classificar, mudar responsavel, encerrar e cancelar ocorrencia' },
    // Fatia E5 (issue #39): abertura de grupo (queda em massa) e encerramento em lote.
    'ocorrencia.lote':       { grupo: 'escrita', pop: true, descricao: 'Abrir ocorrencia de grupo (queda em massa) e encerrar filhas em lote' },
    'atendimento.configurar': { grupo: 'sistema', pedivel: false, descricao: 'Cadastros do atendimento: setores, tipos, tags, origens e prazos (SLA)' },
    // Fatia E2 (plano ocorrencias-e-os, secao 9): ordens de servico. Quem so
    // executa (sem os.ver) ve e mexe SO nas OS em que esta (tecnico ou auxiliar).
    'os.ver':                { grupo: 'leitura', pop: true, descricao: 'Ver todas as OS e a agenda (so dos POPs do usuario)' },
    'os.despachar':          { grupo: 'escrita', pop: true, descricao: 'Gerar OS da ocorrencia, atribuir tecnico, agendar, cancelar e avisar o cliente' },
    'os.executar':           { grupo: 'escrita', pop: true, descricao: 'A caminho, check-in, checklist, fotos, pendente, concluir e avisar o cliente nas OS em que esta' },
    'aviso_rede.editar':     { grupo: 'escrita', descricao: 'Avisar queda de rede para o bot' },
    'rede.derrubar_sessao':  { grupo: 'rede', pop: true, descricao: 'Derrubar sessao PPPoE' },
    // Bloqueio de verdade (plano bloqueio-de-verdade, fatia 1): troca a senha PPPoE
    // no SGP e derruba. So dono/administrador nascem com ela; o socio so a recebe
    // avulsa (extras), no POP dele, se o dono der. Nao pedivel.
    'cliente.bloquear':      { grupo: 'rede', pop: true, pedivel: false, descricao: 'Bloquear e desbloquear a conexao do cliente (troca a senha PPPoE no SGP)' },
    'rede.trocar_mac':       { grupo: 'rede', pop: true, descricao: 'Trocar ou limpar o MAC amarrado ao servico' },
    'rede.reset_onu':        { grupo: 'rede', pop: true, descricao: 'Reiniciar ONU' },
    'rede.autorizar_onu':    { grupo: 'rede', pop: true, descricao: 'Autorizar ONU nova', limites: ['exige_os'] },
    'rede.desautorizar_onu': { grupo: 'rede', pop: true, descricao: 'Desautorizar ONU' },
    'rede.migrar_nas':       { grupo: 'rede', reservada: 'fase I', descricao: 'Migrar NAS' },
    'rede.lote':             { grupo: 'rede', reservada: 'fase I', descricao: 'Operacao de rede em lote' },
    'bot.configurar':        { grupo: 'sistema', descricao: 'Ligar/desligar bot, horarios, sessao do WhatsApp' },
    'sistema.admin':         { grupo: 'sistema', pedivel: false, descricao: 'Bases, backup, migracao, sincronizacoes' },
    'usuarios.gerenciar':    { grupo: 'sistema', pedivel: false, descricao: 'Criar e editar usuarios' },
    'permissao.aprovar':     { grupo: 'sistema', pedivel: false, descricao: 'Aprovar pedidos de permissao' },
    // Chat do assistente de IA no painel (somente leitura, plano ia-whatsapp + F-37).
    // As ferramentas leem todos os POPs e valores: so dono/administrador; nao pedivel.
    'ia.usar':               { grupo: 'leitura', pedivel: false, soAcessoTotal: true, descricao: 'Usar o assistente de IA do painel (so consulta; le todos os POPs)' },
    // Pedir ACAO a IA (issue #20, flag IA_ACOES_ENABLED): ela propoe, a pessoa confirma.
    // A permissao da acao em si (baixar, promessa.gerenciar, ocorrencia.abrir) e
    // conferida de novo na execucao, pela porta da rota do botao.
    'ia.agir':               { grupo: 'escrita', pedivel: false, soAcessoTotal: true, descricao: 'Pedir acoes ao assistente de IA (baixa, promessa, ocorrencia), sempre com confirmacao' },
};

// Chave do limite = `<permissao>.<campo>`. Acesso total ignora limite.
// Padrao para quem NAO tem acesso total: zero (resposta 2 do dono).
const LIMITES_ZERO = {
    'baixar.retroativo_dias': 0,
    'desconto.max_pct': 0,
    'prorrogar.max_dias': 0,
    'prorrogar.max_vezes': 0,
};

const LEITURA_TUDO = ['painel.ver', 'clientes.ver', 'rede.ver', 'financeiro.ver', 'cobranca.ver', 'atendimento.ver'];

const PAPEIS = {
    dono: {
        nome: 'Dono', acessoTotal: true, atribuivel: false, duracao: '7d',
        descricao: 'Tudo. So nasce pelo scripts/criarDono.js.',
        permissoes: '*',
    },
    administrador: {
        nome: 'Administrador (acesso total)', acessoTotal: true, atribuivel: true, duracao: '12h',
        descricao: 'Tudo, igual ao dono, menos mexer no dono. Quem cadastra cliente.',
        permissoes: '*',
    },
    tecnico_interno: {
        nome: 'Tecnico interno', atribuivel: true, duracao: '12h',
        descricao: 'Conserta: rede, ONU, sessao, cadastro e edicao de cliente. Sem dinheiro.',
        permissoes: [
            'painel.ver', 'clientes.ver', 'rede.ver', 'atendimento.ver', 'atendimento.operar',
            'cliente.cadastrar', 'cliente.editar', 'aviso_rede.editar',
            'ocorrencia.ver', 'ocorrencia.abrir', 'ocorrencia.gerenciar',
            'os.ver', 'os.despachar', 'os.executar',
            'rede.reset_onu', 'rede.derrubar_sessao', 'rede.autorizar_onu', 'rede.desautorizar_onu',
            'rede.trocar_mac', 'senha_pppoe.ver', 'servico.rede_editar',
        ],
    },
    tecnico_campo: {
        nome: 'Tecnico de campo', atribuivel: true, duracao: '12h',
        descricao: 'No celular: baixa do dia, cadastrar cliente, derrubar sessao, reset de ONU, ver senha PPPoE.',
        permissoes: [
            'painel.ver', 'clientes.ver', 'rede.ver',
            'baixar', 'cliente.cadastrar', 'rede.derrubar_sessao', 'rede.reset_onu', 'senha_pppoe.ver',
            'ocorrencia.ver', 'ocorrencia.abrir',
            // Fatia E2: so as OS em que esta (sem os.ver); nao gera OS (item 5 do plano, padrao conservador).
            'os.executar',
        ],
    },
    socio_pop: {
        nome: 'Socio de POP', atribuivel: true, duracao: '7d',
        // Sem auditoria.ver (decisao do dono na revisao de seguranca): o dono
        // concede avulso em `extras` se quiser.
        descricao: 'So leitura de todos os POPs. Nenhuma escrita.',
        permissoes: [...LEITURA_TUDO, 'ocorrencia.ver', 'os.ver'],
    },
    atendente: {
        nome: 'Atendente', atribuivel: true, duracao: '12h',
        descricao: 'Atendimento, cobranca e baixa do dia.',
        permissoes: [
            ...LEITURA_TUDO, 'atendimento.operar', 'cliente.editar', 'cliente.status',
            'cobranca.disparar', 'promessa.gerenciar', 'baixar', 'carne.entregar',
            'aviso_rede.editar', 'rede.derrubar_sessao',
            'ocorrencia.ver', 'ocorrencia.abrir', 'ocorrencia.gerenciar',
            'os.ver', 'os.despachar',
        ],
    },
    recebedor: {
        nome: 'Recebedor', atribuivel: true, duracao: '12h',
        descricao: 'Recebe e da baixa do dia.',
        permissoes: ['clientes.ver', 'financeiro.ver', 'baixar'],
    },
    emergencia: {
        nome: 'Entrada de emergencia', acessoTotal: true, atribuivel: false, duracao: '12h',
        descricao: 'So pela ADMIN_SENHA. Auditada e avisada no WhatsApp do dono.',
        permissoes: '*',
    },
};

const TODAS = Object.keys(PERMISSOES);

const papelValido = (p) => Object.prototype.hasOwnProperty.call(PAPEIS, p);
const permissaoValida = (p) => Object.prototype.hasOwnProperty.call(PERMISSOES, p);

const lista = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * Acesso efetivo de um usuario (documento de `usuarios`, ou sintetico para
 * token legado/emergencia). Nunca confia em permissao vinda do token.
 * @returns {{ acessoTotal:boolean, ehDono:boolean, papeis:string[], permissoes:Set<string>, limites:object, pops:string[]|null }}
 *   pops null = todos.
 */
function resolverAcesso(usuario = {}) {
    const papeis = lista(usuario.papeis).filter(papelValido);
    const acessoTotal = papeis.some((p) => PAPEIS[p].acessoTotal);
    const ehDono = papeis.includes('dono') || papeis.includes('emergencia');
    if (acessoTotal) {
        return { acessoTotal: true, ehDono, papeis, permissoes: new Set(TODAS), limites: {}, pops: null };
    }
    const permissoes = new Set();
    for (const p of papeis) for (const perm of PAPEIS[p].permissoes) permissoes.add(perm);
    for (const perm of lista(usuario.extras)) if (permissaoValida(perm) && !PERMISSOES[perm].soAcessoTotal) permissoes.add(perm);
    for (const perm of lista(usuario.negadas)) permissoes.delete(perm);

    const limites = { ...LIMITES_ZERO };
    if (usuario.limites && typeof usuario.limites === 'object') {
        for (const [k, v] of Object.entries(usuario.limites)) {
            if (k in LIMITES_ZERO && Number.isFinite(Number(v)) && Number(v) >= 0) limites[k] = Number(v);
        }
    }
    const pops = lista(usuario.pops);
    return { acessoTotal: false, ehDono: false, papeis, permissoes, limites, pops: pops.includes('*') ? null : pops };
}

/** Limite efetivo (Infinity para acesso total). */
function limiteDe(acesso, chave) {
    if (acesso.acessoTotal) return Infinity;
    const v = acesso.limites?.[chave];
    return Number.isFinite(v) ? v : 0;
}

/** Duracao do token pelo papel mais "longo" (dono/socio 7d, demais 12h). */
function duracaoToken(papeis) {
    return lista(papeis).some((p) => PAPEIS[p]?.duracao === '7d') ? '7d' : '12h';
}

/** Catalogo publico para o painel montar a tela de usuarios. */
function catalogo() {
    return {
        permissoes: Object.entries(PERMISSOES).map(([id, p]) => ({
            id, grupo: p.grupo, descricao: p.descricao, filtra_pop: Boolean(p.pop), so_acesso_total: Boolean(p.soAcessoTotal),
            pedivel: p.pedivel !== false, reservada: p.reservada || null, limites: p.limites || [],
        })),
        papeis: Object.entries(PAPEIS).filter(([, p]) => p.atribuivel).map(([id, p]) => ({
            id, nome: p.nome, descricao: p.descricao, acesso_total: Boolean(p.acessoTotal),
            permissoes: p.permissoes === '*' ? ['*'] : [...p.permissoes],
            limites: p.acessoTotal ? null : { ...LIMITES_ZERO },
            pops_padrao: ['*'],
        })),
        limites_padrao: { ...LIMITES_ZERO },
    };
}

module.exports = {
    PERMISSOES, PAPEIS, LIMITES_ZERO, TODAS,
    papelValido, permissaoValida, resolverAcesso, limiteDe, duracaoToken, catalogo,
};
