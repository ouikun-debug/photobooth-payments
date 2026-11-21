FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8080 \
    DATABASE_PATH=/app/data/photobooth.sqlite

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 8080

CMD ["node", "src/server.mjs"]
