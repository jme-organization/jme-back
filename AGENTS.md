# JME-BOT — regras de código (backend)

Vale para qualquer pessoa ou assistente de código que mexa neste repositório.

## Stack
- Node.js + Express 5 + @whiskeysockets/baileys, em Docker atrás do Caddy
- Banco: Firebase Firestore
- Sessão do WhatsApp: authState do Baileys no Firestore (`whatsapp_baileys_auth`)
- Painel admin (React + Vite) mora em outro repositório e consome esta API

Mudou rota, formato de resposta, nome de evento SSE, CORS (`ALLOWED_ORIGINS`) ou a lista de tipos
de cobrança? O painel quebra junto: conferir o outro lado antes de fechar.

## Arquivos críticos
Ler só os que forem relevantes para a tarefa. Não varrer o projeto inteiro.

| Arquivo | O que é |
|---|---|
| `index.js` | Entrada — Express + WhatsApp, watchdog de reconexão, timers |
| `services/cobrancaService.js` | Disparo de cobranças (modo busca e modo lista) |
| `services/adminService.js` | Verificação automática, calendário, votação de admins |
| `services/whatsappEngine/baileysEngine.js` | Fachada do Baileys (sendMessage, getNumberId, eventos qr/ready/disconnected) |
| `services/whatsappEngine/baileysAuthState.js` | Sessão do Baileys persistida no Firestore |
| `services/whatsappService.js` | Envio com `comTimeout` e retry |
| `middleware/timers.js` | Timers em segundo plano + renovação diária de carnê |
| `services/atendimentoService.js` | Caixa de entrada do WhatsApp — grava conversa, NUNCA responde |
| `services/carneService.js` | Carnê que acaba: diagnóstico e geração das próximas mensalidades |
| `services/tipoCobranca.js` | Única fonte dos tipos de cobrança e seus rótulos |
| `services/statusService.js` | `foraDoCiclo()` — quem decide se o status tira o cliente do ciclo |
| `database/funcoes-firebase.js` | Queries de clientes, histórico, logs |
| `routes/index.js` | Registro de todas as rotas |

## Arquivos que não existem mais (não recriar)
`middleware/Mensagem.js`, `middleware/comprovante.js`, `services/fluxoService.js`,
`stateManager.js`, `services/groqService.js`, pasta `fluxos/`, `services/FirestoreStore.js`,
`services/whatsappEngine/wwebjsEngine.js` (o whatsapp-web.js saiu do projeto).

## Regras invioláveis
1. NUNCA `db.collection('clientes').get()` sem `where` + `limit` — scan total
2. `dispararCobrancaReal(client, firebaseDb, data, tipo, clientesFiltrados, ADMINISTRADORES, forcar)`
   — `clientesFiltrados` null = busca no banco, array = lista já filtrada; `forcar` pula o "já cobrado hoje"
3. Campo `status` do cliente é string: `'pago'` | `'pendente'` | `'isento'` | `'promessa'` | `'bloqueado'` | `'cancelado'`
   — quem decide se o status tira o cliente do ciclo é `foraDoCiclo()`, nunca uma comparação solta com `'cancelado'`
4. Campo `telefones` é array; `telefone` (string) é legado — tratar os dois
5. Dashboard usa o campo `status` direto — não buscar histórico em listagens
6. Nunca commitar `.env`, credenciais ou dado pessoal real (telefone, CPF, login) — nos testes, só dado fictício
7. SEMPRE `comTimeout` em chamadas WhatsApp
8. Status e histórico de pagamento se atualizam juntos (`clientes/{id}` e `historico_pagamentos/{ciclo}`)
9. Datas de negócio em BRT (UTC-3)
10. Toda lista grande é paginada no servidor

## Escrita em sistema de terceiro
- **Carnê/mensalidade no SGP é escrita no financeiro.** `simular: true` é o padrão; só escreve quem
  passa `simular: false`. A geração automática nasce desligada. Nunca usar essa chamada para investigar.
- Integrações novas (SGP, Efí, rede, bloqueio, IA) **nascem desligadas** por flag no `.env`.

## Segurança (não desfazer sem pensar)
- `.dockerignore` nega credenciais, `.env`, histórico do git e `node_modules` — o `COPY . .` do
  Dockerfile levaria tudo isso para a imagem
- O JWT nunca é assinado com a senha do painel: `JWT_SECRET` ou 256 bits sorteados no primeiro boot
  (`middleware/auth.js`)
- `app.set('trust proxy')` é obrigatório atrás do Caddy, senão os rate limiters medem o IP do proxy
- Erro de servidor não vai cru para o cliente: `helpers/erroHttp.js` (`falhou(res, e, ctx)`)
- CORS: `localhost` só com `NODE_ENV` development/test

## O que não existe neste projeto
- Sem chatbot: o bot recebe mensagem só para gravar a conversa; quem responde é uma pessoa, no painel
- Sem menus automáticos, sem resposta automática
- Sem whatsapp-web.js, puppeteer ou Chrome embarcado

## Antes de abrir PR
`npm run lint` e `npm test` verdes. Fluxo de branch e commits: `CONTRIBUTING.md`.
