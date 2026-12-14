# syntax=docker/dockerfile:1
#
# Yomi — lean self-hosted Jikan v4-compatible API (Node + SQLite)
#
# The runtime image is bare Alpine plus the Node binary copied out of the
# official image: no npm, no corepack, no yarn. Node 24 carries node:sqlite
# built in, so the optional better-sqlite3 native addon is omitted entirely.
# ~120 MB instead of ~366 MB.
#
# The cache lives on a volume at /app/data so container restarts keep it.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --omit=optional --ignore-scripts

FROM alpine:3.22
LABEL org.opencontainers.image.title="yomi-api" \
      org.opencontainers.image.description="Self-hosted Jikan v4-compatible MyAnimeList API (Node + SQLite)" \
      org.opencontainers.image.source="https://github.com/oOflyeyesOo/yomi-api" \
      org.opencontainers.image.licenses="MIT"

# Node on musl needs these two shared libraries; nothing else is installed.
RUN apk add --no-cache libstdc++ libgcc \
 && addgroup -g 1000 node \
 && adduser -u 1000 -G node -s /sbin/nologin -D node

COPY --from=deps /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/data/cache.db
WORKDIR /app

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

# Only the data volume needs to be writable; app files stay root-owned.
RUN install -d -o node -g node /app/data
USER node

VOLUME ["/app/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
