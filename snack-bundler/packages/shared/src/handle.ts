/**
 * Clean, standalone handle namespace for Snack Bundler.
 * Completely independent of Snackager's legacy `snackager-1/` prefix.
 */
export const BUNDLER_CACHE_VERSION = 1;

const PACKAGE_CACHE_VERSIONS: Record<string, number> = {};

export function getCachePrefix(packageName: string): string {
  for (const [pattern, pkgVersion] of Object.entries(PACKAGE_CACHE_VERSIONS)) {
    if (new RegExp(`^${pattern}$`).test(packageName)) {
      return `v${BUNDLER_CACHE_VERSION}-${pkgVersion}`;
    }
  }
  return `v${BUNDLER_CACHE_VERSION}`;
}

export function buildHandle(packageName: string, hash: string): string {
  return `snack-bundler-${getCachePrefix(packageName)}/${hash}`;
}
