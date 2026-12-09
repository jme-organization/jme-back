# Casos de uso — jme-back

Os atores são o administrador do painel (ADM), o bot de WhatsApp (BOT), o sistema externo SGP (SGP) e o
sistema de alerta externo (ALERTA). Cada caso de uso aponta para os requisitos que cobre (ver `requisitos.md`).

## UC01 — entrar no painel

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF01, RNF01, RNF02 |
| Pré-condição | senha de administrador configurada no ambiente |
| Pós-condição | ADM tem token de sessão válido enquanto a sessão durar |

**Fluxo principal**

1. ADM envia a senha para o login.
2. O sistema confere a senha e devolve um token de sessão.
3. ADM usa o token nas chamadas seguintes.

**Fluxos alternativos**

- **A1 — senha errada.** No passo 2, se a senha não confere, o sistema recusa o login e ADM tenta de novo.

**Fluxos de exceção**

- **E1 — excesso de tentativas.** Se o mesmo IP excede o limite de tentativas, o login é recusado até o limite voltar.
- **E2 — chamada sem token.** Chamada a rota protegida sem token é recusada com erro de autorização.

## UC02 — cobrar pelo painel

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF05, RF06, RF07, RF26, RN01, RN02, RN03, RN04, RN05 |
| Pré-condição | bot ligado no painel; clientes cadastrados nas bases |
| Pós-condição | mensagens enviadas só para clientes elegíveis; registro no log de cobranças |

**Fluxo principal**

1. ADM consulta a agenda do mês e escolhe o dia de vencimento e o tipo de cobrança.
2. ADM confirma o disparo.
3. O sistema monta a lista de clientes elegíveis (RN01, RN02) e envia a mensagem de cada um.
4. O sistema registra o envio no log e mostra o resultado.

**Fluxos alternativos**

- **A1 — reenvio forçado.** No passo 2, ADM marca "forçar"; o sistema envia mesmo que a cobrança do dia já tenha saído.
- **A2 — cobrança individual.** ADM dispara cobrança para um único cliente, pela ficha do cliente.
- **A3 — aviso de pendentes.** Às 10h e às 17h (Brasília), o sistema avisa os administradores quem está pendente, sem enviar cobrança a ninguém (RF07).

**Fluxos de exceção**

- **E1 — bot desligado.** Se o bot está desligado no painel, o disparo em lote é recusado antes de qualquer envio (RN05).
- **E2 — cliente cancelado ou bloqueado na lista.** Mesmo com a lista já aprovada, cliente cancelado ou bloqueado não recebe mensagem.

## UC03 — registrar pagamento e acompanhar a baixa do SGP

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF04, RF10, RN01, RN03, RN06 |
| Pré-condição | integração com o SGP configurada (sem ela, a sincronização fica desligada) |
| Pós-condição | status e histórico do cliente refletem o pagamento; divergências listadas |

**Fluxo principal**

1. O SGP recebe o pagamento do boleto.
2. A rodada rápida de sincronização (a cada 3 min) consulta quem pagou desde a última rodada.
3. O sistema marca a referência como paga no histórico do cliente cadastrado.
4. O painel mostra o cliente como pago no ciclo.

**Fluxos alternativos**

- **A1 — baixa manual.** Se o pagamento foi em espécie, ADM dá a baixa na referência pelo painel (RF04).
- **A2 — reversão.** ADM reverte uma baixa feita por engano.

**Fluxos de exceção**

- **E1 — divergência.** Se o SGP mostra aberto um título que o painel tem como pago, o sistema não desfaz a baixa e só reporta a divergência (RN06).
- **E2 — SGP fora do ar.** A rodada falha e é repetida na próxima; o painel segue com o último estado conhecido.

## UC04 — atender conversa na caixa de entrada

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF13, RF14, RF15, RN09, RN11 |
| Pré-condição | bot conectado ao WhatsApp |
| Pós-condição | conversa gravada; resposta enviada só se ADM mandou |

**Fluxo principal**

1. O cliente envia uma mensagem; o bot grava na caixa de entrada.
2. ADM abre a conversa, lê as mensagens e, se for o caso, responde à mão.
3. O sistema envia a resposta e marca a conversa como lida.

**Fluxos alternativos**

- **A1 — mídia.** Se a mensagem traz imagem ou áudio dentro da lista permitida, o arquivo é guardado e aberto pelo painel (RF14).
- **A2 — chamado.** ADM abre um chamado a partir da conversa.

**Fluxos de exceção**

- **E1 — tipo não permitido.** Arquivo fora da lista é recusado antes de gravar (RN11).
- **E2 — arquivo grande.** Arquivo acima de 16 MB é abortado e não fica parcial no disco.
- **E3 — número interno.** Mensagem de administrador ou funcionário não entra na lista de conversas de clientes (RF15).

## UC05 — operar ONU pelo painel

| Campo | Valor |
|---|---|
| Ator principal | ADM ou técnico |
| Requisitos | RF11, RF12, RN10 |
| Pré-condição | SGP configurado; escrita de operações ligada |
| Pós-condição | operação com estado consultável; ONU autorizada ou erro registrado |

**Fluxo principal**

1. ADM consulta a lista de ONUs e o diagnóstico de uma ONU.
2. ADM autoriza a ONU ou executa outra operação.
3. O sistema cria um job com chave de idempotência e envia o comando ao SGP.
4. ADM acompanha o job até o fim.

**Fluxos alternativos**

- **A1 — ONU que já sumiu.** Se a ONU não está mais na lista ao final, o job termina como "já ausente", não como sucesso.

**Fluxos de exceção**

- **E1 — clique duplo.** Nova chamada com a mesma chave não gera um segundo comando (RN10).
- **E2 — escrita desligada.** Com a escrita desligada, a operação é recusada sem tocar no SGP.
- **E3 — serial que não confere.** Se o serial informado não bate com a ONU, a operação é recusada antes de enviar qualquer comando.

## UC06 — reconectar o WhatsApp depois de uma queda

| Campo | Valor |
|---|---|
| Ator principal | BOT (automático) e ADM |
| Requisitos | RF20, RF21, RNF08 |
| Pré-condição | bot previamente conectado |
| Pós-condição | bot conectado, ou alerta externo enviado ao dono |

**Fluxo principal**

1. A conexão do bot cai.
2. O watchdog tenta reconectar sozinho.
3. Quando a conexão volta, o sistema avisa o retorno e zera o alerta.

**Fluxos alternativos**

- **A1 — reset.** Se a reconexão não resolve, ADM pede o reset da sessão (RF20); o sistema apaga a sessão e reinicia o bot.
- **A2 — envio de teste.** ADM envia uma mensagem de teste para checar o envio.

**Fluxos de exceção**

- **E1 — queda longa.** Ao passar de 15 min fora, o sistema avisa por ntfy, Discord, Slack ou Telegram e repete enquanto a queda durar (RF21, ALERTA).
- **E2 — falha no reset.** Se apagar a sessão falha, o erro é devolvido e o bot não reinicia.

## UC07 — gerar e renovar carnê

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF09, RN07, RN08 |
| Pré-condição | cliente com histórico de pagamento |
| Pós-condição | próximas competências criadas, sem duplicar as que já existem |

**Fluxo principal**

1. ADM abre o diagnóstico do carnê do cliente.
2. ADM confirma a geração das próximas mensalidades.
3. O sistema cria as competências seguindo a partir do último vencimento.

**Fluxos alternativos**

- **A1 — renovação automática.** A rodada diária faz o diagnóstico e gera as competências necessárias (RN08: uma vez por dia).
- **A2 — impressão e entrega.** ADM registra a impressão e a entrega do carnê.

**Fluxos de exceção**

- **E1 — competência existente.** Se a competência já existe, ela não é criada de novo (RN07).
- **E2 — falha na reserva.** Se a reserva da rodada diária falha, nenhuma escrita no financeiro acontece.

## UC08 — gerenciar promessa de pagamento

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF08 |
| Pré-condição | cliente cadastrado |
| Pós-condição | promessa ativa, paga, cancelada ou vencida |

**Fluxo principal**

1. ADM cria a promessa com data e valor.
2. Enquanto ativa, a promessa impede a cobrança do cliente (RN02).
3. ADM marca como paga quando cumprida.

**Fluxos alternativos**

- **A1 — cancelamento.** ADM cancela a promessa e o cliente volta a ser elegível para cobrança.
- **A2 — cobrança da promessa.** ADM cobra o cliente da promessa pelo painel.

**Fluxos de exceção**

- **E1 — vencimento.** A rotina de verificação marca a promessa como vencida quando a data passa.

## UC09 — cadastrar e buscar clientes

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF02, RF03 |
| Pré-condição | base existente (ou criada no momento) |
| Pós-condição | cliente cadastrado na base |

**Fluxo principal**

1. ADM cria ou escolhe uma base.
2. ADM cadastra o cliente na base.
3. ADM busca o cliente por nome, CPF ou telefone.

**Fluxos alternativos**

- **A1 — edição.** ADM edita dados ou configuração de cobrança do cliente.
- **A2 — exclusão.** ADM remove o cliente da base.

**Fluxos de exceção**

- **E1 — sem exceção específica documentada.** Erros seguem o tratamento de `helpers/erroHttp.js`.

## UC10 — operar chamados, agendamentos, cancelamentos e boas-vindas

| Campo | Valor |
|---|---|
| Ator principal | ADM ou atendente |
| Requisitos | RF16, RF17, RF18, RF19 |
| Pré-condição | cliente cadastrado |
| Pós-condição | pedido com dono e estado atualizados |

**Fluxo principal**

1. Atendente abre um chamado, um agendamento ou um cancelamento.
2. Atendente assume ou confirma o pedido.
3. Atendente conclui ou fecha o pedido.

**Fluxos alternativos**

- **A1 — boas-vindas.** Ao cadastrar cliente novo, o sistema envia a mensagem de boas-vindas (automática ou manual).
- **A2 — cancelamento de agendamento.** Atendente cancela a instalação ou o suporte agendado.

**Fluxos de exceção**

- **E1 — sem exceção específica documentada.** Erros seguem o tratamento de `helpers/erroHttp.js`.

## UC11 — acompanhar o painel e os relatórios

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF22, RF23, RF24 |
| Pré-condição | painel aberto |
| Pós-condição | ADM vê o estado atual e o histórico de operação |

**Fluxo principal**

1. ADM abre o dashboard, que recebe atualizações em tempo real.
2. ADM gera um relatório ou consulta gráficos.
3. ADM consulta os logs para ver o que aconteceu.

**Fluxos alternativos**

- **A1 — exportação.** ADM exporta a lista de clientes.

**Fluxos de exceção**

- **E1 — sem exceção específica documentada.** Erros seguem o tratamento de `helpers/erroHttp.js`.

## UC12 — importar planilha e gerar backup

| Campo | Valor |
|---|---|
| Ator principal | ADM |
| Requisitos | RF25 |
| Pré-condição | planilha no formato aceito |
| Pós-condição | clientes importados; backup gerado |

**Fluxo principal**

1. ADM envia a planilha de clientes.
2. O sistema importa os clientes e mostra o resumo.
3. ADM pede um backup quando quiser.

**Fluxos alternativos**

- **A1 — migração.** ADM roda a migração de dados do sistema anterior.

**Fluxos de exceção**

- **E1 — sem exceção específica documentada.** Erros seguem o tratamento de `helpers/erroHttp.js`.
