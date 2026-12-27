# Snack Bundler

Standalone, zero-code-execution npm package bundler for the Expo Snack Runtime, built on **Cloudflare Workers + Durable Objects + R2 + Cloudflare Containers**.

## Architecture

```
Client / Snack SDK
   │  GET /bundle/<pkg>[@<version>]?platforms=ios,android,web
   ▼
Entry Worker (packages/worker/src/index.ts)
   ├─ Cache HIT  (R2 HEAD .done) ──► 200 { name, hash, handle, version, dependencies }
   └─ Cache MISS ──► BuildCoordinator DO (idFromName(handle:platforms))
                        │  Single-flight dedupe (replaces Redis) + 5m error cache + 10m alarm
                        ▼
                     BundlerContainer DO (newUniqueId(), destroyed in finally)
                        │  enableInternet: false
                        │  interceptOutboundHttp('npm-proxy.internal', NpmRegistryGateway)
                        │  interceptOutboundHttp('artifact-sink.internal', ArtifactUploadGateway)
                        ▼
                     Hardened MicroVM Container (packages/bundler)
                        • Zero secrets, read-only rootfs, no yarn / npm / git / webpack
                        • Custom in-memory npm resolver + tar-stream VFS (Map<string, Uint8Array>)
                        • Native esbuild + RN platform/exports/asset plugin + selective Hermes Flow & Worklets
                        • Streams artifacts to ArtifactUploadGateway -> R2 (BUNDLES_BUCKET)
```

### Security Invariants
- **No package managers:** `yarn`, `npm`, `npx`, `corepack`, and `git` are stripped from the container image. Lifecycle scripts, `.yarnrc`, and `.npmrc` are inert bytes in memory.
- **No Webpack or package-supplied plugins:** `esbuild` runs over a pure in-memory VFS (`VfsStore`) with zero host `fs` calls and blocks inline loader syntax (`!`). Selective Babel transforms (Hermes Flow stripping, Reanimated worklets, Expo Router `require.context`) run on raw strings with `babelrc: false, configFile: false`.
- **Tarball hardening:** `tar-stream` drops symlinks/hardlinks/devices, rejects `..`/absolute paths, enforces compressed/expanded/entry limits, and verifies npm `dist.integrity` (SHA-512) / `dist.shasum` (SHA-1).
- **Zero-secret, airgapped microVM:** Containers start with `enableInternet: false` and zero cloud/Sentry credentials, and are destroyed after every build. All network egress is mediated by `NpmRegistryGateway` (strict `registry.npmjs.org` + `api.expo.dev` allowlist with R2 tarball caching) and `ArtifactUploadGateway` (scoped to one build handle and allowed platform paths; cannot write `.done` or `@latest`).

## Endpoints

- `GET /bundle/<spec>?platforms=ios,android,web&sdkVersion=<ver>&bypassCache=true` — Resolve or trigger a build. Returns `{ pending: true }` while in progress, or `{ name, hash, handle, version, dependencies }` when ready.
- `GET /cdn/<handle>-<platform>/bundle.js` (and `/<handle>-<platform>/bundle.js`) — Serves immutable bundles and assets directly from R2 (`Cache-Control: public, max-age=31536000, immutable`) and returns `302` redirects for `@latest`.
- `GET /status` — Health check (`200 OK`).
- `GET /version` — Service version JSON.

## Development

```bash
cd snack-bundler
pnpm install

# Build & typecheck all packages
pnpm build
pnpm typecheck

# Run unit + security + runtime-compatibility + worker tests
pnpm test

# Run real npm React Native package e2e tests
pnpm test:e2e

# Bundle any npm package locally via CLI
pnpm bundle @react-navigation/stack@7.0.0-rc.15

# Run Cloudflare Worker locally (requires Docker for Container execution)
pnpm dev:worker
```

## Deploying to Cloudflare

1. Create the R2 buckets defined in `packages/worker/wrangler.jsonc`:
   ```bash
   pnpm --filter @snack-bundler/worker exec wrangler r2 bucket create snack-bundler-bundles
   pnpm --filter @snack-bundler/worker exec wrangler r2 bucket create snack-bundler-npm-cache
   ```
2. Deploy the Worker, Durable Objects, and Container image:
   ```bash
   pnpm --filter @snack-bundler/worker deploy
   ```
