import semver from 'semver';

import { UnsupportedVersionPackageError } from '../../../shared/errors';
import { isExternal } from '../../../shared/externals';
import { getFirebaseBundle } from '../../../shared/firebase';
import { Package } from '../../../shared/types';
import { isValidVersionSpecifier } from '../../../shared/versionSpecifier';

export { isValidVersionSpecifier };

// There are two special types of dependencies that should not be included in Snackager results.
// 1. "Ignored dependencies" - dependencies that are ok to include in the output, but should not be bundled.
// 2. "Hidden peer dependencies" - dependencies that should not be included in the output and the package definition, as including them would break things in the website
const IGNORED_DEPENDENCIES = ['react-native-windows', 'metro'];
const HIDDEN_PEER_DEPENDENCIES = [
  '@babel/core', // required for react-native-reanimated@2.8.0
  '@babel/runtime', // required for @shopify/flash-list@1.2.0
];

type ResolvedDependencies = {
  pkg: Package;
  // TODO: fix possible `null` for dependency and replace this with `Package['dependencies']`
  dependencies: { [key: string]: string | null };
  hash: string;
  latestHash: string | null;
};

export default function resolveDependencies(
  pkg: Package,
  isLatest: boolean,
  deep?: string | null,
): ResolvedDependencies {
  const { version } = pkg;
  const { peerDependencies = {} } = pkg;
  const dependencies: { [key: string]: string | null } = {};

  // Snack does not support custom package versions due to unexpected behavior
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(pkg[section] || {})) {
      if (!isValidVersionSpecifier(version)) {
        throw new UnsupportedVersionPackageError(
          `Snack does not support non-semver version references, found: "${name}" = "${version}".`,
        );
      }
    }
  }

  for (const name in peerDependencies) {
    if (HIDDEN_PEER_DEPENDENCIES.includes(name)) {
      delete peerDependencies[name];
    } else if (IGNORED_DEPENDENCIES.includes(name)) {
      // ignore
    } else if (name === 'react-native-vector-icons') {
      dependencies['@expo/vector-icons'] = null;
    } else {
      dependencies[name] = peerDependencyVersion(peerDependencies[name]);
    }
  }

  // When the package has dependencies that are known to be external
  // then consider these to be "peer" dependencies as well.
  const deps = pkg.dependencies;
  if (deps) {
    for (const name in deps) {
      if (isExternal(name) && !dependencies[name] && !IGNORED_DEPENDENCIES.includes(name)) {
        dependencies[name] = deps[name];
      }
    }
  }

  if (deep) {
    dependencies[pkg.name] = version;
    const firebase = getFirebaseBundle(pkg.name, version, deep);
    if (firebase) {
      for (const [request] of Object.values(firebase.externals)) {
        dependencies[request] = version;
      }
    }
  }

  const hash = `${pkg.name}${deep ? `/${deep}` : ''}@${version}`.replace(/\//g, '~');
  const latestHash = isLatest
    ? `${pkg.name}${deep ? `/${deep}` : ''}@latest`.replace(/\//g, '~')
    : null;

  return {
    pkg,
    dependencies,
    hash,
    latestHash,
  };
}

/**
 * Suggests a version for a missing peer and tells the bundler what to install when it needs
 * the peer's sources. A lone lower bound in the last alternative becomes a caret range,
 * so `>4.0.0` gives `^4.0.0`. Otherwise, pin the version named by the final operand if the
 * declaration accepts it, as in `^18.2.0`. Leave ranges such as `>=2 <4` or `13.x` to the resolver.
 */
export function peerDependencyVersion(range: string): string {
  const alternative = range.split('||').pop()!.trim().replace(/\s+/g, ' ');
  const normalized = semver.validRange(alternative);
  // Answer a dist-tag, such as `latest`, as itself
  if (normalized === null) {
    return range;
  }

  // Cap a lone lower bound because another dependent may require the same major. Semver
  // expands partial bounds before the cap, so ">4" starts at 5.0.0.
  const lowerBound = /^>=?(\S+)$/.exec(normalized);
  if (lowerBound) {
    return `^${lowerBound[1]}`;
  }

  // Keep the pin for SDKs that compare suggestions numerically. A version excluded by the
  // final alternative can still satisfy an earlier one.
  const lastToken = alternative.slice(alternative.lastIndexOf(' ') + 1);
  const operand = lastToken.replace(/^[=<>~^v]+/, '');
  const partial = /^(\d+)(?:\.(\d+))?$/.exec(operand);
  const version = partial ? `${partial[1]}.${partial[2] ?? '0'}.0` : operand;
  return semver.valid(version) && semver.satisfies(version, range) ? version : alternative;
}
