# Decisões Técnicas — JME-BOT

Leia este arquivo antes de "melhorar" qualquer coisa listada aqui.
Cada decisão tem um motivo. Se quiser mudar, pergunte antes.

---

## Status do cliente como campo direto no documento

**Decisão**: campo `status` string no documento do cliente, atualizado em toda operação de baixa/reverter.
**Motivo**: dashboard e listagens precisam de O(n) leituras. Se status fosse calculado apenas pelo histórico de pagamentos, cada listagem faria O(3n) leituras (uma por cliente para buscar o histórico). Com 300 clientes isso é 900 leituras por request do painel.
**NÃO remover o campo `status` do documento.** Sempre atualizar junto com o histórico.

---

## Campo telefones como array

**Decisão**: campo `telefones` é array de strings. Campo `telefone` (string) é legado.
**Motivo**: clientes podem ter mais de um número. O array permite `array-contains` no Firestore sem scan.
**Clientes antigos** importados da planilha têm só `telefone` (string). Todas as buscas devem tratar os dois campos. Migration pendente — pendência registrada fora deste repositório.

---

## Firestore sem scan total

**Decisão**: toda query em `clientes` usa `where` + `limit`.
**Motivo**: scan completo da coleção com Railway → Firestore levava 3–8s por query. Com 5 scans em sequência numa única mensagem, o delay chegou a 9 minutos. Corrigido em 2026-04-10.
**Exceção documentada**: `buscarClientePorNome` usa `limit(500)` + range query por inicial. Ainda não é ideal — solução definitiva acompanhada fora deste repositório.

---

## dispararCobrancaReal sempre recebe ADMINISTRADORES

**Decisão**: 6º parâmetro de `dispararCobrancaReal` é `ADMINISTRADORES`.
**Motivo**: a função envia o relatório pós-cobrança (enviadas/falhas/não entregues) diretamente para os admins via WhatsApp. Sem esse parâmetro o relatório não chega.
**Assinatura**: `dispararCobrancaReal(client, firebaseDb, data, tipo, clientesFiltrados, ADMINISTRADORES)`
**Wrappers corretos**:
```js
// timers.js
(data, tipo, clientes) => dispararCobrancaReal(client, firebaseDb, data, tipo, clientes, ADMINISTRADORES)

// routes/index.js
dispararCobrancaReal: (d, t) => dispararCobrancaReal(client, firebaseDb, d, t, null, ADMINISTRADORES)
```

---

## RemoteAuth + Firebase Storage (não LocalAuth)

**Decisão**: usar RemoteAuth com FirestoreStore customizado — sessão zipada no Firebase Storage.
**Motivo**: LocalAuth salvava sessão em volume efêmero do Railway — cada deploy recriava o volume e exigia QR novamente. RemoteAuth persiste a sessão como `whatsapp_session/{sessionName}.zip` no Firebase Storage.
**Storage bucket**: `jmenet.appspot.com` (ou `FIREBASE_STORAGE_BUCKET` se definido)
**Intervalo de sync**: `backupSyncIntervalMs: 43200000` (12h)
**Pasta `.wwebjs_auth`**: é temporária — criada pelo RemoteAuth para extração do zip, não é a origem da verdade.
**Risco**: se o servidor reiniciar antes do próximo sync (12h), a sessão no Storage pode estar desatualizada.

---

## Timeout no WhatsApp messaging

**Decisão**: usar helper `comTimeout` em todas as chamadas da API do WhatsApp.
**Motivo**: chamadas como `sendMessage`, `getNumberId` e `isRegisteredUser` podem travar indefinidamente se o Chromium estiver com problemas. Timeout evita que o processo fique pendurado.
**Valores**: 30s para `sendMessage`, 15s para `getNumberId` e `isRegisteredUser`.
**NÃO remover os timeouts** — isso causaria travamentos em produção.

---

## Rotas modularizadas por funcionalidade

**Decisão**: dividir `routes/index.js` em 17 arquivos separados por funcionalidade.
**Motivo**: arquivo único com ~800 linhas é difícil de manter. Modularização facilita encontrar e editar rotas específicas.
**Arquivos**: admin.js, agendamentos.js, alertas.js, backup.js, boas-vindas.js, bot.js, cancelamentos.js, chamados.js, clientes.js, cobranca.js, dashboard.js, index.js, instalacoes-agendadas.js, instalacoes.js, logs.js, migracao.js, paginacao.js, relatorios.js.
**NÃO voltar para arquivo único** — mantenha a separação.

---

## Separação em dois repositórios (monorepo → repos independentes)

**Decisão**: separar o projeto em `jme-bot-backend` e `jme-bot-frontend`, cada um com seu próprio repositório na organização GitHub.

**Motivo**: Railway free tier por conta. Backend e frontend têm ciclos de deploy, dependências e configurações completamente independentes. Separar elimina risco de deploy cruzado e deixa cada repo com responsabilidade única.

**Backend** (este repo) → Railway. Precisa de processo persistente, Puppeteer/Chromium, timers em background.

**Frontend** (jme-bot-frontend) → Vercel. Build estático, CDN global, gratuito indefinidamente.

**Documentação**: fica no backend (`docs/`) por ser onde está a lógica de negócio. O `jme-bot-frontend` tem apenas um `CLAUDE.md` próprio na raiz.

---

## Frontend usa status_calculado da API (não recalcula localmente)

**Decisão**: Frontend usa sempre o campo `status_calculado` retornado pela API, sem recalcular localmente.

**Motivo**: Quando o filtro de mês passado é usado (`mes_ref=MM-YYYY`), o frontend não tem acesso ao `_historico` completo do cliente. Recalcular o status localmente com `calcularStatusHistorico` sem esse contexto resultava em status incorreto. A API já calcula o status corretamente baseado no histórico do mês selecionado e retorna `status_calculado`.

**Fluxo do filtro de mês**:
1. Frontend envia `mes_ref=MM-YYYY` na query
2. Backend busca `historico_pagamentos/{MM-YYYY}` de cada cliente
3. Backend retorna `status_calculado`: `'pago'` se registro pago/isento, `'inadimplente'` se sem registro, `'pendente'` se registro pendente
4. Frontend usa `status_calculado` diretamente — não recalcula

**NÃO recalcular status no frontend** — usar sempre `status_calculado` da API.

---

## ctx.client dinâmico em rotas

**Decisão**: usar `ctx.client` via getter em vez de desestruturação estática em `routes/bot.js`.
**Motivo**: o `client` é reatribuído a cada reconexão em `index.js`. Desestruturação captura o valor inicial (undefined ou antigo), causando erro ao acessar endpoints como `/api/whatsapp/desconectar`.
**Implementação**: `ctxRotas` tem `get client() { return client; }` e endpoints usam `ctx.client` diretamente.
**NÃO desestruturar `client`** — sempre acessar via `ctx.client`.

---

## Produção em VPS InterServer com Docker e Caddy (2026-08-06)

**Decisão**: mover o backend de Railway para uma VPS InterServer de 4 GB RAM, executando a imagem Docker `jme-bot` e um proxy Caddy.

**Motivo**: Puppeteer/Chromium torna o consumo de memória variável no Railway. A VPS tem custo mensal fixo e memória já contratada. O Docker reutiliza o `Dockerfile` do projeto, inclusive as dependências necessárias ao navegador.

**Operação**: a aplicação escuta apenas na rede interna na porta 3001. Caddy publica 80/443 e administra o certificado TLS. Os arquivos de infraestrutura versionáveis ficam em `deploy-vps/`; segredos ficam exclusivamente em `/opt/jme-back/.env`, com permissão `600` e montagem somente-leitura.

**Não iniciar uma segunda cópia do bot.** Timers e WhatsApp são stateful: duas instâncias causam mensagens duplicadas, concorrência e risco de sessão. Railway foi removido após a validação da VPS.

---

## URL `nip.io` temporária e CORS restrito (2026-08-06)

**Decisão**: usar `https://<ip-da-vps>.nip.io` temporariamente como URL pública da API e permitir no CORS o alias de produção `https://jme-pwa.vercel.app`.

**Motivo**: `nip.io` permite HTTPS válido sem comprar/configurar domínio durante a migração. A URL canônica da Vercel é estável; URLs de preview mudam a cada deploy e não devem ser liberadas globalmente.

**Consequência**: quando houver domínio próprio, atualizar Caddy, `ALLOWED_ORIGINS` e `VITE_API_URL` juntos, depois fazer redeploy do frontend. Não adicionar URL aleatória de preview para “resolver” erro de CORS.

---

## Reconexão WhatsApp sem race condition (2026-08-13)

**Decisão**: antes de criar um novo `Client` em `inicializarWhatsApp()`, sempre chamar `client.removeAllListeners()` + `client.destroy()` no client antigo (se existir), **nessa ordem**, e só depois `killZombieBrowser()`. Guard de reentrância (`reinitEmAndamento`) impede duas chamadas concorrentes de `inicializarWhatsApp()`.

**Motivo**: `killZombieBrowser()` mata (SIGKILL) todo processo Chromium indiscriminadamente. Se o client antigo ainda tivesse listener de `disconnected` ativo, o próprio SIGKILL disparava esse listener, que reinicializava em paralelo com a reinicialização já em andamento — dois (ou mais) `Client` concorrentes brigando pela mesma sessão RemoteAuth. Sintoma: eventos `qr` em pares (mesmo milissegundo) e desconexão logo após conectar. Causou uma queda real de produção em 2026-08-13 (cobrança de 16 clientes falhou 100%).

**NÃO remover o guard nem inverter a ordem** (destruir antes de matar processos) — incidente de 2026-08-13 registrado no histórico interno.

**Endpoint `/api/whatsapp/resetar-sessao`**: não chama mais `client.destroy()` diretamente — delega inteiramente pra `reiniciarWhatsApp()`, que já cuida da limpeza. Não duplicar essa lógica em outro lugar.

---

## QR bloqueado no proxy público (2026-08-06)

**Decisão**: responder 404 para `/qr` no Caddy de produção.

**Motivo**: QR público permite que terceiros vinculem um WhatsApp diferente ao bot. A disponibilidade do endpoint não compensa esse risco.

**Recuperação**: liberar o QR apenas de forma temporária, atrás de proteção forte (por exemplo, allowlist de IP ou Basic Auth), concluir o pareamento e restaurar o bloqueio.
