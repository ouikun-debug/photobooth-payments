FROM node:22.14-bookworm-slim AS builder

WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci

COPY web ./web
RUN npm run build:admin

FROM node:22.14-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=8080 \
    DATABASE_PATH=/app/data/photobooth.sqlite \
    MEDIA_DIR=/app/data/media

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src/server ./src/server
COPY --from=builder /build/dist/admin ./dist/admin

RUN mkdir -p /app/data/media && chown -R node:node /app

USER node
EXPOSE 8080

CMD ["node", "src/server/index.mjs"]
