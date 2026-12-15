import fetch from 'node-fetch';
import fs from 'node:fs';
import path from 'node:path';
import raven from 'raven';
import { UnsupportedSpecifierError } from 'smolpm';

import { buildPackage } from './buildClient';
import { finishBuild, isBuildPending, startBuild } from './buildStatus';
import { nativeModules } from './nativeModules';
import { publishBundle } from './publishBundle';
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
};

const client = createRedisClient();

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

export default async function fetchBundle({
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
}: Options): Promise<BundleResponse> {
  const fullName = `${pkg.name}${deep ? `/${deep}` : ''}`;
  const cachePrefix = getCachePrefix(fullName);
  const buildStatusRedisId =
    `snackager/buildStatus/${cachePrefix}/` +
    `${fullName}@${version}-${platforms.join(',')}`.replace(/\//g, '~');
  const latestCompletedVersionRedisId =
    `snackager/latestVersion/${cachePrefix}/` + fullName.replace(/\//g, '~');

  const handle = versionSnackager ? `snackager-${cachePrefix}/${hash}` : hash;
  const latestHandle =
    versionSnackager && latestHash ? `snackager-${cachePrefix}/${latestHash}` : latestHash;

  const logMetadata = { pkg, redisId: buildStatusRedisId };

  const peerDependencies =
    fullName === pkg.name ? dependencies : { ...dependencies, [pkg.name]: version };

  const unavailable: string[] = [];

  if (!rebuild && (await isBuildPending(client, buildStatusRedisId))) {
    logger.info(logMetadata, 'bundling is already in progress, waiting');
    return { name: fullName, version, pending: true };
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

        const response = await fetch(url, {
          method: 'HEAD',
          timeout: 10000,
        });
        if (response.status !== 200) {
          logger.info(
            { ...logMetadata, platform, status: response.status },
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
      dependencies: peerDependencies,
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
    logger.info(logMetadata, 'bundling is already in progress, waiting');
    return { name: fullName, version, pending: true };
  }

  let failure: Error | undefined;
  try {
    const files = await buildPackage({
      pkg,
      deep,
      externalDependencies: peerDependencies,
      base: `${config.cloudfront.url}/${encodeURIComponent(handle)}`,
      platforms: unavailable,
      nativeModules: await nativeModules(sdkVersion),
      versioned: versionSnackager,
    });
    await publishBundle(files, handle, latestHandle);
    if (latestHandle && !process.env.DEBUG_LOCAL_FILES) {
      client.set(latestCompletedVersionRedisId, version);
    }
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
    if (config.sentry && !isClientError) {
      raven.captureException(e);
    }
  } finally {
    await finishBuild(client, build, failure);
  }

  logger.info(logMetadata, `done! cleaning up`);
  return { name: fullName, version: pkg.version, pending: true };
}
