# Histórias de usuário — jme-back

Formato: **Como** papel, **quero** ação, **para que** benefício. Cada história tem critérios de aceite em Gherkin,
que viram os testes de aceitação. O papel de todas as histórias é o administrador do painel (o dono ou quem ele
delega), salvo quando indicado. O sistema tem uma senha de administrador, sem usuários individuais.

## US01 — entrar no painel

**Como** administrador, **quero** entrar no painel com a senha, **para que** só quem tem a senha veja e opere o sistema.

Requisitos: RF01, RNF01, RNF02

```gherkin
Cenário: entrada com a senha certa
  Dado que a senha de administrador está configurada
  Quando eu envio a senha certa para o login
  Então recebo um token de sessão
  E as rotas protegidas aceitam esse token

Cenário: senha errada ou tentativas em excesso
  Dado que a senha de administrador está configurada
  Quando eu envio uma senha errada
  Então o login é recusado
  E um excesso de tentativas do mesmo IP é recusado pelo limite de tentativas
```

## US02 — cobrar só quem está na lista

**Como** administrador, **quero** disparar cobrança pelo WhatsApp para os clientes do painel, **para que** a cobrança chegue a quem deve e não a quem já pagou ou está em promessa.

Requisitos: RF05, RF06, RF07, RF26, RN01, RN02, RN03, RN04, RN05

```gherkin
Cenário: disparo manual com o bot ligado
  Dado que o bot está ligado no painel
  Quando eu disparo a cobrança do dia 10 do tipo "atraso"
  Então a mensagem sai só para clientes cadastrados no painel que estão em aberto no ciclo

Cenário: cliente em promessa ativa ou já pago no ciclo fica fora
  Dado que um cliente tem promessa ativa ou está pago no ciclo
  Quando eu disparo uma cobrança que o alcançaria
  Então esse cliente não recebe mensagem

Cenário: bot desligado recusa o disparo
  Dado que o bot está desligado no painel
  Quando eu tento disparar uma cobrança em lote
  Então o disparo é recusado antes de qualquer envio

Cenário: dia 30 usa o ciclo do mês anterior
  Dado um cliente com vencimento no dia 30
  Quando o painel calcula o status dele no dia 7 do mês seguinte
  Então o ciclo considerado é o mês anterior
```

## US03 — ver o pagamento feito no SGP sem digitar duas vezes

**Como** administrador, **quero** que o pagamento lançado no SGP apareça no painel, **para que** eu não registre a mesma baixa em dois sistemas.

Requisitos: RF10, RN06

```gherkin
Cenário: baixa no SGP aparece no painel
  Dado que um título de cliente cadastrado foi pago no SGP
  Quando a rodada rápida de sincronização roda
  Então o painel mostra o pagamento em até 3 minutos

Cenário: divergência não desfaz pagamento já registrado
  Dado que o painel marca um pagamento como feito
  Quando o SGP ainda mostra o título em aberto
  Então o pagamento continua registrado no painel
  E a divergência aparece na lista de divergências
```

## US04 — registrar ou reverter um pagamento de referência

**Como** administrador, **quero** dar baixa numa referência do histórico do cliente e desfazer se foi engano, **para que** o histórico fique certo quando o pagamento foi em espécie ou fora do SGP.

Requisitos: RF04

```gherkin
Cenário: baixa de uma referência em aberto
  Dado um cliente com uma referência em aberto no histórico
  Quando eu registro o pagamento dessa referência
  Então a referência aparece como paga no histórico

Cenário: reversão de um registro feito por engano
  Dado uma referência que foi paga por engano
  Quando eu reverto o pagamento
  Então a referência volta a aparecer em aberto
```

## US05 — responder um cliente na caixa de entrada

**Como** administrador, **quero** ver as conversas dos clientes e responder à mão, **para que** o bot nunca responda sozinho e eu decida o que sai.

Requisitos: RF13, RF15, RN09

```gherkin
Cenário: mensagem recebida de cliente entra na caixa e não recebe resposta automática
  Dado que um cliente me mandou uma mensagem
  Quando a mensagem chega ao sistema
  Então ela aparece na caixa de entrada
  E nenhuma resposta sai sem eu enviar

Cenário: número interno não vira conversa de cliente
  Dado que um administrador ou funcionário cadastrado me escreveu
  Quando a mensagem chega ao sistema
  Então ela não aparece na lista de conversas de clientes
```

## US06 — ver o comprovante ou o áudio enviado pelo cliente

**Como** administrador, **quero** abrir a foto do comprovante ou o áudio que o cliente mandou, **para que** eu confira o pagamento sem depender do celular do cliente.

Requisitos: RF14, RN11

```gherkin
Cenário: imagem permitida é guardada e aberta pelo painel
  Dado que o cliente me mandou uma imagem de comprovante
  Quando eu abro a conversa
  Então a imagem aparece no painel

Cenário: tipo de arquivo fora da lista é recusado
  Dado que o cliente me mandou um arquivo com tipo não permitido
  Quando o sistema recebe o arquivo
  Então ele não é gravado no disco
```

## US07 — autorizar uma ONU sem duplicar a operação

**Como** técnico ou administrador, **quero** autorizar uma ONU pelo painel, **para que** eu acompanhe o resultado sem medo de mandar o mesmo comando duas vezes.

Requisitos: RF11, RF12, RN10

```gherkin
Cenário: autorização com acompanhamento
  Dado uma ONU não autorizada na OLT
  Quando eu autorizo a ONU pelo painel
  Então uma operação aparece com estado consultável

Cenário: clique duplo não sobe a mesma ONU duas vezes
  Dado que eu autorizei uma ONU e a operação ainda está em andamento
  Quando eu clico de novo em autorizar a mesma ONU
  Então nenhum segundo comando é enviado ao SGP

Cenário: escrita desligada recusa sem tocar no SGP
  Dado que a escrita de operações no FTTH está desligada
  Quando eu tento autorizar uma ONU
  Então a operação é recusada
  E o SGP não recebe chamada
```

## US08 — saber quando o bot caiu e reconectar

**Como** administrador, **quero** ser avisado quando o WhatsApp do bot cai e não volta sozinho, **para que** as cobranças não parem em silêncio.

Requisitos: RF20, RF21, RNF08

```gherkin
Cenário: queda que passa do limite gera aviso externo
  Dado que o bot está fora do ar há mais de 15 minutos
  Quando o alerta é avaliado
  Então o aviso sai pelos canais configurados
  E o aviso se repete enquanto a queda durar

Cenário: reconexão resolve sem aviso
  Dado que o bot caiu e a reconexão automática voltou
  Quando o estado volta a conectado
  Então o sistema avisa o retorno e zera o estado de alerta

Cenário: reset de sessão com o WhatsApp preso
  Dado que o WhatsApp está preso sem conexão aberta
  Quando eu peço o reset da sessão
  Então a sessão é apagada e o bot reinicia
```

## US09 — carnê que não acaba nem duplica

**Como** administrador, **quero** gerar as próximas mensalidades de um cliente, **para que** o carnê não termine sem aviso e eu não gere duas vezes o mesmo mês.

Requisitos: RF09, RN07, RN08

```gherkin
Cenário: geração a partir do último vencimento
  Dado um cliente com último vencimento em um mês
  Quando eu gero o carnê
  Então as próximas mensalidades seguem a partir do mês seguinte ao último

Cenário: apertar o botão duas vezes é seguro
  Dado que eu já gerei o carnê deste cliente
  Quando eu gero de novo
  Então nenhuma competência já existente é criada outra vez

Cenário: falha na reserva da rodada diária não libera escrita
  Dado que a reserva da rodada diária do carnê falhou
  Quando a rodada tenta rodar
  Então nenhuma escrita no financeiro acontece
```

## US10 — acompanhar uma promessa de pagamento

**Como** administrador, **quero** registrar a promessa de pagamento de um cliente e acompanhar se ela foi cumprida, **para que** o cliente deixe de ser cobrado enquanto a promessa vale.

Requisitos: RF08

```gherkin
Cenário: promessa vencida é marcada sozinha
  Dado uma promessa com data que já passou
  Quando a rotina de verificação roda
  Então a promessa aparece como vencida

Cenário: promessa cumprida ou cancelada
  Dado uma promessa ativa
  Quando eu marco como paga ou cancelo
  Então a promessa deixa de bloquear a cobrança
```

## US11 — cadastrar e buscar clientes

**Como** administrador, **quero** cadastrar um cliente numa base e achá-lo por nome, CPF ou telefone, **para que** eu encontre rápido quem preciso atender.

Requisitos: RF02, RF03

```gherkin
Cenário: cadastro em uma base
  Dado uma base existente
  Quando eu cadastro um cliente nela
  Então o cliente aparece na listagem da base

Cenário: busca por CPF, nome ou telefone
  Dado clientes cadastrados
  Quando eu busco por CPF, nome ou telefone
  Então os clientes correspondentes aparecem, paginados
```

## US12 — atender chamados, agendar instalações e cancelamentos

**Como** atendente, **quero** assumir chamados, agendar instalações e registrar cancelamentos, **para que** cada pedido tenha dono e data.

Requisitos: RF16, RF17, RF18, RF19

```gherkin
Cenário: chamado assumido e fechado
  Dado um chamado aberto
  Quando eu assumo e depois fecho o chamado
  Então o chamado aparece como fechado

Cenário: instalação agendada e concluída
  Dado uma instalação pendente
  Quando eu confirmo e depois concluo a instalação
  Então ela aparece como concluída

Cenário: cancelamento registrado
  Dado um cliente que pediu cancelamento
  Quando eu registro e confirmo o cancelamento
  Então o cancelamento aparece na lista de cancelamentos
```

## US13 — painel atualizado e relatórios

**Como** administrador, **quero** ver o dashboard atualizar sozinho e gerar relatórios, **para que** eu acompanhe a operação sem recarregar a tela.

Requisitos: RF22, RF23, RF24

```gherkin
Cenário: dashboard recebe atualização em tempo real
  Dado que o painel está aberto
  Quando um dado relevante muda no sistema
  Então o dashboard atualiza sem recarregar a página

Cenário: relatório de inadimplentes
  Dado clientes em atraso
  Quando eu gero o relatório de inadimplentes
  Então o relatório lista os clientes em atraso
```

## US14 — importar planilha e gerar backup

**Como** administrador, **quero** importar uma planilha de clientes e gerar um backup quando quiser, **para que** a base entre no sistema sem digitação manual.

Requisitos: RF25

```gherkin
Cenário: importação de planilha
  Dado uma planilha de clientes no formato aceito
  Quando eu importo a planilha
  Então os clientes aparecem no painel

Cenário: backup sob demanda
  Dado que o sistema está em operação
  Quando eu peço um backup
  Então o backup é gerado
```
