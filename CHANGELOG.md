# Changelog

Todas as mudanças relevantes deste projeto. Formato baseado em
[Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/), versões em [SemVer](https://semver.org/lang/pt-BR/).

## [Não lançado]

## [1.28.0] - 2026-12-13

### Adicionado

- Atendimento (fatia E5, atrás de `ATENDIMENTO_V2_ENABLED`): ocorrências em lote e desativação do legado (#39):
  - `POST /api/atendimento/ocorrencias/grupo` (`ocorrencia.lote`): abre 1 ocorrência mãe (`eh_grupo: true`) e ocorrências filhas em lote (`grupo_id`) a partir de uma queda aberta na Rede (PON ou POP), sem duplicar quem já tem ocorrência aberta do mesmo tipo, idempotente por `chave`, teto de 300 filhas (escrita em batches de até 400 operações) e escopo de POP pela regra central (`services/popNome.js`)
  - `POST /api/atendimento/ocorrencias/:id/encerrar-lote` (`ocorrencia.lote`): encerra a ocorrência mãe e fecha em lote as filhas ainda em aberto com a mesma solução/motivo, mantendo intactas as já encerradas ou canceladas
  - Filtro `grupo_id` em `GET /api/atendimento/ocorrencias` e índices compostos correspondentes em `firestore.indexes.json`
  - Flag `ATENDIMENTO_LEGADO_DESLIGADO` (padrão `false`): quando ligada (`true`), responde **410** `rota_desativada` na escrita das rotas antigas de instalação (`/api/instalacoes*`, `/api/instalacoes-agendadas*`) e chamados (`/api/chamados/:id/*`, `POST /api/conversas/:numero/chamado`), mantendo leitura (`GET`/`HEAD`/`OPTIONS`) ativa (200)

## [1.27.0] - 2026-12-13

### Adicionado

- `GET /api/atendimento/os/:id` passa a devolver `os.sgp_contrato_id` do contrato da OS (`null` quando o contrato ainda não tem vínculo com o SGP), permitindo ações de rede dentro da OS sem exigir `clientes.ver` (#36)

## [1.26.0] - 2026-12-13

### Adicionado

- OS (fatia E4, atrás de `OS_ENABLED`): ligações da OS com cadastro, recolhimento, comodato e ações de rede da fase D (#32):
  - OS de instalação a partir do wizard de cliente/contrato novo (`instalacao` em `POST /api/cadastro/clientes` e `POST /api/cadastro/clientes/:id/contratos`, com chave derivada da chave do wizard) e rota direta `POST /api/atendimento/contratos/:id/instalacao` (cria ocorrência `pedido_instalacao` + OS numa transação)
  - OS de retirada a partir de recolhimento (`POST /api/atendimento/recolhimentos/:id/os`): ao concluir a OS, fecha o recolhimento na mesma transação pela regra da A1 (`comodato_devolvido`: `true`, lista de ids ou omitido)
  - Comodato da A5 na conclusão da OS (`comodato` em `POST /api/atendimento/os/:id/concluir` para `instalacao` e `troca_equipamento`) e `ofertas` pós-conclusão (ativar contrato, registrar/devolver comodato, boas-vindas, editar endereço)
  - Ações de rede da fase D dentro da OS (`os_id` em `/api/rede/sessao/derrubar`, `/api/rede/servico/mac`, `/api/fttx/operacao` e `/api/fttx/autorizar`, atrás de `OS_ENABLED` + `REDE_ACOES_ENABLED`), anotando o job em `jobs_rede` e na linha do tempo da OS; flag `REDE_EXIGE_OS` (desligada por padrão) exige `os_id` para ações de ONU e troca de MAC fora de acesso total (`403 exige_os`) e `GET /api/rede/servico/:contratoId` informa `exige_os`
  - Diagnóstico da ONU (online, LOS, dying-gasp, sinal) gravado na abertura da OS de reparo (`services/osDiagnostico.js`, só leitura e com prazo `OS_DIAGNOSTICO_PRAZO_MS`)
  - Revisão de fotos dispensadas: `POST /api/atendimento/os/:id/fotos/revisao` (`os.despachar`, `{ versao, nota? }`) marca `fotos_dispensadas.revisar = false` com quem/quando/nota, grava evento `fotos_revisadas` na linha do tempo e audita a ação

### Segurança

- O corpo da requisição só é lido depois da porta de autenticação: anônimo em rota protegida toma 401 sem o servidor ler até 10 MB (#27)

### Corrigido

- Teste de conciliação não depende mais do dia do mês (#33)

## [1.25.0] - 2026-12-10

### Adicionado

- Ações da IA, fatia 2: `gerarOs` (gera OS de uma ocorrência em aberto pelo protocolo, com motivo e, se dita, a agenda com técnico; recusa com `OS_ENABLED` desligada sem criar pendente) e `cobrarAgora` (manda a cobrança individual; o resumo mostra o texto exato que o cliente vai receber; cliente fora da lista ou do ciclo é recusado igual ao botão). Mesmo mecanismo da #20: proposta, SIM/Confirmar e a rota do botão (#25)
- `POST /api/clientes/:clienteId/cobrar-individual` aceita `texto_hash` (número ou texto mudou desde que foi mostrado = 409 `texto_mudou`) e `chave` (tentativa reservada em `log_cobrancas` antes de enviar; mesma chave = 409 `ja_tentada`), os dois opcionais: o botão segue igual (#25)
- OS (fatia E3, atrás de `OS_ENABLED`): checklist por motivo (cadastro `checklists` em `/api/atendimento/config`, com semente e editável), e item obrigatório sem resposta trava o concluir com 409 `checklist_incompleto` e a lista do que falta; fotos da OS pelo mesmo armazenamento dos documentos da A5 (JPG/PNG pelos bytes, até 5 MB, URL assinada de 5 min, até 10 por OS; 413/415 sem gravar nada); `servico_prestado` e `recebido_por` no concluir. Rotas `POST /api/atendimento/os/:id/checklist`, `POST` e `GET /api/atendimento/os/:id/fotos`, `POST /api/atendimento/os/:id/fotos/:foto/remover` (despacho). Foto cortada = 400 `arquivo_incompleto`; foto dispensada (armazenamento sem bucket ou com falha real) fica marcada para revisão (#26)

### Alterado

- O texto da cobrança individual passa a ser montado por `services/cobrancaIndividual.js`, compartilhado pela rota e pela IA (#25)
- **Ligar `OS_ENABLED` só depois das telas da E3 no painel.** O concluir da OS agora exige o checklist do motivo: o pwa v1.24.0 (Minhas OS / ações de execução) chama `concluir` sem checklist e sem fotos, e para os motivos com item obrigatório na semente recebe 409 `checklist_incompleto` (#26)

### Corrigido

- Auditoria do upload de documento (A5): o tamanho do arquivo saía errado porque a limpeza do base64 tirava a letra "s" em vez dos espaços (#26)

## [1.24.0] - 2026-12-10

### Adicionado

- Assistente de IA (painel e WhatsApp) propõe baixa (mês atual ou anterior, valor do contrato), promessa e abertura de ocorrência; só executa depois do SIM ou do botão Confirmar, pela mesma rota do botão (permissão, limite, auditoria com `origem: 'ia'`, SGP e SSE). Flag `IA_ACOES_ENABLED` desligada por padrão; permissão nova `ia.agir`; rotas `POST /api/ia/acoes/:id/confirmar` e `/cancelar`; `acao_pendente` na resposta do chat (#20)

### Dependências

- eslint 10 e @eslint/js 10 juntos (#21)

## [1.23.0] - 2026-12-10

### Adicionado

- `GET /api/atendimento/os/tecnicos`: quem despacha lista os usuários que executam OS e veem o POP (só id, nome e papel), sem precisar de `usuarios.gerenciar` (#17)

## [1.22.0] - 2026-12-10

### Adicionado

- Assistente de IA (painel e WhatsApp) lê o que o painel mostra, só leitura e no escopo de POP de quem pergunta: ONUs esperando autorização, quem está fora agora e quedas do dia, clientes por situação (vencidos, inadimplentes, bloqueados, em promessa, suspensos), promessas, ocorrências e OS abertas e os números do painel (#13)

## [1.21.1] - 2026-12-10

### Corrigido

- POP pelo nome curto (`JME` → `JME-PE`) nas checagens de escopo: fila de ocorrências com `?pop=`, usuário restrito salvo com nome curto, listas de gestão, rede, fttx e auditoria. Regra única em `services/popNome.js`; nome curto ambíguo não libera nada (#11)

## [1.21.0] - 2026-12-10

### Adicionado

- Ordem de serviço básica do atendimento (fatia E2), atrás de `OS_ENABLED` (desligada): gerar OS da ocorrência, atribuir técnico e auxiliares, agendar, a caminho, check-in, pendente, concluir, cancelar, comentários e eventos; "Minhas OS do dia"; aviso manual ao cliente com modelo conferido pelo status e teto por OS; migração de `agendamentos` que só grava com `--gravar`; 18 índices em `atd_os` (#7)

### Corrigido

- Teste de substituição do carnê não depende mais da data do dia: a rota aceita relógio injetado (#8)

### Dependências

- pino 10.4.0 e actions/checkout v7 (#5, #1)

## [1.17.1] - 2026-12-08

### Corrigido

- "Virar chamado" pela conversa não abre um segundo chamado se já houver um aberto ou em atendimento daquele número; assumir chamado avisa as outras abas pelo SSE (#101)

## [1.17.0] - 2026-12-08

### Adicionado

- `/api/fttx/onus?pagina=`: a lista de ONUs ganha filtro (busca, inclusive pelo serial da etiqueta, PON, faixa de sinal, com ou sem cliente), ordem (últimas cadastradas, pior sinal, PON) e página no servidor (50, no máximo 200). Sem `pagina` responde como antes. Sinal acima de −8 dBm (receptor saturado) conta como crítico (#98)

### Documentação

- Plano do bloqueio: o SGP reativa contrato suspenso por motivo financeiro numa rotina diária às 09:00 (18 de 18 reativações no mesmo minuto)

## [1.16.1] - 2026-12-08

### Segurança

- `/api/fttx/onus` não manda mais pro navegador a senha do PPPoE, as do Wi-Fi e o acesso de gerência de cada ONU (`password`, `wifi_password*`, `onu_login`, `onu_password`, `onu_cmd`). O SGP devolve esses campos na lista e nada no painel usa (#96)

### Documentação

- Plano `.specs/planos/bloqueio-de-verdade.md` (bloqueio trocando a senha do PPPoE, promessa que libera e rebloqueia, ficha única), esperando a aprovação do dono

## [1.16.0] - 2026-12-07

### Adicionado

- Aviso de queda em massa no WhatsApp lista os clientes/PPPoE fora ("Nome (login)", até 15); o "voltou" diz o tempo fora, "foi só uma queda rápida" até 15 min e quem ainda está fora. Técnicos recebem junto pelo `REDE_ALERTA_TECNICOS`. Nome não é gravado em `sessoes_eventos` (#94)

### Segurança

- `unzipper` 0.12.5 (GHSA-2756-j7rr-9464, zip slip) (#94)

## [1.15.1] - 2026-12-07

### Corrigido

- Efí: baixa de parcela já paga (HTTP 500 code 3500038) vira `ja_pago` em vez de "Efí indisponível"; `buscarPorCustomId` lê o vencimento em `payment.<método>.expire_at`. `docs/EFI.md` com os 9 pontos conferidos na homologação (#92)

## [1.15.0] - 2026-12-07

### Adicionado

- Fase E1, ocorrências (backend), atrás de `ATENDIMENTO_V2_ENABLED=false`: protocolo, prazos por prioridade, fila com filtros, eventos e migração de chamados (só simula até a virada) (#85)

## [1.14.0] - 2026-12-06

### Adicionado

- Cadastro próprio, fatia A5: documentos do cliente com upload e download assinado, e auditoria LGPD (#83)
- Lista negra de clientes (#83)
- Troca de titular, com débito confirmado antes de concluir (#83)
- Comodato ligado a recolhimento (#83)
- Remover cliente (exclusão lógica) (#83)
- Vencimentos e fidelidades ofertados (#83)

## [1.13.0] - 2026-12-06

### Adicionado

- Cadastro próprio, fatia A4: planos com tipo, velocidade, POPs e política de bloqueio (só dado) (#81)
- Valor diferenciado por contrato, descontos e acréscimos temporários (#81)
- Isenção que marca os meses isentos: o bot não cobra esses meses (#81)
- Exceções de cobrança por contrato (#81)
- Reajuste em lote com prévia e execução em segundo plano (#81)
- Recálculo diário às 04:00 (#81)
- Cancelamento das parcelas do carnê Efí apenas dos meses isentos (#81)
- Flag `PLANOS_VERSAO_OBRIGATORIA` (falso por padrão) (#81)

## [1.12.0] - 2026-12-06

### Adicionado

- Cadastro próprio, fatia A3: edição por bloco da ficha do cliente — dados, contatos (com avisos), contrato,
  financeiro (vencimento, forma de pagamento e plano, com carnê Efí e recálculo de ciclo), serviço/rede via
  “Aplicar no SGP” e anotações com alerta (#79)
- A ficha abre contratos criados no nosso cadastro (#79)
- CNPJ alfanumérico aceito na conferência; a Efí fica bloqueada até conferir o formato (#79)

### Mudado

- Planos e bases legíveis para quem cadastra (#79)

## [1.11.0] - 2026-12-06

### Adicionado

- Cadastro próprio, fatia A2: wizard de cliente/contrato novo só no nosso banco
  (`POST /api/cadastro/clientes/simular`, `POST /api/cadastro/clientes`, `POST /api/cadastro/clientes/:id/contratos[/simular]`,
  `GET /api/cadastro/sugerir-login`, `GET /api/cadastro/clientes/verificar`). CPF/CNPJ conferido e duplicado barrado
  (cadastro + cópia do SGP), login PPPoE sugerido e único (`cad_logins`), chave de idempotência, “Cobrar pelo painel”
  cria o doc da lista de cobrança, carnê Efí opcional pelo fluxo existente. Nada é criado no SGP: item “Aplicar no SGP”
  (tipo `login`) com tudo para o operador, e a importação liga o contrato que o SGP criar (CPF + login) ao nosso.

### Mudado

- `POST /api/clientes` usa o mesmo formato de doc da lista de cobrança do cadastro próprio (`database/clienteCobranca.js`).
- **Quebra o painel antigo:** `POST /api/cadastro/divergencias/:id/aceitar` exige `valor` (o do SGP visto na tela;
  409 `valor_mudou` se a cópia mudou) e recusa status `cancelado` com 409 `usar_cancelamento` (vai pelo `/cancelar`).
- Cliente novo cobrado pelo painel entra na lista de cobrança `bloqueado` até a instalação (novo→ativo solta);
  cancelar/inviabilizar libera o login PPPoE nascido no painel; "remover ONU" sem serial na cópia vira aviso
  (`onu_sem_serial`), não pendência; `GET /api/cadastro/estado` também com `atendimento.ver`.
- Cadastro A2 (2ª revisão do PR #76): auditoria das rotas do cadastro só com corpo normalizado; a lista de cobrança
  nunca ganha dois registros da mesma pessoa (`cobranca_existente_reaproveitada`); "já instalado" só para acesso
  total; espelho do SGP grava `login_min` em `sgp_contratos` e `sgp_onus` (regrava a cópia uma vez).

## [1.10.0] - 2026-12-06

### Adicionado

- Cadastro próprio, fatia A1 (`.specs/planos/cliente-e-contrato.md`), atrás de `CADASTRO_PROPRIO_ENABLED`
  (desligado): coleções `cad_clientes`, `cad_contratos` (+ `status_hist`), `cad_servicos`, `cad_motivos`,
  `pendencias_sgp`, `cad_recolhimentos`; importação idempotente da cópia `sgp_*`
  (`scripts/importarCadastro.js`, simula por padrão); autoridade do registro (POP) separada da de rede
  (NAS); máquina de status com motivo, histórico e trava de `versao`; projeção na lista de cobrança
  (bloqueado/cancelado; reativar recalcula); cancelamento com parcelas Efí futuras, ONU e recolhimento;
  ponte mínima de status com o SGP (`PONTE_SGP_STATUS`, lê antes e depois); divergências e
  "Aplicar no SGP". Permissões novas: `contrato.cancelar` (e reservadas `contrato.financeiro`,
  `servico.rede_editar`, `cliente.remover`, `contrato.lote`).
- Importação única do SGP para o cadastro próprio, com ponte de status com o SGP **desligada** (`PONTE_SGP_STATUS=false`) e rotas atrás de `CADASTRO_PROPRIO_ENABLED` (#74).

## [1.9.1] - 2026-12-06

### Corrigido

- Senha mínima passa a 6 caracteres, por decisão do dono (#71).
- Teste de ONU espera os jobs assíncronos (#72).

## [1.9.0] - 2026-12-06

### Adicionado

- Ações do técnico pela ficha (Fase D, back): prévia `GET /api/rede/servico/:contratoId`, derrubar sessão PPPoE, trocar/limpar MAC e ver senha PPPoE pelo SGP, com fila `log_rede` (leitura de volta, nunca reenvia, `indeterminado` no boot), recargas, disjuntor global com aviso ao dono e relatório semanal por POP (segunda 08:00 BRT). Tudo nasce desligado (`REDE_ACOES_ENABLED=false`, `REDE_ACOES_SO_DONO=true`).
- Permissão `rede.trocar_mac`; `rede.derrubar_sessao` e `senha_pppoe.ver` saem de reservadas (técnico de campo vê a senha; técnico interno troca MAC).
- Campo `pop_relatorio` no cadastro do usuário (POP do relatório semanal do sócio).

### Alterado

- Filtro de POP nas rotas de rede aceita nome curto, nome completo ou id (#68).
- `/api/fttx/operacao` e `/api/fttx/autorizar`: `motivo` gravado (exigido só com `FTTX_MOTIVO_OBRIGATORIO=true`), entrada de emergência não escreve na rede (token legado segue até a C3), recarga de reset por ONU e reset confirmado pela lista de ONUs (duas leituras fora ou Rx diferente).
- `/api/rede/*` deixa de contar como "lista do painel" (só `/api/rede` exato, o aviso de queda).
- **Mudança intencional:** a entrada de emergência não escreve mais em ONU (`/api/fttx/operacao` e `/autorizar` = 403 `pessoa_obrigatoria`); decisão do dono, que tem login com nome. O token legado segue até a C3.
- **Mudança aceita:** o reset de ONU fica `enviado` até 5 min (`FTTX_CONFIRMAR_ATE_MS`) enquanto a lista confirma que a ONU saiu (duas leituras) e voltou; no painel de hoje os botões da página de ONUs ficam bloqueados nesse tempo.
- Disjuntor nas rotas de ONU só conta (pausa só com `REDE_DISJUNTOR_ONU=true`); chave de idempotência e recarga de reset gravadas no `log_fttx`.

## [1.8.0] - 2026-12-06

### Adicionado

- Acesso e auditoria (Fase C, #66): usuários com nome e login por pessoa (senha com scrypt), papéis (dono, administrador, técnico interno, técnico de campo, sócio), permissões por rota com limites, pedir permissão com aviso no WhatsApp, auditoria só-acréscimo com cópia diária encadeada por hash, login de emergência com alerta no WhatsApp, ticket de uso único para o SSE e três rodadas de revisão de segurança.
- Rotas `POST /api/auth/login` (por pessoa), `GET /api/auth/eu`, troca de senha, ticket do SSE, sair de todos os aparelhos e `GET /api/permissoes/catalogo`.
- Script `scripts/criarDono.js` para criar o primeiro dono (senha por stdin ou variável de ambiente).

### Alterado

- Os padrões mantêm o painel atual funcionando: `ACEITAR_TOKEN_LEGADO=true` (o token antigo do painel vale como dono) e `SSE_PUBLICO=true`. Desligar só depois que o painel novo estiver no ar.
- Exige os índices do Firestore de `firestore.indexes.json` (por exemplo, auditoria por `alvo.contrato_id` + `quando`, e pedidos de permissão). Publicar com `firebase deploy --only firestore:indexes --project jme-bot` junto da versão.
- `firestore.rules` nega todo acesso direto de cliente.

## [1.7.0] - 2026-12-06

### Adicionado

- Fase B da rede: online quase ao vivo, quedas, ONUs críticas e aviso de queda em massa no WhatsApp (#63). Tudo DESLIGADO por `REDE_ONLINE_ENABLED=false` e `REDE_ALERTA_ZAP_ENABLED=false`. Antes de ligar, criar o índice composto do Firestore em `sessoes_eventos`: `login` ASC, `caiu_em` DESC.

### Alterado

- Menos leituras no Firestore nas rotas do painel: cache, `count()` e paginação por cursor nos logs (#64).

## [1.6.0] - 2026-12-06

### Adicionado

- Lista de clientes da gestão com filtros por status e cobrado, busca por endereço e ONU por linha (#61).
- Rotas `GET /api/gestao/clientes/contagem` e `/api/gestao/clientes/agrupar` para contagem e agrupamento de clientes (#61).

### Corrigido

- Teste flaky do espelho do SGP estabilizado no Node 20 (#60).

### Alterado

- Dependências: express 5.3, fs-extra 11.4, firebase-admin 14.5.1.
- CI: actions/checkout e actions/setup-node na v7.

## [1.5.0] - 2026-12-06

### Adicionado

- Carnê direto na Efí, atrás de `EFI_ENABLED=false` (plano `.specs/planos/carne-efi.md`): cliente da API de Cobranças (#39), tabela de planos e geração do carnê com reserva e validação (#42), conciliação periódica e função comum de baixa (#44), baixa manual com liquidação na Efí da parcela confirmada (#47), troca de plano/vencimento e cancelamento de parcelas (#48), boas-vindas com carnê e cobrança pela parcela Efí (#49).

### Corrigido

- Cliente com carnê Efí fica fora da renovação automática do SGP (#38).
- Correções de três revisões adversárias (#53, #55, #57). Cliente sem carnê Efí segue o mesmo código de baixa de antes.
- `comTimeout` desliga o relógio ao terminar.

## [1.4.0] - 2026-12-05

### Adicionado

- `GET /api/gestao/metricas`: números do Painel por POP (online da foto das 03:30, ativos, suspensos, inadimplentes há mais de 5 dias com valor vencido, recebido no mês via SGP), da cópia diária do SGP, com cache até a próxima rodada (#35).

## [1.3.0] - 2026-12-05

### Adicionado
- Leitura da OLT (somente leitura), atras de flag e desligada por padrao.
- Backend de gestao read-only em `/api/gestao/*` (POPs e indicadores).
- Assistente de IA no WhatsApp, somente leitura, atras de flag e desligado por padrao.
- Deploy automatico na VPS a cada release na main, com teste de fumaca e rollback.

## [1.2.1] - 2026-12-05

### Corrigido
- Espelho do SGP: contratos não eram gravados (o id vem em `id_contrato`) (#25).
- Espelho do SGP: `por_pop` das sessões saía 100% "desconhecido"; agora o POP vem do contrato dono do login PPPoE, e o que não casa conta em `nao_identificado` (#25).

## [1.2.0] - 2026-12-05

### Adicionado
- Espelho diário do SGP, somente leitura: cópia diária às 03:30 (BRT) no Firestore e backup compactado, com rotas `/api/sgp/espelho` (rodar e status).
- Testes de segurança das rotas: 401 em toda rota protegida, CORS, erros sem stack e logs sem dados sensíveis.
- Deploy automático na VPS (CD) com teste de fumaça e rollback.
- Documentos de engenharia em `docs/`: termo de abertura, requisitos (RF, RN, RNF), matriz de rastreabilidade, histórias com Gherkin e casos de uso.

### Corrigido
- CORS passa a barrar origem não permitida com 403, e erro não tratado não devolve stack ao cliente.

## [1.1.0] - 2026-12-05

### Corrigido
- WhatsApp: o boot busca a versão atual do WhatsApp Web, o que resolve a recusa de conexão com erro 405.

### Adicionado
- Esteira de engenharia: ESLint, gate de cobertura, CI com testes, Gitleaks e audit.
- WhatsApp: deteccao de 405 repetido (versao do protocolo recusada), campos de motivo e tempo fora em `/api/status`, reset total de sessao que funciona sem socket aberto e alerta de queda com varios canais, prioridade e escalada.
- Estrutura de engenharia: documentação em `docs/`, fluxo de contribuição, modelos de issue e PR, CI.
