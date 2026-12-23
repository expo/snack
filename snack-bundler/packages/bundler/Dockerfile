# syntax=docker/dockerfile:1

# --- Build Stage ---
FROM node:22-alpine AS builder
WORKDIR /workspace

RUN npm install -g pnpm@12.26.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/bundler/package.json ./packages/bundler/
COPY packages/worker/package.json ./packages/worker/

RUN pnpm install --frozen-lockfile --filter @snack-bundler/shared --filter @snack-bundler/bundler

COPY packages/shared ./packages/shared
COPY packages/bundler ./packages/bundler

RUN pnpm --filter @snack-bundler/shared build && \
    pnpm --filter @snack-bundler/bundler build && \
    pnpm deploy --filter @snack-bundler/bundler --prod /deploy

# --- Hardened Runtime Stage (Zero package managers, zero git, non-root) ---
FROM node:22-alpine AS runtime
WORKDIR /app

# Security hardening: strip npm, npx, yarn, corepack, and verify none exist
RUN rm -rf \
    /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/corepack \
    /usr/local/bin/yarn \
    /usr/local/bin/yarnpkg \
    /opt/yarn* && \
    ! command -v npm && ! command -v yarn && ! command -v git

COPY --from=builder --chown=65532:65532 /deploy /app

ENV NODE_ENV=production
ENV PORT=8080

USER 65532:65532
EXPOSE 8080

CMD ["node", "--max-old-space-size=3072", "dist/server.js"]
