ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

# --- Scoper - Prune the monorepo to snackager-api's dependency graph
FROM node:${node_version}-alpine AS scoper
WORKDIR /app

COPY . .
RUN apk --no-cache add jq && \
  yarn global add turbo@$(jq --raw-output '.devDependencies.turbo' package.json) && \
  turbo prune --docker --scope=snackager-api && \
  jq '.workspaces.packages = ["snackager/api"]' /app/out/json/package.json > /app/out/json/package.json.tmp && \
  mv /app/out/json/package.json.tmp /app/out/json/package.json && \
  rm -rf /app/out/json/packages


# --- Deploy - Install only production dependencies for snackager-api
FROM node:${node_version}-alpine AS deploy
WORKDIR /app

COPY --from=scoper /app/out/json .
COPY --from=scoper /app/out/yarn.lock .
RUN yarn install --frozen-lockfile --production --ignore-scripts


# --- Production - Run Snackager API directly on Bun without builder binaries or bundler deps
FROM ${bun_image} AS production
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}
WORKDIR /app

# Git is not used in production
RUN ! command -v git

COPY --from=deploy /app/node_modules ./node_modules
COPY --from=scoper /app/out/full/snackager/api ./snackager/api
COPY snackager/shared ./snackager/shared

WORKDIR /app/snackager/api

# Send unhandled rejections to Sentry's uncaughtException handler before the API exits
CMD ["bun", "--no-env-file", "--unhandled-rejections=throw", "src/index.ts"]
