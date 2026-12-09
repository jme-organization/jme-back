# Deploy na VPS

Infraestrutura de produção do backend JME-BOT na VPS InterServer.

## Componentes

- `app`: imagem local `jme-bot:latest`, executa o backend na porta interna `3001`.
- `caddy`: proxy público nas portas `80` e `443`, com HTTPS automático.
- `Caddyfile`: bloqueia `/qr` publicamente por segurança.

## Layout na VPS

```text
/opt/jme-back/       # código usado para construir a imagem e .env (fora do Git)
/opt/jme-deploy/     # cópia deste diretório
```

O arquivo `/opt/jme-back/.env` precisa ter permissão `600`. Nunca copie esse arquivo para o Git ou para um chat/log.

## Operação

Executar na VPS, dentro de `/opt/jme-deploy`:

```bash
docker compose -f compose.yml up -d
docker compose -f compose.yml logs --tail=100 app
curl -sS https://<ip-da-vps>.nip.io/api/status
```

Após mudar código ou `Dockerfile`, reconstruir a imagem a partir do diretório do backend e recriar apenas a aplicação:

```bash
cd /opt/jme-back
docker build -t jme-bot:latest .
cd /opt/jme-deploy
docker compose -f compose.yml up -d --force-recreate app
```

## Regras de segurança

- Nunca executar duas instâncias do bot: timers e WhatsApp não podem rodar em paralelo.
- Mantenha `/qr` bloqueado. Em recuperação, libere-o só temporariamente com proteção por IP ou autenticação e bloqueie-o logo após parear.
- O endereço `nip.io` é temporário. Ao usar domínio próprio, alterar juntos `Caddyfile`, `ALLOWED_ORIGINS` e `VITE_API_URL`, então validar o frontend.
