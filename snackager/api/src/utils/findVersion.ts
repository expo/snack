import semver from 'semver';

import { PackageNotFoundError } from '../../../shared/errors';
import { PackageSummary } from '../../../shared/types';

type Version = {
  version: string;
  isLatest: boolean;
};

export default function findVersion(qualified: string, meta: PackageSummary, tag: string): Version {
  const latestVersion: string | null = meta['dist-tags'].latest ?? null;
  let version: string | null;
  if (semver.valid(tag)) {
    // already a valid version
    version = meta.versions.includes(tag) ? tag : null;
  } else if (Object.hasOwn(meta['dist-tags'], tag)) {
    // dist tag
    version = meta['dist-tags'][tag];
  } else {
    // semver range
    version = semver.maxSatisfying(meta.versions, tag);
    if (!version && tag === '*') {
      version = latestVersion;
    }
  }

  if (!version) {
    throw new PackageNotFoundError(`Version '${tag}' for package '${qualified}' not found`);
  }
  if (!semver.valid(version)) {
    throw new Error(
      `Invalid version '${String(version)}' for package '${qualified}' (using '${tag}')`,
    );
  }

  return {
    version,
    isLatest: latestVersion === version,
  };
}
