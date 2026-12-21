import { describe, expect, it } from 'bun:test';

import { UnsupportedVersionPackageError } from '../../../../shared/errors';
import { Package } from '../../../../shared/types';
import resolveDependencies from '../resolveDependencies';

// Manifests by version
const fixture: Record<string, Package> = {
  '1.0.0': { name: '<package>', version: '1.0.0' },
  '1.0.1': { name: '<package>', version: '1.0.1' },
  '1.1.0': {
    name: '<package>',
    version: '1.1.0',
    peerDependencies: { 'react-native-vector-icons': 'latest' },
  },
  '2.0.0': {
    name: '<package>',
    version: '2.0.0',
    dependencies: { 'react-native-windows': 'latest' },
  },
  '2.1.0': {
    name: '<package>',
    version: '2.1.0',
    peerDependencies: { 'react-native-windows': 'latest' },
  },
  '3.0.0': {
    name: '<package>',
    version: '3.0.0',
    peerDependencies: { '@babel/core': 'latest' },
  },
};

it('returns non-latest version', () => {
  expect(resolveDependencies(fixture['1.0.1'], false)).toMatchObject({
    pkg: fixture['1.0.1'],
    hash: '<package>@1.0.1',
    latestHash: null,
  });
});

it('returns latest version and deep module', () => {
  expect(resolveDependencies(fixture['1.0.0'], true, 'lib/some/module')).toMatchObject({
    pkg: fixture['1.0.0'],
    hash: '<package>~lib~some~module@1.0.0',
    dependencies: { '<package>': '1.0.0' },
    latestHash: '<package>~lib~some~module@latest',
  });
});

it.each([
  ['9.0.0', 'auth/web-extension', ['firebase', 'firebase/app']],
  ['13.5.1', 'compat/firestore', ['firebase', 'firebase/app', 'firebase/compat/app']],
  ['13.5.1', 'compat/app', ['firebase', 'firebase/app']],
  ['13.5.1', 'app', ['firebase']],
  ['13.5.1', 'package.json', ['firebase']],
  ['13.5.1', null, []],
  ['8.10.1', 'firestore', ['firebase']],
] as const)('resolves peers for firebase@%s subpath %s', (version, deep, peers) => {
  expect(resolveDependencies({ name: 'firebase', version }, false, deep).dependencies).toEqual(
    Object.fromEntries(peers.map((name) => [name, version])),
  );
});

it('adds `@expo/vector-icons` instead of `react-native-vector-icons` as peer dependency', () => {
  const result = resolveDependencies(fixture['1.1.0'], true);
  expect(result.dependencies).toHaveProperty('@expo/vector-icons');
  expect(result.dependencies).not.toHaveProperty('react-native-vector-icons');
});

it('ignores `react-native-windows` as dependency', () => {
  const result = resolveDependencies(fixture['2.0.0'], false);
  expect(result.dependencies).not.toHaveProperty('react-native-windows');
});

it('ignores `react-native-windows` as peer dependency', () => {
  const result = resolveDependencies(fixture['2.1.0'], false);
  expect(result.dependencies).not.toHaveProperty('react-native-windows');
});

it('hides `@babel/core` as peer dependency', () => {
  const result = resolveDependencies(fixture['3.0.0'], false);
  expect(result.dependencies).not.toHaveProperty('@babel/core');
  expect(result.pkg.peerDependencies).not.toHaveProperty('@babel/core');
});

it('answers another peer dependency through peerDependencyVersion', () => {
  const pkg = {
    name: '<package>',
    version: '1.0.0',
    peerDependencies: { 'react-native-svg': '12.x || 13.x', redux: '>4.0.0' },
  };
  expect(resolveDependencies(pkg, false).dependencies).toEqual({
    'react-native-svg': '13.x',
    redux: '^4.0.0',
  });
});

it('answers the dependencies Snack provides as peer dependencies, except ignored ones and those a peer dependency names', () => {
  const pkg = {
    name: '<package>',
    version: '1.0.0',
    peerDependencies: { react: '^18.0.0' },
    dependencies: { react: '18.2.0', 'react-native': '0.73.0', lodash: '^4.0.0', metro: '0.80.0' },
  };
  expect(resolveDependencies(pkg, false).dependencies).toEqual({
    react: '18.0.0',
    'react-native': '0.73.0',
  });
});

describe('version specifiers', () => {
  function resolveWithDependency(version: string, section = 'dependencies') {
    const pkg = { name: '<package>', version: '1.0.0', [section]: { dependency: version } };
    return () => resolveDependencies(pkg, true);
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

  it.each([[1], [['latest']]])('blocks %p, which is not a string', (version) => {
    expect(resolveWithDependency(version as never)).toThrow(UnsupportedVersionPackageError);
  });

  it('allows non-registry devDependencies while blocking workspace:* in runtime sections', () => {
    expect(resolveWithDependency('workspace:*', 'devDependencies')).not.toThrow();
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(resolveWithDependency('workspace:*', section)).toThrow(UnsupportedVersionPackageError);
    }
  });
});
