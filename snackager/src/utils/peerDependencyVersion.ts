import semver from 'semver';

/**
 * Suggests a version for a missing peer and tells the bundler what to install when it needs
 * the peer's sources. A lone lower bound in the last alternative becomes a caret range,
 * so `>4.0.0` gives `^4.0.0`. Otherwise, pin the version named by the final operand if the
 * declaration accepts it, as in `^18.2.0`. Leave ranges such as `>=2 <4` or `13.x` to the resolver.
 */
export default function peerDependencyVersion(range: string): string {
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
