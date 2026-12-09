# Deploy — jme-back

<!-- modelo: preencher e apagar esta linha -->

Publicado em: **<URL>**

| Item | Valor |
|---|---|
| Hospedagem | ... (plano) |
| Origem | branch `main`, deploy automático a cada merge |
| Build | ... |
| Start | ... |
| Health check | `GET /api/saude` |

## Fluxo

`feature/*` → PR para `develop` (CI) → `release/X.Y.Z` → PR para `main` (CI) → a hospedagem publica sozinha.

## Variáveis de ambiente

| Variável | Valor em produção |
|---|---|
| ... | ... (segredo: fica só no painel da hospedagem) |

## Limites do plano

- ...

## Como refazer do zero

1. ...

## Conferência feita na publicação

- `GET /api/saude` → 200

## Deploy automático

O workflow `.github/workflows/deploy.yml` publica na VPS a cada push na `main` (release mesclada) e também sob demanda (Actions > Deploy VPS > Run workflow).

1. Envia o código com `git archive HEAD` por SSH para `/opt/jme-back` (o `.env` da VPS fica fora do Git e nunca é tocado).
2. Marca a imagem atual como `jme-bot:rollback-anterior`, faz `docker build -t jme-bot:latest .` e recria só o serviço `app` em `/opt/jme-deploy`.
3. Teste de fumaça após 45s: container rodando, sem reinício e `GET /api/health` com 200.
4. Se a fumaça reprovar, restaura `rollback-anterior`, recria o `app` e o job termina em falha. Build que falha não derruba o bot em execução.

Execuções são enfileiradas (`concurrency` sem cancelamento) para nunca haver duas instâncias do bot.

Secrets do repositório: `VPS_SSH_KEY` (chave ed25519 só de deploy, comentário `github-actions-jme-back` no `authorized_keys` da VPS), `VPS_KNOWN_HOSTS`, `VPS_HOST`. Para rotacionar: gerar nova chave, trocar o secret e remover a linha antiga do `authorized_keys`.

Teste sem deployar: rodar o workflow com `dry_run=true` (só `ssh` + `docker ps`).

## Rollback manual

Na VPS (via SSH com a chave de operação):

```bash
docker tag jme-bot:rollback-anterior jme-bot:latest
cd /opt/jme-deploy && docker compose -f compose.yml up -d --force-recreate app
```

`rollback-anterior` guarda a imagem anterior ao último deploy; só existe uma versão de volta. Para voltar mais, rode o workflow a partir de uma tag/commit antigo.
