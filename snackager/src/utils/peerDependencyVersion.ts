import semver from 'semver';

/**
 * Answers the version that Snack asks for a peer dependency: the one a Snack adds when the peer is
 * missing, and the one the bundler installs when it needs the peer's sources. It reads the last
 * alternative of the declared range and answers the version that alternative names last, when the
 * range accepts it, as in `^18.2.0`. Otherwise it answers the alternative itself, as in `>=2 <4`
 * or `13.x`, and resolving it picks a published version within it.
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
