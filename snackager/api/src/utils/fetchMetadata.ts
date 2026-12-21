import config from '../config';
import { PackageNotFoundError } from '../../../shared/errors';
import { RedisClient } from '../external/redis';
import logger from '../../../shared/logger';
import { Package, PackageSummary } from '../../../shared/types';

type Options = {
  scope?: string | null;
  id: string;
  bypassCache?: boolean;
  redisClient?: RedisClient;
};

// Keep a package's summary for an hour, so new versions and dist-tags appear, and a version's
// manifest for a week, since npm never changes a published version
const summarySeconds = 60 * 60;
const manifestSeconds = 7 * 24 * 60 * 60;

// Answer a package's dist-tags and version numbers. npm has no smaller document that lists them, so
// a cache miss reads the package's whole install metadata, about 10 MB of JSON for `firebase`, and
// Redis keeps the summary, about 100 times smaller.
export default async function fetchMetadata(
  qualified: string,
  { scope, id, bypassCache, redisClient }: Options,
): Promise<PackageSummary> {
  const key = `snackager/registrySummary/${encodedName(scope, id)}`;
  return cached(redisClient, key, bypassCache, summarySeconds, async () => {
    const meta = await fetchFromRegistry<{
      name: string;
      'dist-tags'?: Record<string, string>;
      versions?: Record<string, unknown>;
    }>(
      { name: qualified },
      packageUrl(scope, id),
      'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
    );
    return {
      name: meta.name,
      'dist-tags': meta['dist-tags'] ?? {},
      versions: Object.keys(meta.versions ?? {}),
    };
  });
}

// Answer one version's manifest, with only the fields Snackager reads, from npm's document for that
// version: a few KB, where the package's install metadata repeats every version's dependencies
export async function fetchManifest(
  qualified: string,
  version: string,
  { scope, id, bypassCache, redisClient }: Options,
): Promise<Package> {
  const key = `snackager/registryManifest/${encodedName(scope, id)}@${encodeURIComponent(version)}`;
  return cached(redisClient, key, bypassCache, manifestSeconds, async () => {
    const manifest = await fetchFromRegistry<Package & Record<string, unknown>>(
      { name: qualified, version },
      `${packageUrl(scope, id)}/${encodeURIComponent(version)}`,
      'application/json',
    );
    const { name, dependencies, devDependencies, peerDependencies, optionalDependencies } =
      manifest;
    return {
      name,
      version: manifest.version,
      ...(dependencies && { dependencies }),
      ...(devDependencies && { devDependencies }),
      ...(peerDependencies && { peerDependencies }),
      ...(optionalDependencies && { optionalDependencies }),
    };
  });
}

function encodedName(scope: string | null | undefined, id: string): string {
  return `${scope ? `@${encodeURIComponent(`${scope}/`)}` : ''}${encodeURIComponent(id)}`;
}

function packageUrl(scope: string | null | undefined, id: string): string {
  return `${config.registry}/${encodedName(scope, id)}`;
}

// Answer the value Redis holds for key, or compute it, store it for the given time, and answer it
async function cached<T>(
  redisClient: RedisClient | undefined,
  key: string,
  bypassCache: boolean | undefined,
  seconds: number,
  compute: () => Promise<T>,
): Promise<T> {
  if (redisClient && !bypassCache) {
    const value = await redisClient.get(key).catch(() => null);
    if (value) {
      return JSON.parse(value);
    }
  }
  const result = await compute();
  void redisClient?.set(key, JSON.stringify(result), 'EX', seconds).catch((e) => {
    logger.warn({ key, error: e }, 'failed to cache registry metadata in Redis');
  });
  return result;
}

// Fetch and parse a JSON document from the registry in one of the fetch slots. A 404 becomes a
// PackageNotFoundError; any other failure is logged and becomes an error naming what failed.
async function fetchFromRegistry<T>(
  pkg: { name: string; version?: string },
  url: string,
  accept: string,
): Promise<T> {
  const what = pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name;
  const logMetadata = { pkg };
  try {
    return await withFetchSlot(async () => {
      logger.info({ ...logMetadata, url }, `fetching metadata`);
      const response = await fetch(url, {
        headers: { Accept: accept },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        throw new PackageNotFoundError(`Package "${what}" not found in the registry`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The registry answered HTTP ${response.status} for ${url}`);
      }
      return (await response.json()) as T;
    });
  } catch (e) {
    logger.error({ ...logMetadata, url, e }, `error in fetching: ${String(e)}`);
    if (e instanceof PackageNotFoundError) {
      throw e;
    }
    throw new Error(`Failed to fetch "${what}" from the registry. Try again in a moment.`, {
      cause: e,
    });
  }
}

// Fetch at most this many documents from the registry at once and queue the rest: parsing a large
// package's install metadata takes tens of MiB, and 39 fetches at once ran a 300 MiB pod out of
// memory, where 13 fit. Answers from Redis take no slot.
const maxConcurrentFetches = 8;
let fetching = 0;
const waiting: (() => void)[] = [];

async function withFetchSlot<T>(work: () => Promise<T>): Promise<T> {
  if (fetching < maxConcurrentFetches) {
    fetching++;
  } else {
    // A finishing fetch hands its slot straight to the first waiter, so the count stays put
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      fetching--;
    }
  }
}
