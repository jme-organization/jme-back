FROM node:22-slim

# Antes de 04/09/2026 esta imagem instalava um Chrome inteiro e ~20 bibliotecas
# de sistema (libnss3, libatk, libgbm, libx11...) porque o whatsapp-web.js roda
# o WhatsApp Web dentro de um navegador embarcado via puppeteer. Isso custava
# 1,7 GB de imagem, ~700 MB de RAM e as 5 falhas HIGH da cadeia do extract-zip.
# O Baileys fala o protocolo direto por WebSocket: nao ha navegador, nao ha
# dependencia de sistema alem dos certificados.
# iputils-ping: o vigia da central (services/vigiaCentral.js) pinga o NAS por ICMP.
# O container roda como root e o Docker ja da NET_RAW por padrao: nao precisa de
# privilegio extra. Sem ICMP, o vigia aceita alvo TCP (VIGIA_CENTRAL_PORTA ou
# host:porta); com a central toda em TCP o controle tambem vira TCP (1.1.1.1:443).
RUN apt-get update && apt-get install -y \
    ca-certificates \
    iputils-ping \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3001

CMD ["node", "index.js"]
