# Requisitos — jme-back

Este documento lista o que o sistema faz (RF), as regras de negócio (RN) e as qualidades exigidas (RNF).
Um item só entra se o código ou a documentação versionada o comprova. Na matriz, "sem teste" significa que
nenhum teste automatizado prova o requisito hoje.

## Requisitos funcionais

| ID | Requisito | Prioridade |
|---|---|---|
| RF01 | O administrador entra no painel com a senha de administrador e recebe um token de sessão; rotas protegidas recusam chamadas sem token | alta |
| RF02 | O administrador cadastra, edita, lista e exclui clientes e bases (agrupamentos por região) | alta |
| RF03 | O administrador busca clientes por nome, CPF ou telefone e vê listagens paginadas | alta |
| RF04 | O administrador registra o pagamento de uma referência do histórico do cliente e pode reverter o registro | alta |
| RF05 | O administrador altera o status do cliente (pago, pendente, isento, promessa, bloqueado, cancelado) e a configuração de cobrança do cliente | alta |
| RF06 | O administrador dispara cobrança pelo WhatsApp em lote, por dia de vencimento e tipo, com opção de forçar reenvio; consulta a agenda do mês; dispara cobrança para um cliente | alta |
| RF07 | O sistema avisa os administradores às 10h e às 17h (horário de Brasília) quais clientes estão pendentes, sem enviar cobrança a ninguém | média |
| RF08 | O administrador cria, consulta, marca como paga, cancela, cobra e exclui promessas de pagamento; o sistema marca como vencida a promessa cuja data passou | alta |
| RF09 | O sistema gera o carnê (próximas mensalidades) a partir do último vencimento, diagnostica carnê acabando, registra impressão e entrega, e faz a renovação | média |
| RF10 | O sistema lê os pagamentos no SGP e reflete a baixa no painel: rodada rápida a cada 3 min e rodada completa a cada 30 min; divergências ficam listadas | alta |
| RF11 | O administrador consulta as ONUs do FTTH no SGP, com status, diagnóstico, topologia e serviços | média |
| RF12 | O administrador autoriza ONUs e executa operações nelas pelo painel; cada operação vira um job com estado consultável | média |
| RF13 | O administrador lê a caixa de entrada do WhatsApp (conversas e mensagens), responde manualmente, marca como lida, muda o status e abre chamado a partir da conversa | alta |
| RF14 | O sistema guarda imagens e áudios recebidos em atendimento e os entrega ao painel | média |
| RF15 | Números internos (administradores e funcionários) não aparecem como conversa de cliente | média |
| RF16 | O administrador lista, assume e fecha chamados de suporte | média |
| RF17 | O administrador agenda, confirma, conclui e cancela instalações e suporte, e consulta a disponibilidade | média |
| RF18 | O administrador registra, confirma, cancela e exclui cancelamentos de serviço | média |
| RF19 | O sistema envia mensagem de boas-vindas, de forma manual ou pelo fluxo de envio | baixa |
| RF20 | O administrador vê o estado do WhatsApp, desconecta, reseta a sessão e envia mensagem de teste; o sistema reconecta sozinho quando a conexão cai | alta |
| RF21 | Quando o bot fica fora do ar além do limiar (15 min por padrão, `ALERTA_MINUTOS`), o sistema avisa por ntfy, Discord, Slack ou Telegram e repete o aviso enquanto a queda durar | alta |
| RF22 | O painel mostra o dashboard (resumo de bases, caixa do dia, alertas e fluxo de clientes) e recebe atualizações em tempo real por SSE | alta |
| RF23 | O administrador gera relatórios, consulta gráficos de atendimentos e cobranças, exporta clientes e vê o resumo da planilha | média |
| RF24 | O administrador consulta logs de cobranças, comprovantes, bot, correções e erros | média |
| RF25 | O administrador importa clientes de planilha, migra dados e gera backup sob demanda | baixa |
| RF26 | O administrador consulta e altera os horários de funcionamento e de cobrança, e liga ou desliga o bot | alta |
| RF27 | O sistema deve copiar o SGP uma vez por dia (somente leitura): backup em disco por 30 dias e, no Firestore, só o que mudou | alta |

## Regras de negócio

| ID | Regra |
|---|---|
| RN01 | A cobrança só alcança clientes cadastrados no painel. A sincronização com o SGP atualiza quem já está cadastrado e nunca cria cliente |
| RN02 | Não entram em cobrança: cliente cancelado ou bloqueado, com promessa ativa, com carnê pendente, já pago ou isento no ciclo, e já cobrado no mesmo dia (salvo reenvio forçado). Cliente bloqueado ou cancelado não é cobrado nem quando a lista já veio aprovada |
| RN03 | Ciclo de status: no dia 30 o ciclo de status é o mês anterior; os vencimentos 10 e 20 não mudam; vencimento de hoje já conta como vencido; dentro da tolerância o cliente é pendente, não inadimplente |
| RN04 | Os tipos de cobrança têm uma única fonte no back: lembrete (D-1), atraso (D+1), atraso final (D+3), limite (D+5), reconquista (D+7) e reconquista final (D+9) |
| RN05 | O disparo em lote só acontece com o bot ligado no painel. Com o bot desligado, o disparo é recusado antes de qualquer envio |
| RN06 | Pagamento já registrado no painel não é desfeito por leitura do SGP: a divergência é só reportada |
| RN07 | O carnê não gera competência que já existe, tem teto de quantidade por geração, e o valor vem do título em aberto (ou do último pago, se não há título aberto) |
| RN08 | Falha ao reservar a rodada diária do carnê nunca libera escrita no financeiro; a rodada roda uma vez por dia |
| RN09 | O bot só envia mensagens. Mensagem recebida é gravada na caixa de entrada e não recebe resposta automática |
| RN10 | Operação em ONU: uma chamada pesada ao SGP por vez; a mesma chave de idempotência não vira dois comandos; com a escrita desligada, a operação é recusada sem tocar no SGP |
| RN11 | Mídia de atendimento: tipo fora da lista permitida é recusado antes de gravar; arquivo acima de 16 MB é abortado sem deixar arquivo parcial; a retenção é de 180 dias |
| RN12 | Datas de negócio usam o horário de Brasília (UTC-3), não o horário do servidor |
| RN13 | Segredo (senha PPPoE, senha de wifi, acesso à ONU, token) nunca é copiado do SGP, nem para disco nem para o Firestore |
| RN14 | A cobrança automática vale só para a lista do painel, nunca por POP; o espelho só rotula `cobrado_pelo_painel` |

## Requisitos não funcionais

| ID | Categoria | Requisito | Como é verificado |
|---|---|---|---|
| RNF01 | Segurança | Toda rota `/api/*` exige sessão, exceto `/api/status`, `/api/status-stream`, `/api/health` e `/api/auth/login` | revisão de `index.js` e `middleware/auth.js`; teste de rota previsto na issue #5, ainda sem teste |
| RNF02 | Segurança | O login tem limite de tentativas por IP | revisão de `routes/auth.js` (rate limit); sem teste |
| RNF03 | Segurança | `.env` e chaves do Firebase fora do repositório; nenhum segredo no histórico do git | job `seguranca` do CI: Gitleaks em todo PR, varrendo o histórico |
| RNF04 | Segurança | Nenhuma dependência com vulnerabilidade de severidade alta ou crítica | job `seguranca` do CI: `npm audit --audit-level=high` |
| RNF05 | Qualidade | Testes passam em Node 20 e 22, com cobertura mínima de 60% das linhas | job `testes` do CI (`npm test` e `npm run test:coverage`); roda quando o PR muda código fora de `docs/` |
| RNF06 | Qualidade | Código sem erro de ESLint | job `testes` do CI (`npm run lint`) |
| RNF07 | Desempenho | Nenhuma leitura de coleção inteira sem `where` e `limit` | revisão de código (`AGENTS.md`, `docs/rules.md`); sem teste automatizado |
| RNF08 | Disponibilidade | Toda chamada ao WhatsApp tem tempo limite (`comTimeout`); queda que a reconexão não resolve gera alerta externo | `test/whatsappResiliencia.test.js` e `test/alertaService.test.js`; o tempo limite em si sem teste |
| RNF09 | Operação | Deploy em VPS com container que reinicia sozinho e HTTPS pelo Caddy | revisão de `deploy-vps/compose.yml` e `deploy-vps/Caddyfile`; sem teste automatizado |

## Matriz de rastreabilidade

Cada requisito aponta para o caso de uso, a história, a issue, o código e o arquivo de teste que o prova.
Teste novo de requisito entra aqui no mesmo PR. Os nomes de arquivo estão em `test/`. Requisito sem teste
automatizado está marcado "sem teste". "—" na coluna Issue quer dizer que nenhuma issue acompanha o item.

| Requisito | Caso de uso | História | Issue | Código | Teste |
|---|---|---|---|---|---|
| RF01 | UC01 | US01 | — | `routes/auth.js`, `middleware/auth.js` | sem teste |
| RF02 | UC09 | US11 | — | `routes/clientes.js` | sem teste |
| RF03 | UC09 | US11 | — | `routes/clientes.js`, `routes/paginacao.js` | sem teste |
| RF04 | UC03 | US04 | — | `routes/clientes.js` (pagar, reverter) | sem teste |
| RF05 | UC02 | US02 | — | `routes/clientes.js`, `services/statusService.js` | `test/cicloStatus30.test.js` |
| RF06 | UC02 | US02 | — | `routes/cobranca.js`, `services/cobrancaService.js` | sem teste |
| RF07 | UC02 | US02 | — | `middleware/timers.js`, `services/adminService.js` | sem teste |
| RF08 | UC08 | US10 | — | `routes/cobranca.js`, `services/promessaService.js` | sem teste |
| RF09 | UC07 | US09 | — | `services/carneService.js`, `routes/carne-renovacao.js` | `test/carneService.test.js` |
| RF10 | UC03 | US03 | — | `services/sgpSyncService.js`, `services/sgpService.js`, `middleware/timers.js` | `test/divergenciaCiclo.test.js` (só o cálculo de divergência; a sincronização em si sem teste) |
| RF11 | UC05 | US07 | — | `routes/fttx.js`, `services/fttxService.js`, `services/fttxDiagnostico.js` | `test/fttx.test.js`, `test/fttxDiagnostico.test.js`, `test/fttxRecomendacao.test.js` |
| RF12 | UC05 | US07 | — | `routes/fttx.js`, `services/fttxJobs.js`, `services/sgpGate.js` | `test/fttxJobs.test.js`, `test/fttx.test.js` |
| RF13 | UC04 | US05 | — | `routes/conversas.js`, `services/atendimentoService.js` | sem teste |
| RF14 | UC04 | US06 | — | `services/midiaAtendimento.js`, `routes/conversas.js` | `test/midiaAtendimento.test.js` |
| RF15 | UC04 | US05 | — | `services/numerosInternos.js` | `test/numerosInternos.test.js` |
| RF16 | UC10 | US12 | — | `routes/chamados.js` | sem teste |
| RF17 | UC10 | US12 | — | `routes/agendamentos.js`, `routes/instalacoes.js`, `routes/instalacoes-agendadas.js` | sem teste |
| RF18 | UC10 | US12 | — | `routes/cancelamentos.js` | sem teste |
| RF19 | UC10 | US12 | — | `routes/boas-vindas.js` | sem teste |
| RF20 | UC06 | US08 | #9 | `routes/bot.js`, `services/whatsappEngine/diagnosticoConexao.js`, `services/resetSessaoWhatsapp.js`, `index.js` | `test/whatsappResiliencia.test.js` |
| RF21 | UC06 | US08 | #9 | `services/alertaService.js` | `test/alertaService.test.js` |
| RF22 | UC11 | US13 | — | `routes/dashboard.js`, `routes/alertas.js`, `services/sseService.js` | sem teste |
| RF23 | UC11 | US13 | — | `routes/relatorios.js` | sem teste |
| RF24 | UC11 | US13 | — | `routes/logs.js` | sem teste |
| RF25 | UC12 | US14 | — | `routes/migracao.js`, `routes/backup.js` | sem teste |
| RF26 | UC02 | US02 | — | `routes/bot.js`, `index.js` | sem teste |
| RN01 | UC02 | US02 | — | `services/sgpSyncService.js`, `services/cobrancaService.js` | sem teste |
| RN02 | UC02 | US02 | — | `services/cobrancaService.js` | sem teste |
| RN03 | UC02 | US02 | — | `services/statusService.js` | `test/cicloStatus30.test.js`, `test/divergenciaCiclo.test.js` |
| RN04 | UC02 | US02 | — | `services/tipoCobranca.js` | sem teste |
| RN05 | UC02 | US02 | — | `index.js` (`dispararEmLote`) | sem teste |
| RN06 | UC03 | US03 | — | `services/sgpSyncService.js` | sem teste |
| RN07 | UC07 | US09 | — | `services/carneService.js` | `test/carneService.test.js` |
| RN08 | UC07 | US09 | — | `services/carneService.js` | `test/carneService.test.js` |
| RN09 | UC04 | US05 | — | `services/atendimentoService.js` | sem teste |
| RN10 | UC05 | US07 | — | `services/fttxJobs.js`, `services/sgpGate.js` | `test/fttxJobs.test.js`, `test/fttx.test.js` |
| RN11 | UC04 | US06 | — | `services/midiaAtendimento.js`, `services/limpezaConversas.js` | `test/midiaAtendimento.test.js` |
| RN12 | transversal | — | — | `services/statusService.js`, `middleware/timers.js` | sem teste |
| RNF01 | transversal | — | #5 | `index.js`, `middleware/auth.js` | sem teste |
| RNF02 | UC01 | US01 | — | `routes/auth.js` | sem teste |
| RNF03 | transversal | — | — | `.gitignore`, `.github/workflows/ci.yml` | job `seguranca` (CI) |
| RNF04 | transversal | — | — | `.github/workflows/ci.yml` | job `seguranca` (CI) |
| RNF05 | transversal | — | #3 | `package.json`, `.github/workflows/ci.yml` | job `testes` (CI) |
| RNF06 | transversal | — | #3 | `eslint.config.js`, `.github/workflows/ci.yml` | job `testes` (CI) |
| RNF07 | transversal | — | — | `AGENTS.md`, `docs/rules.md` | sem teste |
| RNF08 | UC06 | US08 | #9 | `services/whatsappService.js`, `services/alertaService.js` | `test/whatsappResiliencia.test.js`, `test/alertaService.test.js` |
| RNF09 | transversal | — | — | `deploy-vps/compose.yml`, `deploy-vps/Caddyfile` | sem teste |
| RF27 | — | — | #19 | `services/sgpEspelho.js` | `test/sgpEspelho.test.js` › «RF01: grava so o que mudou» |
| RN13 | — | — | #19 | `services/sgpEspelho.js` | `test/sgpEspelho.test.js` › «RN01: sanear remove senhas, tokens e login de ONU» |
| RN14 | — | — | #19 | `services/sgpEspelho.js` | `test/sgpEspelho.test.js` › «RN02: cobrado_pelo_painel vem da lista do painel, nao do POP» |
