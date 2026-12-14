import semver from 'semver';

import { PackageNotFoundError, UnsupportedVersionPackageError } from './errors.js';
import {
  HIDDEN_PEER_DEPENDENCIES,
  IGNORED_DEPENDENCIES,
  isExternal,
} from './externals.js';
import { isValidNpmPackageName } from './parseRequest.js';
import type { PackageManifest, RegistryMetadata } from './types.js';

const WORKSPACE_PREFIX = 'workspace:';
const NPM_ALIAS_PREFIX = 'npm:';
const DIST_TAG_PATTERN = /^[a-z][a-z0-9._-]*$/i;
const TARBALL_PATTERN = /\.(tgz|tar\.gz|tar)$/i;

export type ParsedNpmAlias = {
  targetPackage: string;
  range: string;
};

/**
 * Parse a safe `npm:<pkg>@<range>` alias specifier (e.g. `npm:string-width@^4.2.0`).
 * Returns `null` if not an `npm:` alias or if invalid.
 */
export function parseNpmAlias(specifier: string): ParsedNpmAlias | null {
  if (!specifier.startsWith(NPM_ALIAS_PREFIX)) return null;
  const rest = specifier.slice(NPM_ALIAS_PREFIX.length);
  if (!rest) return null;

  // Handle scoped aliases like `npm:@scope/pkg@^1.0.0`
  const atIndex = rest.startsWith('@') ? rest.indexOf('@', 1) : rest.indexOf('@');
  const targetPackage = atIndex === -1 ? rest : rest.slice(0, atIndex);
  const range = atIndex === -1 ? 'latest' : rest.slice(atIndex + 1);

  if (!isValidNpmPackageName(targetPackage)) return null;
  if (!range || !isBaseVersionSpecifier(range)) return null;

  return { targetPackage, range };
}

function isBaseVersionSpecifier(version: string): boolean {
  if (semver.validRange(version) !== null) return true;
  return DIST_TAG_PATTERN.test(version) && !TARBALL_PATTERN.test(version);
}

/**
 * Validates that a dependency version specifier is a safe semver version/range,
 * dist-tag, workspace semver specifier, or safe `npm:` alias.
 * Rejects git URLs, HTTP tarballs, local `file:`/`link:` paths, etc.
 */
export function isValidVersionSpecifier(version: unknown): version is string {
  if (typeof version !== 'string' || version.length === 0) return false;
  const trimmed = version.trim();
  if (trimmed.length === 0) return false;

  if (semver.validRange(trimmed) !== null) return true;

  if (trimmed.startsWith(WORKSPACE_PREFIX)) {
    const range = trimmed.slice(WORKSPACE_PREFIX.length);
    return range === '^' || range === '~' || (range !== '' && semver.validRange(range) !== null);
  }

  if (trimmed.startsWith(NPM_ALIAS_PREFIX)) {
    return parseNpmAlias(trimmed) !== null;
  }

  return DIST_TAG_PATTERN.test(trimmed) && !TARBALL_PATTERN.test(trimmed);
}

export function normalizeWorkspaceRange(specifier: string): string {
  if (!specifier.startsWith(WORKSPACE_PREFIX)) return specifier;
  const rest = specifier.slice(WORKSPACE_PREFIX.length);
  if (rest === '*' || rest === '^' || rest === '~') return '*';
  return rest;
}

export type ResolvedVersion = {
  version: string;
  isLatest: boolean;
};

/**
 * Resolve a requested version, semver range, or dist-tag against npm registry metadata.
 */
export function findVersion(
  qualified: string,
  meta: RegistryMetadata,
  tag: string,
): ResolvedVersion {
  let version: string | null = null;
  const distTags = meta['dist-tags'] ?? {};
  const latestVersion = distTags.latest ?? null;
  const versions = meta.versions ?? {};

  if (semver.valid(tag) && versions[tag]) {
    version = tag;
  } else if (Object.prototype.hasOwnProperty.call(distTags, tag)) {
    version = distTags[tag] ?? null;
  } else {
    const normalized = normalizeWorkspaceRange(tag);
    version = semver.maxSatisfying(Object.keys(versions), normalized);
    if (!version && (normalized === '*' || normalized === '')) {
      version = latestVersion;
    }
  }

  if (!version || !versions[version]) {
    throw new PackageNotFoundError(`Version '${tag}' for package '${qualified}' not found`);
  }

  if (!semver.valid(version)) {
    throw new UnsupportedVersionPackageError(
      `Invalid version '${String(version)}' for package '${qualified}' (using '${tag}')`,
    );
  }

  return {
    version,
    isLatest: latestVersion === version,
  };
}

/**
 * Simplify a peerDependency semver range into a single clean range string
 * compatible with Snack Website's peer dependency prompts.
 */
function simplifyPeerRange(range: string): string {
  if (!semver.validRange(range)) {
    return range;
  }
  const branches = range
    .split('||')
    .map((b) => b.trim())
    .filter(Boolean);
  const lastBranch = branches[branches.length - 1];
  if (!lastBranch) return range;

  const trimmed = lastBranch.trim();
  const gtMatch = /^>=?\s*(\d+(?:\.\d+)?(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)$/.exec(trimmed);
  if (gtMatch?.[1]) {
    const coerced = semver.coerce(gtMatch[1]);
    return coerced ? `^${coerced.version}` : `^${gtMatch[1]}`;
  }
  return trimmed;
}

export type ResolvedPackageDependencies = {
  pkg: PackageManifest;
  /** External / peer dependencies returned to Snack clients. */
  dependencies: Record<string, string | null>;
  hash: string;
  latestHash: string | null;
};

/**
 * Validate dependency specifiers and compute Snack-compatible peer dependencies
 * and canonical cache hashes for the resolved package version.
 */
export function resolveDependencies(
  meta: RegistryMetadata,
  version: string,
  isLatest: boolean,
  deep?: string | null,
): ResolvedPackageDependencies {
  const rawPkg = meta.versions[version];
  if (!rawPkg) {
    throw new PackageNotFoundError(`Version '${version}' for package '${meta.name}' not found`);
  }

  // Shallow clone so callers can safely mutate/filter without polluting cached metadata
  const pkg: PackageManifest = {
    ...rawPkg,
    dependencies: rawPkg.dependencies ? { ...rawPkg.dependencies } : undefined,
    peerDependencies: rawPkg.peerDependencies ? { ...rawPkg.peerDependencies } : undefined,
    optionalDependencies: rawPkg.optionalDependencies
      ? { ...rawPkg.optionalDependencies }
      : undefined,
  };

  // Validate runtime dependency sections (devDependencies are never fetched or installed)
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const entries = pkg[section];
    if (!entries) continue;
    for (const [depName, depVersion] of Object.entries(entries)) {
      if (!isValidVersionSpecifier(depVersion)) {
        throw new UnsupportedVersionPackageError(
          `Snack Bundler does not support non-semver version references, found: "${depName}" = "${String(depVersion)}".`,
        );
      }
    }
  }

  const dependencies: Record<string, string | null> = {};

  if (pkg.peerDependencies) {
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      if (HIDDEN_PEER_DEPENDENCIES.has(name)) {
        delete pkg.peerDependencies[name];
      } else if (IGNORED_DEPENDENCIES.has(name)) {
        // Ignored
      } else if (name === 'react-native-vector-icons') {
        dependencies['@expo/vector-icons'] = null;
      } else {
        dependencies[name] = simplifyPeerRange(range);
      }
    }
  }

  // Promote known package externals from `dependencies` into peer dependencies
  if (pkg.dependencies) {
    for (const [name, range] of Object.entries(pkg.dependencies)) {
      if (isExternal(name) && !(name in dependencies) && !IGNORED_DEPENDENCIES.has(name)) {
        dependencies[name] = range;
      }
    }
  }

  const fullName = deep ? `${pkg.name}/${deep}` : pkg.name;
  const peerDependencies =
    fullName === pkg.name ? dependencies : { ...dependencies, [pkg.name]: version };

  const hash = `${fullName}@${version}`.replace(/\//g, '~');
  const latestHash = isLatest ? `${fullName}@latest`.replace(/\//g, '~') : null;

  return {
    pkg,
    dependencies: peerDependencies,
    hash,
    latestHash,
  };
}
