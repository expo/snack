ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

# --- Scoper - Prune the monorepo to snackager-builder's dependency graph
FROM node:${node_version}-alpine AS scoper
WORKDIR /app

COPY . .
RUN apk --no-cache add jq && \
  yarn global add turbo@$(jq --raw-output '.devDependencies.turbo' package.json) && \
  turbo prune --docker --scope=snackager-builder


# --- Development - Install dependencies and build workspace packages needed by the bundler
FROM node:${node_version}-alpine AS development
WORKDIR /app

COPY --from=scoper /app/out/json .
COPY --from=scoper /app/out/yarn.lock .
RUN yarn install --frozen-lockfile --ignore-scripts

COPY --from=scoper /app/out/full .
COPY snackager/shared ./snackager/shared
RUN yarn turbo build --filter "{./snackager/builder}^..."


# --- Compile - Build AOT supervisor and sandboxed bundler executables with Bun
FROM ${bun_image} AS compile
WORKDIR /app

COPY --from=development /app .
WORKDIR /app/snackager/builder
RUN scripts/compile-builder.sh


# --- Production - Ship only the compiled builder executables (no node_modules or API code)
FROM ${bun_image} AS production
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}
WORKDIR /app

# Git is not used in production
RUN ! command -v git

COPY --from=compile /app/snackager/builder/build/builder /app/snackager/build/builder

CMD ["/app/snackager/build/builder/snackager-supervisor"]
