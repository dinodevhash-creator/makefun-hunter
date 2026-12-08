# Multi-stage Dockerfile for 24/7 makefun-hunter Mission Control & Autonomous Agent
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY tests ./tests
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runner

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl tar \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY makefun-hunter.config.example.json ./

RUN mkdir -p /data/workspaces /data/.makefun-hunter /home/node/.makefun \
  && chown -R node:node /app /data /home/node/.makefun

USER node

ENV NODE_ENV=production \
    PORT=4310 \
    MAKEFUN_DASHBOARD_HOST=0.0.0.0 \
    MAKEFUN_KEYPAIR=/data/makefun-keypair.json \
    MAKEFUN_CREDENTIALS=/home/node/.makefun/credentials

VOLUME ["/data", "/home/node/.makefun"]
EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-4310}/healthz || exit 1

CMD ["node", "dist/src/cli.js", "dashboard"]
