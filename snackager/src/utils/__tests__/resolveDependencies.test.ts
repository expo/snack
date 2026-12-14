import { describe, expect, it } from 'bun:test';

import { UnsupportedVersionPackageError } from '../../errors';
import { Metadata } from '../../types';
import resolveDependencies from '../resolveDependencies';

const fixture: Metadata = {
  name: '<package>',
  'dist-tags': {
    latest: '1.0.0',
    'vector-icons': '1.1.0',
    'windows-dep': '2.0.0',
    'windows-peer': '2.1.0',
    'babel-peer': '3.0.0',
  },
  versions: {
    '1.0.0': { name: '<package>', version: '1.0.0', dist: {} as any },
    '1.0.1': { name: '<package>', version: '1.0.1', dist: {} as any },
    '1.1.0': {
      name: '<package>',
      version: '1.1.0',
      dist: {} as any,
      peerDependencies: { 'react-native-vector-icons': 'latest' },
    },
    '2.0.0': {
      name: '<package>',
      version: '2.0.0',
      dist: {} as any,
      dependencies: { 'react-native-windows': 'latest' },
    },
    '2.1.0': {
      name: '<package>',
      version: '2.1.0',
      dist: {} as any,
      peerDependencies: { 'react-native-windows': 'latest' },
    },
    '3.0.0': {
      name: '<package>',
      version: '3.0.0',
      dist: {} as any,
      peerDependencies: { '@babel/core': 'latest' },
    },
  },
};

it('returns non-latest version', () => {
  expect(resolveDependencies(fixture, '1.0.1', false)).toMatchObject({
    pkg: fixture.versions['1.0.1'],
    hash: '<package>@1.0.1',
    latestHash: null,
  });
});

it('returns latest version and deep module', () => {
  expect(resolveDependencies(fixture, '1.0.0', true, 'lib/some/module')).toMatchObject({
    pkg: fixture.versions['1.0.0'],
    hash: '<package>~lib~some~module@1.0.0',
    latestHash: '<package>~lib~some~module@latest',
  });
});

it('adds `@expo/vector-icons` instead of `react-native-vector-icons` as peer dependency', () => {
  const result = resolveDependencies(fixture, fixture['dist-tags']['vector-icons'], true);
  expect(result.dependencies).toHaveProperty('@expo/vector-icons');
  expect(result.dependencies).not.toHaveProperty('react-native-vector-icons');
});

it('ignores `react-native-windows` as dependency', () => {
  const result = resolveDependencies(fixture, fixture['dist-tags']['windows-dep'], false);
  expect(result.dependencies).not.toHaveProperty('react-native-windows');
});

it('ignores `react-native-windows` as peer dependency', () => {
  const result = resolveDependencies(fixture, fixture['dist-tags']['windows-peer'], false);
  expect(result.dependencies).not.toHaveProperty('react-native-windows');
});

it('hides `@babel/core` as peer dependency', () => {
  const result = resolveDependencies(fixture, fixture['dist-tags']['babel-peer'], false);
  expect(result.dependencies).not.toHaveProperty('@babel/core');
  expect(result.pkg.peerDependencies).not.toHaveProperty('@babel/core');
});

describe('version specifiers', () => {
  function resolveWithDependency(version: string, section = 'dependencies') {
    const meta: Metadata = {
      name: '<package>',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: '<package>',
          version: '1.0.0',
          dist: {} as any,
          [section]: { dependency: version },
        },
      },
    };
    return () => resolveDependencies(meta, '1.0.0', true);
  }

  it.each(['1.2.3', '^1.2.3', '~1.2', '1.x', '>=1 <2', '*', '', 'latest', 'next', 'canary-2024.1'])(
    'allows %p',
    (version) => {
      expect(resolveWithDependency(version)).not.toThrow();
    },
  );

  it.each([
    '.',
    '..',
    '...',
    '(x)',
    '1foo',
    'foo.tgz',
    'foo.tar.gz',
    'user/repo',
    'github:user/repo',
    'git+https://github.com/user/repo.git',
    'file:..',
    'link:../foo',
    'npm:foo@1.0.0',
    'https://example.com/foo.tgz',
    'workspace:',
    'workspace:*',
    'workspace:^',
    'workspace:~',
    'workspace:^1.2.3',
    'workspace:../foo',
    'workspace:packages/foo',
    'workspace:github:user/repo',
  ])('blocks %p', (version) => {
    expect(resolveWithDependency(version)).toThrow(UnsupportedVersionPackageError);
  });

  it('allows non-registry devDependencies while blocking workspace:* in runtime sections', () => {
    expect(resolveWithDependency('workspace:*', 'devDependencies')).not.toThrow();
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(resolveWithDependency('workspace:*', section)).toThrow(UnsupportedVersionPackageError);
    }
  });
});
