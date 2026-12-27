import { createHash } from 'node:crypto';

import getCachePrefix from '../cache-busting';

export type BundleKey = {
  hash: string;
  handle: string;
  latestHandle: string | null;
};

export type BundleKeyPair = {
  shared: BundleKey;
  scoped: BundleKey;
};

type BundleKeyOptions = {
  name: string;
  deep?: string | null;
  version: string;
  isLatest?: boolean;
  versionSnackager: boolean;
  sdkVersion?: string;
};

type BundleIdentity = [string, string | null, 'shared' | 'sdk', string | null, string | null];

const MAX_LABEL_LENGTH = 48;

// Derive the SDK-independent ("shared") and SDK-scoped ("scoped") cache keys from one canonical
// input tuple so S3 handles, redirects, Redis locks, and failure entries cannot drift or alias
export function createBundleKeys({
  name,
  deep = null,
  version,
  isLatest = false,
  versionSnackager,
  sdkVersion,
}: BundleKeyOptions): BundleKeyPair {
  const fullName = deep ? `${name}/${deep}` : name;
  const cachePrefix = versionSnackager ? getCachePrefix(fullName) : null;
  const label = toLabel(fullName);
  return {
    shared: buildKey(
      label,
      [name, deep, 'shared', null, cachePrefix],
      version,
      isLatest,
      cachePrefix,
    ),
    scoped: buildKey(
      label,
      [name, deep, 'sdk', sdkVersion ?? null, cachePrefix],
      version,
      isLatest,
      cachePrefix,
    ),
  };
}

function buildKey(
  label: string,
  identity: BundleIdentity,
  version: string,
  isLatest: boolean,
  cachePrefix: string | null,
): BundleKey {
  // Take 132 bits (22 base64url characters) of SHA-256 over the canonical JSON tuple. Output uses
  // only URL- and filename-safe characters (no %, ~, /, or .) so deployed runtimes can fetch
  // `${url}/${handle}-${platform}/bundle.js` verbatim and extract the version after the last `@`.
  const digest = createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('base64url')
    .slice(0, 22);
  const stem = `${label}-${digest}`;
  const formatHandle = (tag: string): string =>
    cachePrefix ? `snackager-${cachePrefix}/${stem}@${tag}` : `${stem}@${tag}`;
  return {
    hash: `${stem}@${version}`,
    handle: formatHandle(version),
    latestHandle: isLatest ? formatHandle('latest') : null,
  };
}

// Sanitize the module specifier into a short readable prefix for logs and S3 keys; uniqueness
// comes solely from the digest
function toLabel(fullName: string): string {
  const label = fullName
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .slice(0, MAX_LABEL_LENGTH)
    .replace(/^-+|-+$/g, '');
  return label || 'pkg';
}
