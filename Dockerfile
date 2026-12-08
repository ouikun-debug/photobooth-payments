FROM node:22.14-bookworm-slim AS builder

WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci

COPY web ./web
RUN npm run build:admin

FROM node:22.14-bookworm-slim AS runtime

ARG BUILD_COMMIT=""

ENV NODE_ENV=production \
    PORT=8080 \
    BUILD_COMMIT=${BUILD_COMMIT} \
    DATABASE_PATH=/app/data/photobooth.sqlite \
    MEDIA_DIR=/app/data/media \
    RELEASES_DIR=/app/data/releases \
    BACKUPS_DIR=/app/data/backups

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src/server ./src/server
COPY scripts/install-from-domain.ps1 ./scripts/install-from-domain.ps1
COPY scripts/update-from-domain.ps1 ./scripts/update-from-domain.ps1
COPY scripts/ssh-from-domain.ps1 ./scripts/ssh-from-domain.ps1
COPY scripts/windows-bootstrap.ps1 ./scripts/windows-bootstrap.ps1
COPY --from=builder /build/dist/admin ./dist/admin

RUN mkdir -p /app/data/media /app/data/releases /app/data/backups && chown -R node:node /app

USER node
EXPOSE 8080

CMD ["node", "src/server/index.mjs"]
