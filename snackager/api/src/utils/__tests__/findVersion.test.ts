import { expect, it } from 'bun:test';

import { PackageNotFoundError } from '../../../../shared/errors';
import { PackageSummary } from '../../../../shared/types';
import findVersion from '../findVersion';

const metaFixture: PackageSummary = {
  name: '<package>',
  'dist-tags': {
    latest: '1.2.3',
    canary: '2.0.1',
    'doesnt-exists': '3.0.0',
    invalid: 'flutter',
  },
  versions: ['1.1.0', '1.2.0', '1.2.3', '2.0.0', '2.0.1'],
};

it('returns latest version for latest tag', () => {
  expect(findVersion(metaFixture.name, metaFixture, 'latest')).toMatchObject({
    version: metaFixture['dist-tags'].latest,
    isLatest: true,
  });
});

it('returns dist-tag version for custom tag', () => {
  expect(findVersion(metaFixture.name, metaFixture, 'canary')).toMatchObject({
    version: metaFixture['dist-tags'].canary,
    isLatest: false,
  });
});

it('returns dist-tag version for custom tag without existing version', () => {
  expect(findVersion(metaFixture.name, metaFixture, 'doesnt-exists')).toMatchObject({
    version: metaFixture['dist-tags']['doesnt-exists'],
    isLatest: false,
  });
});

it('returns prerelease version for wildcard tag', () => {
  expect(findVersion(metaFixture.name, metaFixture, '*')).toMatchObject({
    version: '2.0.1',
    isLatest: false,
  });
});

it('returns latest version for wildcard tag when no versions are defined', () => {
  const metaCopy = { ...metaFixture, versions: [] };
  expect(findVersion(metaCopy.name, metaCopy, '*')).toMatchObject({
    version: metaFixture['dist-tags'].latest,
    isLatest: true,
  });
});

it('returns version for exact semver tag', () => {
  expect(findVersion(metaFixture.name, metaFixture, '1.1.0')).toMatchObject({
    version: '1.1.0',
    isLatest: false,
  });
});

it('throws when dist-tag version is invalid', () => {
  expect(() => findVersion(metaFixture.name, metaFixture, 'invalid')).toThrow('Invalid version');
});

it.each(['flutter', '~3', '9.9.9'])('reports that %s is not found as a missing package', (tag) => {
  const find = () => findVersion(metaFixture.name, metaFixture, tag);
  expect(find).toThrow(PackageNotFoundError);
  expect(find).toThrow(`Version '${tag}' for package '<package>' not found`);
});

it('resolves "constructor" only when the registry defines it as a tag', () => {
  expect(() => findVersion(metaFixture.name, metaFixture, 'constructor')).toThrow('not found');
  const meta = {
    ...metaFixture,
    'dist-tags': { ...metaFixture['dist-tags'], constructor: '1.2.0' },
  };
  expect(findVersion(meta.name, meta, 'constructor')).toEqual({
    version: '1.2.0',
    isLatest: false,
  });
});

it('answers that no version is the latest when the package has no latest tag', () => {
  const meta: PackageSummary = { name: '<package>', 'dist-tags': {}, versions: ['1.0.0'] };
  expect(findVersion(meta.name, meta, '1.0.0')).toEqual({ version: '1.0.0', isLatest: false });
  expect(() => findVersion(meta.name, { ...meta, versions: [] }, '*')).toThrow(
    PackageNotFoundError,
  );
});
