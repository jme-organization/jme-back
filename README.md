# JME-BOT — backend

Backend do sistema de operação da provedora de internet **JME.NET**: um bot de WhatsApp que
**envia** mensagens (cobrança, avisos, relatórios) e uma API REST que alimenta o painel admin
(repositório separado, React + Vite).

> O código é público **só para leitura**. Veja a [licença](LICENSE).

## O que faz

- **Cobrança pelo WhatsApp** — ciclo de lembrete, atraso, atraso final, limite e reconquista, com
  votação dos administradores antes de cada disparo e relatório depois
- **Clientes e contratos** — cadastro, status, histórico de pagamentos, promessas de pagamento e carnês
- **Atendimento** — caixa de entrada do WhatsApp (grava a conversa; quem responde é uma pessoa no
  painel), ocorrências com protocolo, agendamento de instalação e suporte
- **Rede** — leitura de sessões PPPoE e sinal das ONUs pelo SGP, vigia de queda da central
- **Integrações** — SGP (sistema de gestão do provedor), Efí (boleto/carnê), Firestore
- **Painel** — eventos em tempo real por SSE, login por usuário com papéis e permissões, auditoria

Não é chatbot: nada responde mensagem sozinho.

## Stack

- **Node.js 20+** e **Express 5**
- **@whiskeysockets/baileys** (WhatsApp por WebSocket; a sessão fica no Firestore)
- **Firebase Admin SDK** (Firestore)
- **JWT** para autenticação do painel, `express-rate-limit`, CORS restrito
- Testes com `node:test` + `supertest`, cobertura com `c8`, lint com ESLint
- Produção: Docker + Caddy numa VPS (arquivos em `deploy-vps/`, deploy em `.github/workflows/deploy.yml`)

## Rodando localmente

Pré-requisitos: Node.js 20 ou 22 e um projeto Firebase com Firestore (service account).

```bash
npm install
cp .env.example .env
# preencha no .env pelo menos: FIREBASE_CREDENTIALS_JSON, ADMIN_SENHA, ALLOWED_ORIGINS, ADMIN_PHONE
npm run dev        # ou: npm start
```

O `.env.example` lista todas as variáveis, com o que cada uma faz. As integrações (SGP, Efí, IA,
rede, bloqueio, cadastro próprio) **nascem desligadas** e só ligam com a flag e as credenciais delas.

Na primeira subida o WhatsApp pede pareamento por QR code. Para criar o primeiro usuário dono do
painel: `node scripts/criarDono.js --login <login> --nome "<nome>"` (a senha é pedida no terminal).

## Testes

```bash
npm run lint
npm test
npm run test:coverage   # piso de cobertura no CI
```

Os testes não falam com Firestore, WhatsApp nem SGP de verdade: usam dublês em memória. Todo dado
pessoal nos testes (telefone, CPF, login) é fictício.

## Estrutura

```text
index.js            entrada: Express, WhatsApp, watchdog de reconexão, timers
routes/             rotas REST (routes/index.js registra todas)
services/           regras de negócio (cobrança, carnê, SGP, Efí, rede, atendimento, cadastro...)
middleware/         auth (JWT), permissões, timers em segundo plano
database/           consultas ao Firestore
config/             Firebase, papéis e permissões
helpers/, shared/   utilitários
scripts/            scripts de manutenção (rodar com cuidado: alguns escrevem no banco)
test/               testes automatizados
docs/               API, arquitetura, decisões, requisitos, padrões
deploy-vps/         compose e Caddyfile de produção (modelo)
```

Documentação: comece por [docs/README.md](docs/README.md). Regras de código: [AGENTS.md](AGENTS.md).
Fluxo de contribuição: [CONTRIBUTING.md](CONTRIBUTING.md). Segurança: [docs/SECURITY.md](docs/SECURITY.md).

## Licença

Copyright (c) 2026 JME.NET. Todos os direitos reservados. Código público apenas para leitura —
ver [LICENSE](LICENSE).
