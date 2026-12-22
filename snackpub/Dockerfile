ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
ARG alpine_image=alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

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


# --- Compile - Build an AOT standalone executable with Bun
FROM ${bun_image} AS compile
WORKDIR /app

COPY --from=deploy /app/node_modules ./node_modules
COPY --from=scoper /app/out/full/snackpub/package.json ./snackpub/package.json
COPY --from=scoper /app/out/full/snackpub/tsconfig.json ./snackpub/tsconfig.json
COPY --from=scoper /app/out/full/snackpub/src ./snackpub/src

WORKDIR /app/snackpub
RUN bun compile src/index.ts --outfile /app/snackpub-bin


# --- Production - Ship only the compiled Snackpub binary on minimal Alpine
FROM ${alpine_image} AS production
WORKDIR /app

RUN apk --no-cache add libstdc++ libgcc ca-certificates

ENV NODE_ENV=production

ARG DEPLOY_ENVIRONMENT
ENV DEPLOY_ENVIRONMENT=${DEPLOY_ENVIRONMENT}

COPY --from=compile /app/snackpub-bin ./snackpub

CMD ["/app/snackpub"]
