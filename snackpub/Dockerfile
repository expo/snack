ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

# --- Scoper - Prune the monorepo to snackpub's dependency graph
FROM node:${node_version}-alpine AS scoper
WORKDIR /app

COPY . .
RUN apk --no-cache add jq && \
  yarn global add turbo@$(jq --raw-output '.devDependencies.turbo' package.json) && \
  turbo prune --docker --scope=snackpub && \
  jq '.workspaces.packages = ["snackpub"]' /app/out/json/package.json > /app/out/json/package.json.tmp && \
  mv /app/out/json/package.json.tmp /app/out/json/package.json && \
  rm -rf /app/out/json/packages /app/out/full/snackpub/src/__tests__


# --- Deploy - Install only production dependencies for snackpub
FROM node:${node_version}-alpine AS deploy
WORKDIR /app

COPY --from=scoper /app/out/json .
COPY --from=scoper /app/out/yarn.lock .
RUN yarn install --frozen-lockfile --production --ignore-scripts


# --- Production - Run Snackpub directly on Bun
FROM ${bun_image} AS production
WORKDIR /app

ENV NODE_ENV=production

ARG DEPLOY_ENVIRONMENT
ENV DEPLOY_ENVIRONMENT=${DEPLOY_ENVIRONMENT}

COPY --from=deploy /app/node_modules ./node_modules
COPY --from=scoper /app/out/full/snackpub/package.json ./snackpub/package.json
COPY --from=scoper /app/out/full/snackpub/src ./snackpub/src

WORKDIR /app/snackpub
CMD ["bun", "--no-env-file", "src/index.ts"]
