import { describe, expect, it } from 'vitest';

import {
  InvalidRequestError,
  PackageNotFoundError,
  UnsupportedVersionPackageError,
  buildHandle,
  collectAssetVariants,
  createPlatformExtensions,
  findVersion,
  isExternalImport,
  isValidNpmPackageName,
  isValidVersionSpecifier,
  parseNpmAlias,
  parseRequest,
  resolveDependencies,
  splitPackageSpecifier,
  type RegistryMetadata,
} from '../index.js';

describe('isValidNpmPackageName', () => {
  it('accepts valid scoped, unscoped, and legacy package names', () => {
    expect(isValidNpmPackageName('lodash')).toBe(true);
    expect(isValidNpmPackageName('@react-navigation/native')).toBe(true);
    expect(isValidNpmPackageName('react-native-gesture-handler')).toBe(true);
    expect(isValidNpmPackageName('JSONStream')).toBe(true);
  });

  it('rejects traversal, control chars, and invalid names', () => {
    expect(isValidNpmPackageName('')).toBe(false);
    expect(isValidNpmPackageName('..')).toBe(false);
    expect(isValidNpmPackageName('.hidden')).toBe(false);
    expect(isValidNpmPackageName('_private')).toBe(false);
    expect(isValidNpmPackageName('@../evil')).toBe(false);
    expect(isValidNpmPackageName('@scope/..')).toBe(false);
    expect(isValidNpmPackageName('pkg/sub')).toBe(false);
    expect(isValidNpmPackageName('node_modules')).toBe(false);
    expect(isValidNpmPackageName('foo\0bar')).toBe(false);
  });
});

describe('parseRequest', () => {
  it('parses scoped, unscoped, subpath, and query parameters', () => {
    expect(parseRequest('/@react-navigation/native@^6.0.0?platforms=ios,android')).toEqual({
      qualified: '@react-navigation/native',
      scope: 'react-navigation',
      id: 'native',
      deep: null,
      tag: '^6.0.0',
      platforms: ['ios', 'android'],
      bypassMetadataCache: false,
      sdkVersion: undefined,
    });

    expect(
      parseRequest('/react-native-gesture-handler/DrawerLayout@1.6.0?sdkVersion=58.0.0&bypassCache=true'),
    ).toEqual({
      qualified: 'react-native-gesture-handler',
      scope: null,
      id: 'react-native-gesture-handler',
      deep: 'DrawerLayout',
      tag: '1.6.0',
      platforms: ['ios', 'android', 'web'],
      bypassMetadataCache: true,
      sdkVersion: '58.0.0',
    });

    // Core package subpath is allowed (e.g. react-native-web/src/modules/normalizeColor)
    expect(parseRequest('/react-native-web/src/modules/normalizeColor@0.14.4').deep).toBe(
      'src/modules/normalizeColor',
    );
  });

  it('rejects core externals, path traversal, and invalid platforms', () => {
    expect(() => parseRequest('/react@19.0.0')).toThrow(InvalidRequestError);
    expect(() => parseRequest('/react-native@0.76.0')).toThrow(InvalidRequestError);
    expect(() => parseRequest('/lodash/../../etc/passwd@4.17.21')).toThrow(InvalidRequestError);
    expect(() => parseRequest('/lodash@4.17.21?platforms=windows')).toThrow(InvalidRequestError);
    expect(() => parseRequest('/lodash@4.17.21?platforms=ios&platforms=web')).toThrow(
      InvalidRequestError,
    );
    expect(() => parseRequest('/lodash@4.17.21?sdkVersion=../../evil')).toThrow(
      InvalidRequestError,
    );
  });
});

describe('version & dependency resolution', () => {
  it('validates semver, workspace, dist-tag, and npm alias specifiers only', () => {
    expect(isValidVersionSpecifier('^1.2.3')).toBe(true);
    expect(isValidVersionSpecifier('~2.0.0-rc.1')).toBe(true);
    expect(isValidVersionSpecifier('latest')).toBe(true);
    expect(isValidVersionSpecifier('workspace:^')).toBe(true);
    expect(isValidVersionSpecifier('npm:string-width@^4.2.0')).toBe(true);
    expect(parseNpmAlias('npm:@scope/pkg@^1.0.0')).toEqual({
      targetPackage: '@scope/pkg',
      range: '^1.0.0',
    });

    // Dangerous specifiers rejected
    expect(isValidVersionSpecifier('git+https://github.com/evil/pkg.git')).toBe(false);
    expect(isValidVersionSpecifier('https://evil.com/pkg.tgz')).toBe(false);
    expect(isValidVersionSpecifier('file:../local')).toBe(false);
    expect(isValidVersionSpecifier('./evil.tgz')).toBe(false);
    expect(isValidVersionSpecifier('evil.tar.gz')).toBe(false);
    expect(isValidVersionSpecifier('workspace:../other')).toBe(false);
    expect(isValidVersionSpecifier('npm:evil@file:../x')).toBe(false);
  });

  it('resolves versions and filters hidden/ignored peers & promotes package externals', () => {
    const meta: RegistryMetadata = {
      name: 'example-lib',
      'dist-tags': { latest: '2.1.0', next: '3.0.0-alpha.1' },
      versions: {
        '2.0.0': { name: 'example-lib', version: '2.0.0' },
        '2.1.0': {
          name: 'example-lib',
          version: '2.1.0',
          dependencies: {
            'react-native-svg': '^15.0.0',
            tslib: '^2.6.0',
          },
          peerDependencies: {
            '@babel/runtime': '^7.0.0',
            'react-native-windows': '*',
            'react-native-vector-icons': '>=9.0.0',
            react: '>=18.0.0',
          },
        },
        '3.0.0-alpha.1': { name: 'example-lib', version: '3.0.0-alpha.1' },
      },
    };

    expect(findVersion('example-lib', meta, '^2.0.0')).toEqual({
      version: '2.1.0',
      isLatest: true,
    });
    expect(findVersion('example-lib', meta, 'next')).toEqual({
      version: '3.0.0-alpha.1',
      isLatest: false,
    });
    expect(() => findVersion('example-lib', meta, '9.9.9')).toThrow(PackageNotFoundError);

    const resolved = resolveDependencies(meta, '2.1.0', true);
    expect(resolved.dependencies).toEqual({
      '@expo/vector-icons': null,
      react: '^18.0.0',
      'react-native-svg': '^15.0.0',
    });
    expect(resolved.hash).toBe('example-lib@2.1.0');
    expect(resolved.latestHash).toBe('example-lib@latest');
    expect(buildHandle('example-lib', resolved.hash)).toBe('snack-bundler-v1/example-lib@2.1.0');
  });

  it('rejects non-semver dependencies', () => {
    const meta: RegistryMetadata = {
      name: 'bad-lib',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'bad-lib',
          version: '1.0.0',
          dependencies: { evil: 'git+https://github.com/a/b.git' },
        },
      },
    };
    expect(() => resolveDependencies(meta, '1.0.0', true)).toThrow(
      UnsupportedVersionPackageError,
    );
  });
});

describe('externals, platforms, and assets', () => {
  it('detects core, package, peer, and regex externals', () => {
    const peers = new Set(['graphql']);
    expect(isExternalImport('react', peers)).toBe(true);
    expect(isExternalImport('react-native/Libraries/NativeComponent/ViewConfigIgnore', peers)).toBe(
      true,
    );
    expect(isExternalImport('react-native-gesture-handler/DrawerLayout', peers)).toBe(true);
    expect(isExternalImport('@expo/vector-icons/Ionicons', peers)).toBe(true);
    expect(isExternalImport('graphql', peers)).toBe(true);
    expect(isExternalImport('module://app', peers, { expoRouterPlugin: true })).toBe(true);
    expect(isExternalImport('lodash', peers)).toBe(false);
  });

  it('splits scoped and unscoped specifiers', () => {
    expect(splitPackageSpecifier('@scope/pkg/a/b')).toEqual({
      packageName: '@scope/pkg',
      subpath: 'a/b',
    });
    expect(splitPackageSpecifier('lodash/debounce')).toEqual({
      packageName: 'lodash',
      subpath: 'debounce',
    });
  });

  it('builds platform extension priority lists', () => {
    const ios = createPlatformExtensions('ios');
    expect(ios.indexOf('.ios.ts')).toBeLessThan(ios.indexOf('.native.ts'));
    expect(ios.indexOf('.native.ts')).toBeLessThan(ios.indexOf('.ts'));
    expect(createPlatformExtensions('web')).not.toContain('.native.js');
  });

  it('collects multi-scale platform assets by precedence', () => {
    const variants = collectAssetVariants(
      ['icon.png', 'icon.native.png', 'icon.ios.png', 'icon@2x.png', 'icon@3x.native.png'],
      { name: 'icon', type: 'png', platform: 'ios' },
    );
    expect(variants['@1x']?.name).toBe('icon.ios.png');
    expect(variants['@2x']?.name).toBe('icon@2x.png');
    expect(variants['@3x']?.name).toBe('icon@3x.native.png');
  });
});
