# syntax=docker/dockerfile:1
#
# Yomi — lean self-hosted Jikan v4-compatible API (Node + SQLite)
#
# The runtime image is bare Alpine plus the Node binary copied out of the
# official image: no npm, no corepack, no yarn. Node 24 carries node:sqlite
# built in, which is the only SQLite driver the app uses.
#
# The cache lives on a volume at /app/data so container restarts keep it.

# Base images are pinned to their multiarch index digests; the tag stays for
# readability and Dependabot updates.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY compat/domutils ./compat/domutils
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --omit=optional --ignore-scripts

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
LABEL org.opencontainers.image.title="Yomi" \
      org.opencontainers.image.description="Self-hosted Jikan v4-compatible MyAnimeList API (Node + SQLite)" \
      org.opencontainers.image.source="https://github.com/oOflyeyesOo/yomi" \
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

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/compat ./compat
COPY package.json ./
COPY src ./src
COPY public ./public

# Everything the runtime reads stays root-owned and read-only; only the data
# volume is writable by the runtime user (uid 1000). A Windows build context
# can carry group/world-writable modes, so normalize the copied trees:
# u=rwX,go=rX keeps directory traverse and any execute bits. node_modules
# comes from the Linux deps stage already at sane modes.
RUN chmod 0755 /app \
 && chmod -R u=rwX,go=rX /app/src /app/public /app/compat /app/package.json \
 && install -d -o node -g node -m 0700 /app/data
USER node

VOLUME ["/app/data"]
EXPOSE 3000

# Node runs as PID 1 in this image. It receives SIGTERM directly (the app
# drains connections for at most 10s; see src/server.js), but it does not
# reap orphaned children, so prefer `docker run --init`. That 10s drain equals
# Docker's default stop grace period, so use `--stop-timeout 15` when the full
# drain window may be needed.
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "src/server.js"]
