# Turnia worker (BullMQ jobs + webhook/health HTTP server). Build context = repo root:
#   docker build -f apps/worker/Dockerfile -t turnia-worker .
# The same image runs the migration job (see docker-compose.prod.yml): `node node_modules/@turnia/db/dist/migrate.js`.
#
# Base: Debian slim (glibc), Node 22 (= .nvmrc / engines); pinned by exact version AND digest, bump both together.
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

FROM ${NODE_IMAGE} AS base
RUN npm install --global --no-fund --no-audit pnpm@12.30.1
WORKDIR /repo

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/worker/package.json apps/worker/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/pagos/package.json packages/pagos/package.json
COPY packages/whatsapp/package.json packages/whatsapp/package.json
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@turnia/worker..."

FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/worker apps/worker
COPY packages packages
RUN pnpm --filter "@turnia/worker..." run build
# Self-contained production tree: the worker plus production dependencies only (no dev deps, no tests).
RUN pnpm --filter @turnia/worker deploy --prod /out \
 && find /out/node_modules/.pnpm -maxdepth 5 -type d -path '*/@turnia/*/src' -prune -exec rm -rf {} + \
 && find /out -type f \( -name '*.map' -o -name '*.test.js' -o -name '*.test.d.ts' \) -delete

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    WORKER_HEALTH_PORT=3001
WORKDIR /app
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /out/dist ./dist
COPY --from=build --chown=node:node /out/node_modules ./node_modules
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.WORKER_HEALTH_PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
