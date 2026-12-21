ARG node_version
ARG bun_image=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

# --- Scoper - Remove unused workspaces for Snackager
FROM node:${node_version}-alpine AS scoper
WORKDIR /app

# Copy repository
COPY . .
# Prune repository and remove unused workspaces
RUN apk --no-cache add jq && \
  yarn global add turbo@$(jq --raw-output '.devDependencies.turbo' package.json) && \
  turbo prune --docker --scope=snack-modules-packager


# --- Base - Prepare build environment for workspace dependencies
FROM node:${node_version}-alpine AS base

# Prepare environment variables
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}


# --- Development - Prepare Snackager for development
FROM base AS development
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


# --- Compile - Build AOT supervisor and sandboxed bundler with dev type definitions
FROM ${bun_image} AS compile
WORKDIR /app
COPY --from=development /app .
WORKDIR /app/snackager
RUN scripts/compile-builder.sh


# --- Deploy - Prune devDependencies for production
FROM base AS deploy
WORKDIR /app

# Copy built repository
COPY --from=development /app .
# Remove unnecessary devDependencies from workspaces
RUN yarn install --frozen-lockfile --production --ignore-scripts


# --- Production - Run Snackager API and compiled builder on Bun
FROM ${bun_image} AS production
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}
WORKDIR /app

# Git is not used in production
RUN ! command -v git

# Copy deployment-ready repository and compiled builder executables
COPY --from=deploy /app .
COPY --from=compile /app/snackager/build/builder /app/snackager/build/builder

WORKDIR /app/snackager

# Send unhandled rejections to Sentry's uncaughtException handler before the API exits
CMD ["bun", "--no-env-file", "--unhandled-rejections=throw", "src/index.ts"]
