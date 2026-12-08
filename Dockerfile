
# Una imagen única para principal y administrador multicanal.
FROM node:20-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       chromium git ca-certificates fonts-liberation fonts-noto-color-emoji dumb-init \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production WA_EXECUTABLE_PATH=/usr/bin/chromium

# Instalar dependencias
COPY package.json package-lock.json ./

RUN npm ci --omit=dev

# Archivos de WhatsApp y Panambi Social
COPY app.js seguimiento-routes.js seguimiento-inmobiliario-routes.js manager.js panambi-social-fotos.js ./

RUN test -s /app/panambi-social-fotos.js \
    && node --check /app/seguimiento-inmobiliario-routes.js \
    && node --check /app/panambi-social-fotos.js \
    && node -e "require.resolve('./panambi-social-fotos')"

EXPOSE 3100 3200

ENTRYPOINT ["dumb-init", "--"]

CMD ["node", "app.js"]
