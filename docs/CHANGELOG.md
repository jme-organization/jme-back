# Changelog - JME-BOT

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.0.0/).

## [Unreleased]

### Added
- Auditoria completa de documentação — todas as docs reconciliadas com código real

---

## 2026-05-09

### Correções Críticas
- **Calendário de cobranças reestruturado**: 6 tipos agora (lembrete, atraso, atraso_final, limite, reconquista, reconquista_final)
- **Edge cases de meses com menos dias resolvidos**: `ultimoDiaMesHoje` calcula último dia real do mês
- **Data 30 corrigida**: disparos pós-vencimento usam `mesSeg/anoSeg` (mês seguinte)
- **getCicloCobranca dia 30**: quando `diaHoje <= 10` retorna mês anterior como ciclo de referência
- **ctx.client dinâmico**: getter adicionado ao `ctxRotas` para acessar client atualizado após reconexões
- **Rota /qr pública**: adicionada às rotas públicas do middleware de autenticação

### Changed
- **Mensagens de cobrança**: valor removido de todas as mensagens
- **Tipo limite adicionado**: mensagem de aviso antes da suspensão
- **reconquista e reconquista_final**: novo tom mais amigável e menos agressivo
- **FirestoreStore**: criação robusta de diretórios (sessionDir, Default, SharedStorage) antes do upload
- **cobrancaService.js**: `cicloRef` movido para antes do bloco if/else
- **Envio de chaves PIX**: substituído `setTimeout` por `await` com delay de 3s
- **Delay entre clientes**: aumentado de 2s para 5s para evitar bloqueio do WhatsApp
- **atraso_final e limite**: mensagens atualizadas para orientar quem já pagou a enviar comprovante

### Added
- **Endpoint /api/whatsapp/resetar-sessao**: deleta sessão do Firebase Storage e força novo QR
- **Parâmetro forcar em /api/cobrar/manual**: permite reenvio mesmo quando já cobrado hoje
- **Resposta jaDisparado**: incluído na resposta quando cobrança já foi disparada hoje

---

## 2026-04-30

### Correções Críticas
- **Variáveis undefined em adminService.js**: `mesAnt` e `anoAnt` declarados para cálculo correto de mês anterior no dia 30
- **Puppeteer args --single-process removido**: Arg estava bloqueando conexão WhatsApp
- **Rate limiting ERR_ERL_UNEXPECTED_X_FORWARDED_FOR**: Adicionado `validate: { xForwardedForHeader: false }` para Railway proxy
- **Auth middleware bloqueando rotas públicas**: Substituído `app.use('/api', requireAuth)` por middleware condicional

### Performance
- **N+1 query em cobrancaService.js**: Loop sequencial substituído por `Promise.all` (3 batches paralelos)
- **TTL em historico_conversa**: Job de cleanup adicionado em timers.js (90 dias)
- **buscarClientePorNome**: Campo `nome_normalizado` adicionado em create/update de clientes

### Segurança
- **Rate limiting**: `express-rate-limit` implementado (200 req/15min)
- **Autenticação JWT**: Endpoint `/api/auth/login` criado, middleware atualizado para aceitar API key ou JWT
- **Puppeteer memory optimization**: Args adicionados para reduzir consumo de RAM

### Infraestrutura
- **Timers precisos**: Substituído `setInterval` por `setTimeout` calculado para 08:00 BRT
- **FirestoreStore ENOENT**: Criação de diretório `SharedStorage` antes de upload

### Documentação
- Atualização de todos os arquivos em `docs/` com mudanças implementadas

---

## 2026-04-29

### Infraestrutura
- Separação de monorepo em dois repositórios independentes na organização GitHub
  - `jme-bot-backend` → Railway
  - `jme-bot-frontend` → Vercel (https://jme-pwa.vercel.app)
- Nova conta Railway — URL de produção mantida: https://jme-bot-backend-production.up.railway.app
- Sessão WhatsApp recuperada automaticamente do Firebase Storage (sem novo QR)
- Dockerfile do backend limpo (removidas referências ao frontend)

### Correções em validação (2026-04-29)
Correções no fluxo de cobrança — aguardando confirmação em produção.

- **Data errada na mensagem**: `cobrancaService.js` agora usa `cicloRef.mesRef/anoRef` em vez de `new Date()` para data de vencimento. Modo lista também calcula cicloRef.
- **Calendário vencimento 30**: `adminService.js` — disparos pós-vencimento usam `mesAnt/anoAnt` em vez de `mesHoje/anoHoje`.
- **N+1 Query**: `adminService.js` — loop sequencial substituído por `Promise.all` (2 batches paralelos, não 2N queries sequenciais).
- **getCicloCobranca centralizada**: `statusService.js` agora tem a função única. `adminService.js` importa de lá. Lembrete tratado como caso especial.
- **Timer com controle de overlap**: `timers.js` — flag `cobrancaRodando` impede execução sobreposta se ciclo anterior ultrapassar 2h.

---

## [1.1.0] - 2026-04-29

### Changed
- **RemoteAuth**: Sessão WhatsApp agora persiste no Firebase Storage (zip em `whatsapp_session/`)
- **backupSyncIntervalMs**: 12h (43200000ms)
- **Express**: Atualizado para 5.2.1
- **whatsapp-web.js**: 1.34.6
- **Dependências removidas**: pdf-parse, axios, body-parser, helmet, morgan, multer, node-cron, puppeteer, sharp, uuid
- **Dependências adicionadas**: archiver (zip RemoteAuth), fs-extra, unzipper

### Fixed
- Lock files entre deploys Railway (LocalAuth → RemoteAuth)
- Sessão não persistia entre deploys
- Arquivos obsoletos de fluxos e serviços removidos

---

## [1.0.0] - 2026-04-22

### Added
- Bot WhatsApp funcional via `whatsapp-web.js`
- Painel Admin React com Vite
- Integração Firestore
- SSE para atualizações em tempo real
- Sistema de cobrança automática (D-1, D+3, D+5, D+7, D+10)
- Agendamentos de instalação
- Promessas de pagamento
- Identificação de clientes por nome/CPF/telefone
- API REST completa
- Dashboard em tempo real
- QR Code para conexão WhatsApp
- ComTimeout helper (30s sendMessage, 15s getNumberId)
- 17 rotas modularizadas
- Mensagens de cobrança personalizadas por tipo
- Branding JMENET TELECOM nas mensagens
- Votação de cobranças via WhatsApp

### Changed
- Backend: Fly.io → Railway
- DATA_PATH: /data (Railway)
- CORS: suporte para `https://*.vercel.app`

### Infrastructure
- Dockerfile
- Railway deploy config
- .env.example
- .gitignore

---

## [0.x.x] - Versões anteriores

Versões anteriores documentadas no código fonte.

---

## 📖 Convenção de Versões

### MAJOR.MINOR.PATCH

- **MAJOR**: Mudanças incompatíveis na API
- **MINOR**: Novas funcionalidades compatíveis
- **PATCH**: Correções de bugs

---

**Última atualização**: 2026-05-09