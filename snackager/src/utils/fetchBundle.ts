import fs from 'node:fs';
import path from 'node:path';
import { UnsupportedSpecifierError } from 'smolpm';

import RecentSet from './RecentSet';
import { buildPackage } from './buildClient';
import {
  finishBuild,
  isBuildPending,
  startBuild,
  waitForBuild,
  type BuildOutcome,
} from './buildStatus';
import { nativeModules } from './nativeModules';
import { publishBundle } from './publishBundle';
import reportError from './reportError';
import { waitAtMost } from './waitAtMost';
import getCachePrefix from '../cache-busting';
import config from '../config';
import { UnbundleablePackageError, UnsupportedVersionPackageError } from '../errors';
import { createRedisClient } from '../external/redis';
import logger from '../logger';
import { Package } from '../types';

type Options = {
  pkg: Package;
  version: string;
  deep?: string | null;
  platforms: string[];
  rebuild: boolean;
  dependencies: { [key: string]: string | null };
  hash: string;
  latestHash?: string | null;
  versionSnackager: boolean;
  sdkVersion?: string;
  // When to answer `pending` at the latest, in performance.now() milliseconds
  answerBy: number;
};

const client = createRedisClient();

// Remember only hits because a build can publish a missing marker at any time. This relies on
// S3 keeping current markers. Rebuilds overwrite them and cache busting changes versioned URLs.
export const confirmedMarkers = new RecentSet<string>(10_000);

// Hold a request for a package that is being built until its build ends, for at most this long. A
// longer build finishes in the background. The limit fits the load balancer's 60-second connection
// draining, so a stopping pod answers the requests it holds, and stays well below its 120-second
// timeout. snack-sdk's DependencyResolver asks again 5 seconds after each `pending`, so holding
// each request keeps an old client asking for about 27 minutes, past the Snackager builder's
// 280-second deadline.
export const answerWithinMs = 50_000;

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

export default async function fetchBundle(options: Options): Promise<BundleResponse> {
  const {
    pkg,
    version,
    deep = null,
    platforms,
    rebuild,
    dependencies, // peerDependencies
    hash,
    latestHash = null,
    versionSnackager,
    sdkVersion,
    answerBy,
  } = options;
  const fullName = `${pkg.name}${deep ? `/${deep}` : ''}`;
  const cachePrefix = getCachePrefix(fullName);
  const buildStatusRedisId =
    `snackager/buildStatus/${cachePrefix}/` +
    `${fullName}@${version}-${platforms.join(',')}`.replace(/\//g, '~');

  const handle = versionSnackager ? `snackager-${cachePrefix}/${hash}` : hash;
  const latestHandle =
    versionSnackager && latestHash ? `snackager-${cachePrefix}/${latestHash}` : latestHash;

  const logMetadata = { pkg, redisId: buildStatusRedisId };

  // Another request is building the package: wait for its build, then look again, so its files or
  // its cached failure answer this request
  async function waitForOtherBuild(): Promise<BundleResponse> {
    if (
      performance.now() < answerBy &&
      (await waitForBuild(client, buildStatusRedisId, answerBy))
    ) {
      return fetchBundle(options);
    }
    logger.info(logMetadata, 'bundling is still in progress');
    return { name: fullName, version, pending: true };
  }

  const unavailable: string[] = [];

  if (!rebuild && (await isBuildPending(client, buildStatusRedisId))) {
    return waitForOtherBuild();
  }

  await Promise.all(
    platforms.map(async (platform) => {
      if (rebuild) {
        logger.info({ ...logMetadata, platform }, `requested rebuild for platform: ${platform}`);

        unavailable.push(platform);
        return;
      }

      if (process.env.DEBUG_LOCAL_FILES) {
        if (
          await fs.promises
            .access(path.join(config.tmpdir, 'output', `${handle}-${platform}/.done`))
            .then(
              () => true,
              () => false,
            )
        ) {
          logger.info(
            { ...logMetadata, platform },
            `package is cached locally for platform: ${platform}`,
          );
        } else {
          logger.info(
            { ...logMetadata, platform },
            `is not cached locally for platform: ${platform}`,
          );
          unavailable.push(platform);
        }
      } else {
        const url = `https://s3-${config.s3.region}.amazonaws.com/${
          config.s3.bucket
        }/${encodeURIComponent(handle)}-${platform}/.done`;

        if (confirmedMarkers.has(url)) {
          return;
        }
        const status = await checkMarker(url, { ...logMetadata, platform });
        if (status === 200) {
          confirmedMarkers.add(url);
        } else {
          logger.info(
            { ...logMetadata, platform, status },
            `is not cached for platform: ${platform}`,
          );
          unavailable.push(platform);
        }
      }
    }),
  );

  if (!unavailable.length) {
    return {
      name: fullName,
      hash,
      handle,
      version: pkg.version,
      dependencies,
    };
  }

  logger.info(
    { ...logMetadata, unavailable },
    `package is not cached for ${unavailable.join(', ')}`,
  );

  const build = await startBuild(client, {
    statusKey: buildStatusRedisId,
    handle,
    sdkVersion,
    unavailable,
    rebuild,
  });
  if (!build) {
    return waitForOtherBuild();
  }

  const building = (async () => {
    const started = performance.now();
    let failure: Error | undefined;
    try {
      const files = await buildPackage({
        pkg,
        deep,
        externalDependencies: dependencies,
        base: `${config.cloudfront.url}/${encodeURIComponent(handle)}`,
        platforms: unavailable,
        nativeModules: await nativeModules(sdkVersion),
        versioned: versionSnackager,
      });
      await publishBundle(files, handle, latestHandle);
    } catch (e) {
      failure =
        e instanceof UnsupportedSpecifierError
          ? new UnsupportedVersionPackageError(e.message)
          : e instanceof Error
          ? e
          : new Error(String(e));
      const isClientError =
        failure instanceof UnbundleablePackageError ||
        failure instanceof UnsupportedVersionPackageError;
      const log = isClientError ? logger.warn.bind(logger) : logger.error.bind(logger);
      log({ ...logMetadata, error: e }, `unable to bundle, caching error: ${failure.message}`);
      if (!isClientError) {
        reportError(e, {
          action: 'build',
          package: `${fullName}@${version}`,
          platforms: unavailable,
          extra: { handle, redisId: buildStatusRedisId, sdkVersion },
        });
      }
    } finally {
      // Report a build as "other-error" when Redis fails, since requests for the package can then
      // wait until the build's claim expires
      let outcome: BuildOutcome = 'other-error';
      try {
        outcome = await finishBuild(client, build, failure);
      } finally {
        logger.info(
          { ...logMetadata, outcome, durationMs: Math.round(performance.now() - started) },
          `done! cleaning up`,
        );
      }
    }
  })();
  await waitAtMost(building, Math.max(0, answerBy - performance.now()), (e) =>
    logger.error({ ...logMetadata, error: e }, 'could not record the build result'),
  );
  return { name: fullName, version: pkg.version, pending: true };
}

// Ask S3 for a platform's empty `.done` marker and answer its HTTP status: 200 when the platform's
// files are complete, 403 when they are not. Ask with GET rather than HEAD, because Node's fetch closes
// the connection after a HEAD request and keeps it open after a GET, so later checks skip the TCP and
// TLS setup: from the cluster, a check takes about 60 ms on an open connection and 140 ms on a new one.
// A check occasionally stalls, fails to connect, or gets a 5xx from S3, which says nothing about the
// files, so give each attempt 3 seconds and ask again rather than fail the request or rebuild.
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
      // Node's fetch rejects with a TimeoutError when the signal fires, and with a TypeError whose
      // cause names the failure when the connection, DNS lookup or TLS handshake fails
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
