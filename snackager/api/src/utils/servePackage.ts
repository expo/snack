import fetchBundle, { answerWithinMs, BundleResponse } from './fetchBundle';
import fetchMetadata, { fetchManifest } from './fetchMetadata';
import findVersion from './findVersion';
import type { BundleRequest } from './parseRequest';
import resolveDependencies from './resolveDependencies';
import {
  PackageNotFoundError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../shared/errors';
import { createRedisClient } from '../external/redis';
import logger from '../../../shared/logger';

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
    const result = await fetchBundle({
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
    });

    return result;
  } catch (e) {
    if (e instanceof PackageNotFoundError) {
      logger.warn({ pkg, error: e }, `package not found in the registry`);
    } else if (e instanceof UnbundleablePackageError) {
      logger.warn({ pkg, error: e }, `package cannot be bundled for the Snack runtime`);
    } else if (e instanceof UnsupportedVersionPackageError) {
      logger.warn({ pkg, error: e }, `package has unsupported dependency version`);
    } else {
      logger.error(
        { pkg, error: e },
        `unexpected error while serving package: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    throw e;
  }
}
