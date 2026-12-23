import fetchBundle, { answerWithinMs, BundleResponse } from './fetchBundle';
import fetchMetadata, { fetchManifest } from './fetchMetadata';
import findVersion from './findVersion';
import type { BundleRequest } from './parseRequest';
import resolveDependencies from './resolveDependencies';
import {
  PackageNotFoundError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../shared/errors';
import { createRedisClient } from '../external/redis';
import logger from '../../../shared/logger';
import type { Package } from '../../../shared/types';

const redisClient = createRedisClient();

export default async function servePackage({
  qualified,
  scope,
  id,
  tag,
  deep,
  platforms,
  rebuild,
  bypassMetadataCache,
  versionSnackager,
  sdkVersion,
}: BundleRequest): Promise<BundleResponse> {
  // Start the clock when the request arrives, as the load balancer's timeout does
  const answerBy = performance.now() + answerWithinMs;
  const meta = await fetchMetadata(qualified, {
    scope,
    id,
    bypassCache: bypassMetadataCache,
    redisClient,
  });
  const { version, isLatest } = findVersion(qualified, meta, tag);
  const manifest = await fetchManifest(qualified, version, {
    scope,
    id,
    bypassCache: bypassMetadataCache,
    redisClient,
  });
  const { pkg, dependencies, hash, latestHash } = resolveDependencies(manifest, isLatest, deep);

  try {
    return await fetchBundle({
      pkg,
      version,
      deep,
      platforms,
      rebuild,
      dependencies,
      hash,
      latestHash,
      versionSnackager,
      sdkVersion,
      answerBy,
      redisClient,
    });
  } catch (e) {
    logServeError(pkg, e);
    throw e;
  }
}

function logServeError(pkg: Package, error: unknown): void {
  if (error instanceof PackageNotFoundError) {
    logger.warn({ pkg, error }, 'package not found in the registry');
    return;
  }
  if (error instanceof UnbundleablePackageError) {
    logger.warn({ pkg, error }, 'package cannot be bundled for the Snack runtime');
    return;
  }
  if (error instanceof UnsupportedVersionPackageError) {
    logger.warn({ pkg, error }, 'package has unsupported dependency version');
    return;
  }
  if (error instanceof PackageTooLargeError) {
    logger.warn({ pkg, error }, 'package exceeds the build output limit');
    return;
  }
  logger.error(
    { pkg, error },
    `unexpected error while serving package: ${error instanceof Error ? error.message : String(error)}`,
  );
}
