import { DurableObject } from 'cloudflare:workers';

import type {
  BundleResponse,
  ContainerBuildSpec,
  PackageManifest,
  Platform,
} from '@snack-bundler/shared';

import type { Env } from './env.js';

const PENDING_TTL_MS = 10 * 60 * 1000; // 10 min watchdog for stuck builds
const ERROR_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min negative cache (matches Snackager)
const INLINE_WAIT_MS = 3_500; // Wait briefly so fast esbuild bundles avoid a 5s client poll

type BuildState =
  | {
      status: 'pending';
      startedAt: number;
      expiresAt: number;
    }
  | {
      status: 'error';
      errorName: string;
      message: string;
      expiresAt: number;
    };

export type CoordinateRequest = {
  pkg: PackageManifest;
  fullName: string;
  version: string;
  deep: string | null;
  platforms: Platform[];
  dependencies: Record<string, string | null>;
  hash: string;
  handle: string;
  latestHandle: string | null;
  assetBaseUrl: string;
  sdkVersion?: string;
};

export type CoordinateResult =
  | { kind: 'ok'; body: BundleResponse }
  | { kind: 'error'; errorName: string; message: string };

/**
 * Single-flight build coordinator Durable Object (replaces Redis locking).
 *
 * Keyed deterministically by canonical build key (`handle`), guaranteeing that
 * concurrent duplicate requests trigger at most one container build while
 * returning `{ pending: true }` to callers.
 */
export class BuildCoordinator extends DurableObject<Env> {
  private inFlightPromise: Promise<CoordinateResult> | null = null;

  async coordinate(req: CoordinateRequest): Promise<CoordinateResult> {
    const now = Date.now();
    const state = await this.ctx.storage.get<BuildState>('state');

    if (state) {
      if (state.expiresAt <= now) {
        await this.ctx.storage.delete('state');
      } else if (state.status === 'pending') {
        return {
          kind: 'ok',
          body: { name: req.fullName, version: req.version, pending: true },
        };
      } else if (state.status === 'error') {
        return {
          kind: 'error',
          errorName: state.errorName,
          message: state.message,
        };
      }
    }

    // Re-check R2 for any platforms not yet built (prevents redundant builds after completion)
    const missingPlatforms = await this.findMissingPlatforms(req.handle, req.platforms);
    if (missingPlatforms.length === 0) {
      return {
        kind: 'ok',
        body: {
          name: req.fullName,
          hash: req.hash,
          handle: req.handle,
          version: req.version,
          dependencies: req.dependencies,
        },
      };
    }

    // Transition atomically to `pending` and schedule a watchdog alarm
    const pendingState: BuildState = {
      status: 'pending',
      startedAt: now,
      expiresAt: now + PENDING_TTL_MS,
    };
    await this.ctx.storage.put('state', pendingState);
    await this.ctx.storage.setAlarm(pendingState.expiresAt);

    const buildPromise = this.executeBuild(req, missingPlatforms);
    this.inFlightPromise = buildPromise;
    this.ctx.waitUntil(
      buildPromise.finally(() => {
        if (this.inFlightPromise === buildPromise) {
          this.inFlightPromise = null;
        }
      }),
    );

    // Fast-path optimization: wait briefly so quick (~500ms-2s) esbuild builds
    // return `BundleResolved` immediately without forcing a 5-second client poll.
    const raced = await Promise.race([
      buildPromise,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), INLINE_WAIT_MS)),
    ]);

    if (raced === 'timeout') {
      return {
        kind: 'ok',
        body: { name: req.fullName, version: req.version, pending: true },
      };
    }

    return raced;
  }

  override async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<BuildState>('state');
    if (state && state.expiresAt <= Date.now()) {
      await this.ctx.storage.delete('state');
    }
  }

  private async findMissingPlatforms(handle: string, platforms: Platform[]): Promise<Platform[]> {
    const checks = await Promise.all(
      platforms.map(async (platform) => {
        const marker = await this.env.BUNDLES_BUCKET.head(`${handle}-${platform}/.done`);
        return marker ? null : platform;
      }),
    );
    return checks.filter((p): p is Platform => p !== null);
  }

  private async executeBuild(
    req: CoordinateRequest,
    missingPlatforms: Platform[],
  ): Promise<CoordinateResult> {
    try {
      // Allocate a fresh, single-use ephemeral container microVM for this build
      const containerId = this.env.BUNDLER_CONTAINER.newUniqueId();
      const containerStub = this.env.BUNDLER_CONTAINER.get(containerId);

      const spec: ContainerBuildSpec = {
        pkg: req.pkg,
        version: req.version,
        deep: req.deep,
        platforms: missingPlatforms,
        externalDependencies: req.dependencies,
        handle: req.handle,
        assetBaseUrl: req.assetBaseUrl,
        sdkVersion: req.sdkVersion,
      };

      const result = await containerStub.runBundle(spec);

      if (!result.ok) {
        await this.cacheBuildError(result.errorName, result.message);
        return {
          kind: 'error',
          errorName: result.errorName,
          message: result.message,
        };
      }

      // Only the trusted BuildCoordinator commits `.done` and `@latest` redirect markers
      await Promise.all(
        result.platformsBuilt.map(async (platform) => {
          await this.env.BUNDLES_BUCKET.put(`${req.handle}-${platform}/.done`, '', {
            httpMetadata: {
              contentType: 'text/plain',
              cacheControl: 'public, max-age=31536000, immutable',
            },
            customMetadata: {
              version: req.version,
              files: JSON.stringify(result.files[platform] ?? []),
            },
          });

          if (req.latestHandle) {
            await this.env.BUNDLES_BUCKET.put(`${req.latestHandle}-${platform}/bundle.js`, '', {
              httpMetadata: {
                contentType: 'text/plain',
                cacheControl: 'no-cache',
              },
              customMetadata: {
                redirectTo: `${req.handle}-${platform}/bundle.js`,
              },
            });
          }
        }),
      );

      await this.ctx.storage.delete('state');
      await this.ctx.storage.deleteAlarm();

      return {
        kind: 'ok',
        body: {
          name: req.fullName,
          hash: req.hash,
          handle: req.handle,
          version: req.version,
          dependencies: req.dependencies,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.cacheBuildError('Error', message);
      return { kind: 'error', errorName: 'Error', message };
    }
  }

  private async cacheBuildError(errorName: string, message: string): Promise<void> {
    const expiresAt = Date.now() + ERROR_CACHE_TTL_MS;
    await this.ctx.storage.put('state', {
      status: 'error',
      errorName,
      message,
      expiresAt,
    } satisfies BuildState);
    await this.ctx.storage.setAlarm(expiresAt);
  }
}
