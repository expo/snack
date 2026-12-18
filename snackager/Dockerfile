ARG node_version
ARG bun_image=oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
FROM ${bun_image} AS bun

# --- Scoper - Remove unused workspaces for Snackager
FROM node:${node_version}-alpine as scoper
WORKDIR /app

# Copy repository
COPY . .
# Prune repository and remove unused workspaces
RUN apk --no-cache add jq && \
  yarn global add turbo@$(jq --raw-output '.devDependencies.turbo' package.json) && \
  turbo prune --docker --scope=snack-modules-packager


# --- Base - Prepare all environment variables for development/production
FROM node:${node_version}-alpine as base

# Enable Webpack 4 with newer Node versions
ENV NODE_OPTIONS --openssl-legacy-provider

# Prepare environment variables
ARG APP_VERSION
ENV APP_VERSION ${APP_VERSION}


# --- Development - Prepare Snackager for development
FROM base as development
WORKDIR /app

# Copy "package.json"-only repository
COPY --from=scoper /app/out/json .
COPY --from=scoper /app/out/yarn.lock .
# Install dependencies
RUN yarn install --frozen-lockfile --ignore-scripts

# Copy "scoped" repository
COPY --from=scoper /app/out/full .
# Build Snackager dependencies
RUN yarn turbo build --filter "{./snackager}^..."

# Setup Snackager for development
WORKDIR /app/snackager
CMD ["yarn", "start"]


# --- Deploy - Prepare Snackager for production
FROM base as deploy
WORKDIR /app

# Copy built repository
COPY --from=development /app .
# Ensure Snackager is build, has dependencies, and remove unnecessary dependencies from workspaces
RUN yarn turbo build --filter "{./snackager}..." && \
  yarn install --frozen-lockfile --production --ignore-scripts


# --- Compile - Build the Snackager builder's supervisor and sandboxed bundler ahead of time
FROM base AS compile
# Compile where the runtime image runs, because a compiled program keeps `__dirname` from compile
# time and the supervisor finds the bundler through it
WORKDIR /app
COPY --from=deploy /app .
WORKDIR /app/snackager
# Pin a canary, because no Bun release has `bun compile` yet
ARG bun_compiler_version=1.4.5-canary.20261216.1
ARG bun_compiler_sha512=4b724b6cfc0d4177646d8ee1a168952fcaf929536ce9ce7dfd9ea1c56dabf9c90b45d55937ba6fe50d4e91d802c53da766fce28b0a2f49ff978ed1b0822cd47d
RUN cd /tmp && \
  npm pack "@oven/bun-linux-x64-musl@$bun_compiler_version" && \
  echo "$bun_compiler_sha512  oven-bun-linux-x64-musl-$bun_compiler_version.tgz" | sha512sum -c - && \
  tar -xzf "oven-bun-linux-x64-musl-$bun_compiler_version.tgz" && \
  install -m 755 package/bin/bun /usr/local/bin/bun-compiler && \
  rm -rf package "oven-bun-linux-x64-musl-$bun_compiler_version.tgz"
RUN BUN_COMPILER=/usr/local/bin/bun-compiler scripts/compile-builder.sh


# --- Runtime - Use the same built files for both API runtimes
FROM base AS runtime
WORKDIR /app

# Git is not used in production
RUN ! command -v git

# Copy deployment-ready repository
COPY --from=deploy /app .

WORKDIR /app/snackager

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=compile /app/snackager/build/builder/snackager-supervisor /app/snackager/build/builder/snackager-bundler build/builder/

FROM runtime AS bun-api
ENV NODE_OPTIONS=""
CMD ["bun", "--no-env-file", "build/index.js"]

# --- Production - Run Snackager in production
FROM runtime AS production
CMD ["node", "--max-old-space-size-percentage=80", "--async-stack-traces", "."]
