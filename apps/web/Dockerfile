# Turnia web (Next.js standalone). Build context = repo root:
#   docker build -f apps/web/Dockerfile -t turnia-web .
#
# Base: Debian slim (glibc), not Alpine: Next's SWC and optional native addons ship glibc builds first and
# musl is a recurring source of runtime surprises; the size difference is small. Node 22 = .nvmrc / engines.
# Pinned by exact version AND digest (the digest is the multi-arch index): bump both together.
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

FROM ${NODE_IMAGE} AS base
# Same pnpm as package.json "packageManager" (exact version).
RUN npm install --global --no-fund --no-audit pnpm@12.30.1
WORKDIR /repo

# --- deps: only manifests + lockfile + workspace settings, so this layer is cached until they change.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/pagos/package.json packages/pagos/package.json
COPY packages/whatsapp/package.json packages/whatsapp/package.json
# pnpm-workspace.yaml carries the supply-chain settings (minimumReleaseAge, blockExoticSubdeps, trustPolicy,
# allowBuilds); the lockfile is frozen. Only web and what it depends on are installed.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@turnia/web..."

# --- build: workspace packages (tsc) then `next build` (output: standalone).
FROM deps AS build
ENV NEXT_TELEMETRY_DISABLED=1
COPY tsconfig.base.json ./
COPY apps/web apps/web
COPY packages packages
RUN pnpm --filter "@turnia/web..." run build

# --- runtime: only the traced standalone server, static assets, and a non-root user.
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
# Browser source maps are off in Next production builds; drop any server-side maps and type files anyway.
RUN find . -type f \( -name '*.map' -o -name '*.d.ts' \) -delete
USER node
EXPOSE 3000
# Liveness only: /api/salud answers {"status":"ok"} with no data. Plain node, the slim image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/salud').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
