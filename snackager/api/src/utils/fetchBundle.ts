import path from 'node:path';
import process from 'node:process';

import { buildPackage } from './buildClient';
import {
  finishBuild,
  isBuildPending,
  startBuild,
  waitForBuild,
  type Build,
  type BuildOutcome,
} from './buildStatus';
import { createBundleKeys, type BundleKey } from './bundleKey';
import { nativeModules } from './nativeModules';
import { publishBundle } from './publishBundle';
import reportError from './reportError';
import { trackShutdownWork } from './shutdownWork';
import config from '../config';
import { isPackageError } from '../../../shared/errors';
import type { RedisClient } from '../external/redis';
import logger from '../../../shared/logger';
import { Package } from '../../../shared/types';

type Options = {
  pkg: Package;
  version: string;
  isLatest?: boolean;
  deep?: string | null;
  platforms: string[];
  rebuild: boolean;
  dependencies: { [key: string]: string | null };
  versionSnackager: boolean;
  sdkVersion?: string;
  // When to answer `pending` at the latest, in performance.now() milliseconds
  answerBy: number;
  redisClient: RedisClient;
};

type BundlePending = {
  name: string;
  version: string;
  pending: true;
};

type BundleResolved = {
  name: string;
  hash: string;
  handle: string;
  version: string;
  // TODO: fix possible `null` for dependency and replace this with `Package['dependencies']`
  dependencies: { [key: string]: string | null };
};

export type BundleResponse = BundlePending | BundleResolved;

// Hold a request for a package that is being built until its build ends, for at most this long. A
// longer build finishes in the background. The limit fits the load balancer's 60-second connection
// draining, so a stopping pod answers the requests it holds, and stays well below its 120-second
// timeout. snack-sdk's DependencyResolver asks again 5 seconds after each `pending`, so holding
// each request keeps an old client asking for about 27 minutes, past the Snackager builder's
// 280-second deadline.
export const answerWithinMs = 50_000;

// Evict the least recently used value when the set grows past capacity
export class RecentSet<T> {
  private readonly values = new Set<T>();

  constructor(private readonly capacity: number) {}

  // Move hits to the end so insertion order tracks recency
  has(value: T): boolean {
    if (!this.values.delete(value)) {
      return false;
    }
    this.values.add(value);
    return true;
  }

  add(value: T): void {
    this.values.delete(value);
    this.values.add(value);
    if (this.values.size > this.capacity) {
      this.values.delete(this.values.values().next().value as T);
    }
  }

  clear(): void {
    this.values.clear();
  }
}

// Remember only hits because a build can publish a missing marker at any time. This relies on
// S3 keeping current markers. Rebuilds overwrite them and cache busting changes versioned URLs.
export const confirmedMarkers = new RecentSet<string>(10_000);

export default async function fetchBundle(options: Options): Promise<BundleResponse> {
  const {
    pkg,
    version,
    isLatest = false,
    deep = null,
    platforms,
    rebuild,
    dependencies, // peerDependencies
    versionSnackager,
    sdkVersion,
    answerBy,
    redisClient,
  } = options;
  const fullName = `${pkg.name}${deep ? `/${deep}` : ''}`;
  const { shared, scoped } = createBundleKeys({
    name: pkg.name,
    deep,
    version,
    isLatest,
    versionSnackager,
    sdkVersion,
  });
  const statusKey = `snackager/buildStatus/${shared.handle}`;
  const logMetadata = { pkg, redisId: statusKey };

  const resolveWith = (key: BundleKey): BundleResolved => ({
    name: fullName,
    hash: key.hash,
    handle: key.handle,
    version: pkg.version,
    dependencies,
  });

  // Another request is building the package: wait for its build, then look again, so its files or
  // its cached failure answer this request
  async function waitForOtherBuild(): Promise<BundleResponse> {
    if (performance.now() < answerBy && (await waitForBuild(redisClient, statusKey, answerBy))) {
      return fetchBundle(options);
    }
    logger.info(logMetadata, 'bundling is still in progress');
    return { name: fullName, version, pending: true };
  }

  if (rebuild) {
    for (const platform of platforms) {
      logger.info({ ...logMetadata, platform }, `requested rebuild for platform: ${platform}`);
    }
  } else {
    for (const key of [shared, scoped]) {
      if (allMarkersConfirmed(platforms, key.handle)) {
        return resolveWith(key);
      }
    }
    // Check pending before S3 so a build finishing mid-probe is still observed, then serve any
    // bundle already published in S3 before waiting on a build for another SDK or platform set
    const pending = await isBuildPending(redisClient, statusKey);
    const unavailableShared = await findUnavailablePlatforms(platforms, shared.handle, logMetadata);
    if (!unavailableShared.length) {
      return resolveWith(shared);
    }
    const unavailableScoped = await findUnavailablePlatforms(platforms, scoped.handle, logMetadata);
    if (!unavailableScoped.length) {
      return resolveWith(scoped);
    }
    if (pending) {
      return waitForOtherBuild();
    }
  }

  logger.info({ ...logMetadata, platforms }, `package is not cached for ${platforms.join(', ')}`);

  const build = await startBuild(redisClient, {
    statusKey,
    failureHandle: scoped.handle,
    platforms,
    rebuild,
  });
  if (!build) {
    return waitForOtherBuild();
  }

  const building = trackShutdownWork(
    runBuildAsync(options, {
      build,
      fullName,
      shared,
      scoped,
      logMetadata,
    }),
  );
  await waitAtMost(building, Math.max(0, answerBy - performance.now()), (e) =>
    logger.error({ ...logMetadata, error: e }, 'could not record the build result'),
  );
  return { name: fullName, version: pkg.version, pending: true };
}

function markerUrl(handle: string, platform: string): string {
  return `https://s3-${config.s3.region}.amazonaws.com/${
    config.s3.bucket
  }/${encodeURIComponent(handle)}-${platform}/.done`;
}

function allMarkersConfirmed(platforms: string[], handle: string): boolean {
  return (
    !process.env.DEBUG_LOCAL_FILES &&
    platforms.every((platform) => confirmedMarkers.has(markerUrl(handle, platform)))
  );
}

async function findUnavailablePlatforms(
  platforms: string[],
  handle: string,
  logMetadata: object,
): Promise<string[]> {
  const unavailable: string[] = [];
  await Promise.all(
    platforms.map(async (platform) => {
      if (process.env.DEBUG_LOCAL_FILES) {
        const exists = await Bun.file(
          path.join(config.tmpdir, 'output', `${handle}-${platform}/.done`),
        ).exists();
        logger.info(
          { ...logMetadata, platform },
          exists
            ? `package is cached locally for platform: ${platform}`
            : `is not cached locally for platform: ${platform}`,
        );
        if (!exists) {
          unavailable.push(platform);
        }
        return;
      }

      const url = markerUrl(handle, platform);
      if (confirmedMarkers.has(url)) {
        return;
      }
      const status = await checkMarker(url, { ...logMetadata, platform });
      if (status === 200) {
        confirmedMarkers.add(url);
        return;
      }
      logger.info({ ...logMetadata, platform, status }, `is not cached for platform: ${platform}`);
      unavailable.push(platform);
    }),
  );
  return unavailable;
}

async function runBuildAsync(
  options: Options,
  context: {
    build: Build;
    fullName: string;
    shared: BundleKey;
    scoped: BundleKey;
    logMetadata: object;
  },
): Promise<void> {
  const {
    pkg,
    version,
    deep = null,
    platforms,
    dependencies,
    sdkVersion,
    versionSnackager,
    redisClient,
  } = options;
  const { build, fullName, shared, scoped, logMetadata } = context;
  const base = `${config.cloudfront.url}/${encodeURIComponent(shared.handle)}`;
  const scopedBase = `${config.cloudfront.url}/${encodeURIComponent(scoped.handle)}`;

  const started = performance.now();
  let failure: Error | undefined;
  try {
    const { files, sdkDependent } = await buildPackage({
      pkg,
      deep,
      externalDependencies: dependencies,
      base,
      scopedBase,
      platforms,
      nativeModules: await nativeModules(sdkVersion),
      versioned: versionSnackager,
    });
    const target = sdkDependent ? scoped : shared;
    await publishBundle(files, target.handle, target.latestHandle);
  } catch (e) {
    failure = e instanceof Error ? e : new Error(String(e));
    const isClientError = isPackageError(failure);
    const log = isClientError ? logger.warn.bind(logger) : logger.error.bind(logger);
    log({ ...logMetadata, error: e }, `unable to bundle, caching error: ${failure.message}`);
    if (!isClientError) {
      reportError(e, {
        action: 'build',
        package: `${fullName}@${version}`,
        platforms,
        extra: { handle: shared.handle, redisId: build.statusKey, sdkVersion },
      });
    }
  } finally {
    // Report a build as "other-error" when Redis fails, since requests for the package can then
    // wait until the build's claim expires
    let outcome: BuildOutcome = 'other-error';
    try {
      outcome = await finishBuild(redisClient, build, failure);
    } finally {
      logger.info(
        { ...logMetadata, outcome, durationMs: Math.round(performance.now() - started) },
        `done! cleaning up`,
      );
    }
  }
}

// Wait for work to settle or for the time to pass, whichever comes first. A failure before then
// rejects; a later one goes to onLateFailure, because the caller has already moved on.
export async function waitAtMost(
  work: Promise<void>,
  ms: number,
  onLateFailure: (e: unknown) => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise((resolve) => (timer = setTimeout(resolve, ms)));
  await Promise.race([work, elapsed]).finally(() => clearTimeout(timer));
  // Work that settled in time never calls this
  work.catch(onLateFailure);
}

// S3 returns 200 for a platform's empty `.done` marker and 403 when it's missing. Use GET so both
// Bun and Node can reuse the connection. Node closes it after HEAD. From the cluster, a check on
// Node took about 60 ms on an open connection and 140 ms on a new one. Retry timeouts, connection
// failures and 5xx responses because none tells us whether the platform's files are complete.
const markerTimeoutMs = 3000;
const markerAttempts = 3;

async function checkMarker(url: string, logMetadata: object): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    let reason: string;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(markerTimeoutMs) });
      // Read the body, empty or a short error document, so the connection can take the next check
      await response.arrayBuffer();
      if (response.status < 500) {
        return response.status;
      }
      reason = `HTTP ${response.status}`;
    } catch (e) {
      // Bun includes the connection error code in the TypeError message. Node puts it in the cause.
      if ((e as { name?: unknown }).name !== 'TimeoutError' && !(e instanceof TypeError)) {
        throw e;
      }
      const cause = e.cause as { code?: unknown; message?: unknown } | undefined;
      reason = [e.message, cause?.code ?? cause?.message].filter(Boolean).join(': ');
    }
    if (attempt === markerAttempts) {
      throw new Error(
        `S3 did not say whether ${url} exists after ${markerAttempts} attempts (last: ${reason}). S3 may be failing; the next request for the package asks again.`,
      );
    }
    logger.warn(
      { ...logMetadata, attempt, reason },
      `S3 marker check failed (${reason}); trying again`,
    );
  }
}
