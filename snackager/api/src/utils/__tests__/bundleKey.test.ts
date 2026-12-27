import { expect, it } from 'bun:test';

import getCachePrefix from '../../cache-busting';
import { createBundleKeys } from '../bundleKey';

it('produces disjoint keys for colliding package and deep-import spellings', () => {
  const specs = [
    { name: 'fixture', deep: 'lib/index' },
    { name: 'fixture', deep: 'lib~index' },
    { name: 'fixture', deep: 'lib/other' },
    { name: 'fixture', deep: null },
    { name: 'fixture~lib', deep: 'index' },
    { name: 'fixture~lib~index', deep: null },
    { name: '@a/b', deep: 'c' },
    { name: '@a/b~c', deep: null },
    { name: '@a~b/c', deep: null },
    { name: '@a/b', deep: null },
  ];

  const seenHandles = new Set<string>();
  const seenRuntimeCacheHandles = new Set<string>();
  for (const versionSnackager of [true, false]) {
    for (const spec of specs) {
      const { shared, scoped } = createBundleKeys({
        ...spec,
        version: '1.0.0',
        isLatest: true,
        versionSnackager,
        sdkVersion: '58.0.0',
      });
      for (const key of [shared, scoped]) {
        expect(seenHandles.has(key.handle)).toBe(false);
        seenHandles.add(key.handle);
        // The deployed Snack runtime maps `/` to `~` when naming local cache files
        const runtimeCacheHandle = key.handle.replace(/\//g, '~');
        expect(seenRuntimeCacheHandles.has(runtimeCacheHandle)).toBe(false);
        seenRuntimeCacheHandles.add(runtimeCacheHandle);
      }
      expect(shared.latestHandle).not.toBe(scoped.latestHandle);
    }
  }
});

it('shares one shared key across SDK versions while separating scoped keys per SDK', () => {
  const sdkVersions = [undefined, '49.0.0', '54.0.0', '58.0.0', 'UNVERSIONED'];
  const keys = sdkVersions.map((sdkVersion) =>
    createBundleKeys({
      name: 'fixture',
      deep: 'lib/index',
      version: '1.0.0',
      isLatest: true,
      versionSnackager: true,
      sdkVersion,
    }),
  );

  expect(new Set(keys.map(({ shared }) => shared.handle)).size).toBe(1);
  expect(new Set(keys.map(({ scoped }) => scoped.handle)).size).toBe(sdkVersions.length);
  expect(new Set(keys.map(({ scoped }) => scoped.latestHandle)).size).toBe(sdkVersions.length);
  // Even without an sdkVersion, scoped stays disjoint from shared
  expect(keys[0].scoped.handle).not.toBe(keys[0].shared.handle);
});

it('formats handles that stay URL-safe, bounded, version-prefixed, and parseable after @', () => {
  const longDeep = 'segment/'.repeat(40) + 'index~file';
  const prefix = getCachePrefix('firebase/compat/firestore');
  const versioned = createBundleKeys({
    name: 'firebase',
    deep: 'compat/firestore',
    version: '13.5.1',
    isLatest: true,
    versionSnackager: true,
    sdkVersion: '58.0.0',
  });
  const unversioned = createBundleKeys({
    name: '@scope/fixture',
    deep: longDeep,
    version: '2.0.0-beta.1',
    isLatest: false,
    versionSnackager: false,
  });
  const symbolic = createBundleKeys({
    name: '---',
    version: '1.0.0',
    versionSnackager: false,
  });

  expect(versioned.shared.handle.startsWith(`snackager-${prefix}/firebase-compat-firestore-`)).toBe(
    true,
  );
  expect(versioned.shared.latestHandle).toBe(
    versioned.shared.handle.replace(/@13\.5\.1$/, '@latest'),
  );
  expect(unversioned.shared.latestHandle).toBeNull();
  expect(symbolic.shared.handle).toMatch(/^pkg-[A-Za-z0-9_-]{22}@1\.0\.0$/);

  for (const [key, version] of [
    [versioned.shared, '13.5.1'],
    [versioned.scoped, '13.5.1'],
    [unversioned.shared, '2.0.0-beta.1'],
    [unversioned.scoped, '2.0.0-beta.1'],
    [symbolic.shared, '1.0.0'],
  ] as const) {
    // Snack runtime fetches `${url}/${handle}-${Platform.OS}/bundle.js` without percent-encoding
    expect(key.handle).toMatch(/^(?:snackager-[0-9-]+\/)?[A-Za-z0-9_-]+@[^/@~%?#]+$/);
    // snack-sdk and MonacoEditor extract the resolved version after the last `@`
    expect(key.handle.substring(key.handle.lastIndexOf('@') + 1)).toBe(version);
    expect(key.handle.split('@').pop()).toBe(version);
    expect(key.handle.length).toBeLessThan(120);
  }
});
