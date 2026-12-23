import { InvalidRequestError } from './errors.js';
import { isCoreExternal } from './externals.js';
import { SUPPORTED_PLATFORMS } from './platforms.js';
import type { BundleRequest, Platform } from './types.js';

const SCOPED_PACKAGE_RE = /^(?:@([^/]+?)\/)?([^/]+?)$/;
const BLACKLISTED_NAMES = new Set(['node_modules', 'favicon.ico']);
const INVALID_CHARS_RE = /[~'!()*\\\s]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates an npm package name (supports both modern lowercase names and
 * legacy mixed-case packages published on npm, rejecting path traversal and
 * URL-unsafe characters). Pure JS — safe for Cloudflare Workers.
 */
export function isValidNpmPackageName(name: string): boolean {
  if (!name || name.length > 214) return false;
  if (name.startsWith('.') || name.startsWith('_')) return false;
  if (name.trim() !== name) return false;
  if (CONTROL_CHARS_RE.test(name)) return false;

  const match = SCOPED_PACKAGE_RE.exec(name);
  if (!match) return false;

  const scope = match[1];
  const pkg = match[2];
  if (!pkg) return false;

  if (scope !== undefined) {
    if (!scope || scope === '.' || scope === '..' || scope.startsWith('.')) return false;
    if (INVALID_CHARS_RE.test(scope) || encodeURIComponent(scope) !== scope) return false;
  }

  if (pkg === '.' || pkg === '..' || pkg.startsWith('.')) return false;
  if (BLACKLISTED_NAMES.has(pkg.toLowerCase())) return false;
  if (INVALID_CHARS_RE.test(pkg) || encodeURIComponent(pkg) !== pkg) return false;

  return true;
}

/**
 * Split a bare module specifier into package name and optional subpath.
 * e.g. `@scope/pkg/a/b` -> `{ packageName: '@scope/pkg', subpath: 'a/b' }`.
 */
export function splitPackageSpecifier(specifier: string): {
  packageName: string;
  subpath: string | null;
} {
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    const packageName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
    const subpath = parts.length > 2 ? parts.slice(2).join('/') : null;
    return { packageName, subpath };
  }
  const packageName = parts[0] ?? specifier;
  const subpath = parts.length > 1 ? parts.slice(1).join('/') : null;
  return { packageName, subpath };
}

/**
 * Parse a `/bundle/<spec>?<query>` path suffix (with `/bundle` stripped) into a
 * validated `BundleRequest`.
 *
 * Examples:
 *   `/@react-navigation/native@^6.0.0?platforms=ios,android`
 *   `/react-native-gesture-handler/DrawerLayout@1.6.0`
 *   `/lodash`
 */
export function parseRequest(rawPathAndQuery: string): BundleRequest {
  const qIndex = rawPathAndQuery.indexOf('?');
  const rawPath = qIndex === -1 ? rawPathAndQuery : rawPathAndQuery.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : rawPathAndQuery.slice(qIndex + 1);

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    throw new InvalidRequestError('Invalid percent-encoding in request path');
  }

  if (CONTROL_CHARS_RE.test(decodedPath)) {
    throw new InvalidRequestError('Request path contains invalid control characters');
  }

  const match = /^\/(?:@([^/?]+)\/)?([^@/?]+)(?:\/([^@]+?))?(?:@(.+?))?$/.exec(decodedPath);
  if (!match) {
    throw new InvalidRequestError('Failed to parse bundle request');
  }

  const scope = match[1] ?? null;
  const id = match[2];
  const deep = match[3] ?? null;
  const tag = match[4] || 'latest';

  if (!id) {
    throw new InvalidRequestError('Failed to determine the module name');
  }

  if (deep !== null) {
    const segments = deep.split(/[\\/]/);
    if (
      deep.includes('\\') ||
      segments.some((part) => part === '..' || part === '.' || part === '')
    ) {
      throw new InvalidRequestError('Package subpaths must remain inside the package directory.');
    }
  }

  const qualified = scope ? `@${scope}/${id}` : id;
  if (!isValidNpmPackageName(qualified)) {
    throw new InvalidRequestError(`Module '${qualified}' is not a valid package name`);
  }

  const deepQualified = deep ? `${qualified}/${deep}` : qualified;
  if (isCoreExternal(deepQualified)) {
    throw new InvalidRequestError(`Bundling core module '${deepQualified}' is prohibited`);
  }

  const params = new URLSearchParams(rawQuery);
  const platformParams = params.getAll('platforms');
  if (platformParams.length > 1) {
    throw new InvalidRequestError('Specify platforms once as a comma-separated list.');
  }

  let platforms: Platform[];
  const platformsRaw = platformParams[0];
  if (platformsRaw !== undefined) {
    const parsed = platformsRaw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (
      parsed.length === 0 ||
      parsed.some((p): p is Platform => !SUPPORTED_PLATFORMS.includes(p as Platform))
    ) {
      throw new InvalidRequestError('Supported platforms are ios, android, and web.');
    }
    platforms = Array.from(new Set(parsed)) as Platform[];
  } else {
    platforms = [...SUPPORTED_PLATFORMS];
  }

  const sdkVersionRaw = params.get('sdkVersion') ?? undefined;
  if (sdkVersionRaw !== undefined && !/^\d+\.\d+\.\d+$/.test(sdkVersionRaw)) {
    throw new InvalidRequestError(`Invalid sdkVersion '${sdkVersionRaw}'`);
  }

  return {
    qualified,
    scope,
    id,
    tag,
    deep,
    platforms,
    bypassMetadataCache: params.get('bypassCache') === 'true',
    sdkVersion: sdkVersionRaw,
  };
}
