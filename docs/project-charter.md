# Termo de abertura — jme-back

## Problema

A JME.NET, provedora de internet, cobra mensalidade de clientes por WhatsApp e registra os pagamentos no SGP
(sistema de gestão onde o boleto é emitido). Antes deste sistema, o dono lançava cada pagamento em dois lugares
à mão, e as duas bases divergiam em silêncio: um cliente aparecia como promessa de pagamento no painel com o
título já quitado no SGP. Além disso, o bot de WhatsApp já ficou fora do ar por 11 dias sem que ninguém fosse
avisado, e as cobranças simplesmente deixaram de sair.

## Objetivo

- O dono dispara a cobrança pelo painel e nenhum cliente já quitado no SGP recebe a mensagem.
- Um pagamento lançado no SGP aparece no painel em até 3 minutos, sem digitação dupla (rodada de sincronização a cada 3 min).
- Uma queda do bot gera aviso em canal externo ao dono, sem depender de alguém olhar o painel.

## Escopo (entra)

- API REST que atende o painel administrativo (`jme-pwa`), com rotas de clientes, cobrança, promessas, carnê,
  caixa de entrada do WhatsApp, chamados, agendamentos, cancelamentos, FTTH e relatórios.
- Envio de mensagens pelo WhatsApp: cobrança manual, boas-vindas e avisos aos administradores.
- Caixa de entrada do WhatsApp: grava as conversas e permite resposta manual pelo painel.
- Leitura e operação via SGP: sincronização de baixas, divergências, consulta e autorização de ONUs.
- Alerta externo quando o bot fica fora do ar (ntfy, Discord, Slack ou Telegram).
- Logs operacionais, backup sob demanda e importação de planilha.

## Fora do escopo (não entra nesta versão)

- Atendimento automático ou chatbot: o bot **envia** mensagens e não responde mensagem recebida.
- Cobrança automática por calendário: o aviso das 10h e das 17h (horário de Brasília) só informa os administradores; a cobrança sai quando o dono dispara pelo painel.
- Criar cliente a partir do SGP: a sincronização atualiza só quem já está cadastrado no painel.
- Desfazer baixa a partir do SGP: divergência é reportada, nunca revertida automaticamente.
- Dar baixa no SGP a partir do painel: o contrato de liquidação não está disponível (ver `sgpSyncService.js`).
- Cobrança direta por boleto ou PIX fora do SGP.
- Espelho diário do SGP (somente leitura) e acesso direto à OLT: são planos futuros, ainda sem código.
- Usuários individuais e permissões por papel: o painel tem uma única senha de administrador.
- Migração para a API oficial do WhatsApp Business: é decisão de produto e custo.

## Partes interessadas

| Quem | Papel | O que precisa |
|---|---|---|
| dono | decisor e usuário principal do painel | disparar cobrança com segurança, acompanhar pagamentos, ser avisado quando o bot cair |
| administradores | recebem avisos de pendentes e relatórios pelo WhatsApp | avisos claros, sem cobrança automática |
| atendentes e técnicos | operam chamados, agendamentos e ONUs | listas atualizadas e ações rastreáveis |
| clientes da provedora | recebem cobrança, boas-vindas e respostas | mensagem correta, e nenhuma cobrança para quem já pagou |
| equipe de desenvolvimento | mantém o sistema | testes, CI, deploy que se pode refazer |
| sistema SGP (externo) | fonte financeira e de contratos da provedora | integração por token, sem gravar sem necessidade |

## Critérios de sucesso

- Baixa lançada no SGP aparece no painel em até 3 minutos (rodada rápida de sincronização).
- Cobrança não sai para cliente cancelado, bloqueado, com promessa ativa ou já pago no ciclo (RN02).
- Queda do bot que a reconexão automática não resolve gera aviso externo (`test/alertaService.test.js`).
- Todo PR que muda código passa por lint, testes com cobertura mínima de 60% de linhas e varredura de segredos (RNF03 a RNF06).

## Riscos

| Risco | Probabilidade | Impacto | Resposta |
|---|---|---|---|
| Cobrança para quem já pagou no SGP | média | alto | a rodada automática de avisos sincroniza o SGP antes de avisar (`middleware/timers.js`); a cobrança manual aplica os filtros de RN02, e as divergências ficam listadas para conferência (RF10); pagamento registrado nunca é desfeito por leitura (RN06) |
| Bot cai e ninguém percebe | média (já ocorreu, 11 dias) | alto | reconexão automática, alerta externo após 15 min fora (RF21) |
| Conta de WhatsApp banida por uso de biblioteca não oficial | média | alto | risco aceito e registrado; a alternativa é a API oficial, decisão de produto e custo |
| Vazamento de segredo | baixa | alto | `.env` e chaves do Firebase fora do git; Gitleaks em todo PR (RNF03) |
| Senha única de administrador | média | alto | limite de tentativas no login (RNF02); usuários individuais fora do escopo |
| Rotas sem teste de segurança (401, CORS, log sem dado sensível) | média | alto | issue #5 cobre os testes; até lá, RNF01 segue sem teste automatizado |
| Documentação antiga contradiz o código (Railway, whatsapp-web.js, x-api-key) | alta | médio | este conjunto de documentos prevalece sobre os arquivos antigos de `docs/`, que devem ser corrigidos |

## Marcos

| Versão | Entrega |
|---|---|
| v0.1.0 | Especificação e estrutura do projeto: termo de abertura, requisitos, histórias e casos de uso (issue #6) |
