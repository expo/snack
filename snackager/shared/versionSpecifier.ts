import { validRange } from 'semver';

export function isValidVersionSpecifier(version: unknown): boolean {
  if (typeof version !== 'string') {
    return false;
  }
  // Allow valid semver versions or ranges, e.g. 1.2.3, ^1.2.3, >1, *
  if (validRange(version) !== null) {
    return true;
  }
  // Allow dist-tags, e.g. latest, next, canary-2024.1, but not local paths like `.` or `..`
  return DIST_TAG_PATTERN.test(version) && !TARBALL_PATTERN.test(version);
}

// smolpm rejects embedded newlines in otherwise valid comparator sets
export function normalizeVersionSpecifier(range: string): string {
  return range.trim().replace(/\s+/g, ' ');
}

/** A dist-tag must start with a letter, and only contain letters, digits, `.`, `_`, or `-` */
const DIST_TAG_PATTERN = /^[a-z][a-z0-9._-]*$/i;
/** Specifiers ending with a tarball extension are treated as tarball paths by npm and yarn */
const TARBALL_PATTERN = /\.(tgz|tar\.gz|tar)$/i;
