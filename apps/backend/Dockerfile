# ============================================================
# Webyne IronWatch Backend - Multi-stage Dockerfile
# Build from the repo root:  docker build -f apps/backend/Dockerfile .
# ============================================================
# Base images are pinned by digest (the tag is for people): a re-pushed tag cannot change what is
# built. Dependabot proposes new digests (.github/dependabot.yml). (IW-AUD-032)
ARG NODE_IMAGE=node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402

# NestJS 12 is ESM-only and is loaded through require(esm), which needs Node >= 22.12
FROM ${NODE_IMAGE} AS builder
WORKDIR /app

RUN apk add --no-cache libc6-compat openssl python3 make g++

# Install workspace dependencies first so this layer is cached across source edits.
# Every workspace manifest is copied because package-lock.json references all of them.
COPY package.json package-lock.json ./
COPY apps/backend/package.json ./apps/backend/
COPY apps/frontend/package.json ./apps/frontend/
COPY packages/shared/package.json ./packages/shared/
COPY packages/ui/package.json ./packages/ui/
RUN npm ci --no-audit --no-fund

COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY apps/backend ./apps/backend

WORKDIR /app/apps/backend
# The first-start seed is compiled too, so the runtime image needs no ts-node or TypeScript
RUN npx prisma generate && npm run build \
    && npx tsc prisma/seed.ts --outDir dist/prisma --module commonjs --target es2022 --esModuleInterop --skipLibCheck

# ============================================================
# Production dependencies of the backend only: no jest, TypeScript, ts-node, Nest CLI or the
# frontend's packages in the runtime image. The prisma CLI stays (migrations at start).
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl python3 make g++
COPY package.json package-lock.json ./
COPY apps/backend/package.json ./apps/backend/
COPY apps/frontend/package.json ./apps/frontend/
COPY packages/shared/package.json ./packages/shared/
COPY packages/ui/package.json ./packages/ui/
RUN npm ci --omit=dev --workspace=apps/backend --include-workspace-root=false --no-audit --no-fund
COPY apps/backend/prisma ./apps/backend/prisma
RUN cd apps/backend && npx prisma generate && mkdir -p node_modules

# ============================================================
FROM ${NODE_IMAGE} AS runner
WORKDIR /app

# ipmitool for IPMI, iputils for ICMP discovery, curl for the healthcheck
RUN apk add --no-cache ipmitool iputils openssl ca-certificates curl dumb-init

ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 --ingroup nodejs nestjs

# Keep the monorepo layout so hoisted packages in /app/node_modules resolve
COPY --from=builder --chown=nestjs:nodejs /app/package.json ./package.json
COPY --from=deps --chown=nestjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nestjs:nodejs /app/packages/shared ./packages/shared
COPY --from=builder --chown=nestjs:nodejs /app/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder --chown=nestjs:nodejs /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder --chown=nestjs:nodejs /app/apps/backend/prisma ./apps/backend/prisma
COPY --from=builder --chown=nestjs:nodejs /app/apps/backend/docker-entrypoint.sh ./apps/backend/docker-entrypoint.sh
# The DC agent script that servers download from IronWatch
COPY --from=builder --chown=nestjs:nodejs /app/apps/backend/agent ./apps/backend/agent
# Backend packages that npm placed under the workspace instead of the root (version conflicts)
COPY --from=deps --chown=nestjs:nodejs /app/apps/backend/node_modules ./apps/backend/node_modules

WORKDIR /app/apps/backend
RUN mkdir -p uploads logs recordings && chown -R nestjs:nodejs uploads logs recordings \
    && chmod +x docker-entrypoint.sh

USER nestjs

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD curl -fs http://localhost:4000/api/v1/health || exit 1

ENTRYPOINT ["/usr/bin/dumb-init", "--", "./docker-entrypoint.sh"]
CMD ["node", "dist/src/main.js"]
