ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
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


# --- Runtime - Use the same built files for both API runtimes
FROM base AS runtime
WORKDIR /app

# Git is not used in production
RUN ! command -v git

# Copy deployment-ready repository
COPY --from=deploy /app .

WORKDIR /app/snackager

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
# Compile the supervisor and sandboxed bundler at the path they run from, because a compiled
# program keeps `__dirname` from compile time and the supervisor finds the bundler through it
RUN scripts/compile-builder.sh

FROM runtime AS bun-api
ENV NODE_OPTIONS=""
# Send unhandled rejections to Raven's uncaughtException handler before the API exits
CMD ["bun", "--no-env-file", "--unhandled-rejections=throw", "build/index.js"]

# --- Production - Run Snackager in production
FROM runtime AS production
CMD ["node", "--max-old-space-size-percentage=80", "--async-stack-traces", "."]
