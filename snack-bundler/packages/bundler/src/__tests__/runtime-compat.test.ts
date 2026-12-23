import type { PackageManifest, Platform } from '@snack-bundler/shared';
import { describe, expect, it } from 'vitest';

import {
  DirectNpmClient,
  InMemoryPackageManager,
  VfsStore,
  bundlePackage,
} from '../index.js';

// Valid 1x1 transparent PNG
const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Evaluates a bundle using the EXACT harness from `runtime/src/Modules.tsx:370-376`.
 */
function evaluateInSnackRuntime(
  bundleBytes: Uint8Array,
  libraryName: string,
  mockRequire: (id: string) => unknown,
): any {
  const bundleCode = new TextDecoder().decode(bundleBytes);
  const wrapper = `
    var __SNACK_PACKAGE_EXPORTS = {};
    var __SNACK_PACKAGE_MODULE = { exports: __SNACK_PACKAGE_EXPORTS };
    (function (module, exports) { ${bundleCode} })(
      __SNACK_PACKAGE_MODULE,
      __SNACK_PACKAGE_EXPORTS
    );
    return __SNACK_PACKAGE_EXPORTS[${JSON.stringify(libraryName)}];
  `;
  return new Function('require', wrapper)(mockRequire);
}

function createOfflinePackageManager(
  packages: {
    manifest: PackageManifest;
    files: Record<string, string | Uint8Array>;
    deps?: Record<string, string>;
  }[],
  rootIndex = 0,
): { pm: InMemoryPackageManager; rootManifest: PackageManifest } {
  const vfs = new VfsStore();
  const pm = new InMemoryPackageManager({ vfs, client: new DirectNpmClient() });
  const internal = pm as unknown as {
    installed: Map<string, { key: string; rootDir: string; manifest: PackageManifest }>;
    depGraph: Map<string, Map<string, string>>;
    rootKey: string;
    rootManifest: PackageManifest;
  };

  for (const pkg of packages) {
    const key = `${pkg.manifest.name}@${pkg.manifest.version}`;
    const rootDir = `/vfs/pkgs/${key}`;
    vfs.writeText(`${rootDir}/package.json`, JSON.stringify(pkg.manifest));
    for (const [rel, content] of Object.entries(pkg.files)) {
      if (typeof content === 'string') {
        vfs.writeText(`${rootDir}/${rel}`, content);
      } else {
        vfs.writeFile(`${rootDir}/${rel}`, content);
      }
    }
    internal.installed.set(key, { key, rootDir, manifest: pkg.manifest });
    internal.depGraph.set(key, new Map(Object.entries(pkg.deps ?? {})));
  }

  const root = packages[rootIndex]!;
  internal.rootKey = `${root.manifest.name}@${root.manifest.version}`;
  internal.rootManifest = root.manifest;
  return { pm, rootManifest: root.manifest };
}

describe('Snack Runtime compatibility', () => {
  it('bundles per-platform extensions, externals, diamond deps, and evaluates cleanly in Snack Runtime harness', async () => {
    const { pm, rootManifest } = createOfflinePackageManager([
      {
        manifest: {
          name: 'demo-rn-kit',
          version: '1.0.0',
          main: 'src/index.ts',
        },
        deps: {
          'pkg-a': 'pkg-a@1.0.0',
          'pkg-b': 'pkg-b@1.0.0',
        },
        files: {
          'src/index.ts': `
            import React from 'react';
            import { Platform } from 'react-native';
            import Ionicons from '@expo/vector-icons/Ionicons';
            import { getGreeting } from './greeting';
            import { versionA } from 'pkg-a';
            import { versionB } from 'pkg-b';

            export const greeting: string = getGreeting();
            export const versions = [versionA, versionB];
            export const depsCheck = () => ({ react: !!React, os: Platform.OS, icon: Ionicons });
            export default function Demo() { return greeting; }
          `,
          'src/greeting.ios.ts': `export const getGreeting = () => 'hello-ios';`,
          'src/greeting.android.ts': `export const getGreeting = () => 'hello-android';`,
          'src/greeting.web.ts': `export const getGreeting = () => 'hello-web';`,
        },
      },
      {
        manifest: { name: 'pkg-a', version: '1.0.0', main: 'index.js' },
        deps: { shared: 'shared@1.0.0' },
        files: {
          'index.js': `const s = require('shared'); exports.versionA = s.ver;`,
        },
      },
      {
        manifest: { name: 'pkg-b', version: '1.0.0', main: 'index.js' },
        deps: { shared: 'shared@2.0.0' },
        files: {
          'index.js': `const s = require('shared'); exports.versionB = s.ver;`,
        },
      },
      {
        manifest: { name: 'shared', version: '1.0.0', main: 'index.js' },
        files: { 'index.js': `exports.ver = 'v1';` },
      },
      {
        manifest: { name: 'shared', version: '2.0.0', main: 'index.js' },
        files: { 'index.js': `exports.ver = 'v2';` },
      },
    ]);

    const out = await bundlePackage({
      pkg: rootManifest,
      deep: null,
      platforms: ['ios', 'android', 'web'],
      externalDependencies: {},
      assetBaseUrl: 'https://snack-bundler.test/cdn/demo',
      client: new DirectNpmClient(),
      packageManager: pm,
    });

    for (const platform of ['ios', 'android', 'web'] as Platform[]) {
      const mod = evaluateInSnackRuntime(out.files[platform]!['bundle.js']!, 'demo-rn-kit', (id) => {
        if (id === 'react') return { version: '19.0.0' };
        if (id === 'react-native') return { Platform: { OS: platform } };
        if (id === '@expo/vector-icons/Ionicons') return 'IONICONS_COMPONENT';
        throw new Error(`Unexpected require: ${id}`);
      });

      expect(mod.greeting).toBe(`hello-${platform}`);
      expect(mod.default()).toBe(`hello-${platform}`);
      // Diamond dependencies stayed cleanly isolated!
      expect(mod.versions).toEqual(['v1', 'v2']);
      expect(mod.depsCheck()).toEqual({
        react: true,
        os: platform,
        icon: 'IONICONS_COMPONENT',
      });
    }
  });

  it('strips modern Flow syntax (both @flow and unannotated) via Hermes parser', async () => {
    const { pm, rootManifest } = createOfflinePackageManager([
      {
        manifest: { name: 'flow-pkg', version: '1.0.0', main: 'index.js' },
        files: {
          'index.js': `
            // @flow
            type MapOf<T: { +[string]: mixed }> = { [key in keyof T]: T[key] };
            export function identity<T>(x: T): T {
              return x;
            }
          `,
        },
      },
    ]);

    const out = await bundlePackage({
      pkg: rootManifest,
      deep: null,
      platforms: ['ios'],
      externalDependencies: {},
      assetBaseUrl: 'https://snack-bundler.test/cdn/flow',
      client: new DirectNpmClient(),
      packageManager: pm,
    });

    const mod = evaluateInSnackRuntime(out.files.ios!['bundle.js']!, 'flow-pkg', () => {
      throw new Error('unexpected require');
    });
    expect(mod.identity('works')).toBe('works');
  });

  it('emits multi-scale PNG assets via AssetRegistry and direct font URLs on web', async () => {
    const { pm, rootManifest } = createOfflinePackageManager([
      {
        manifest: { name: 'asset-pkg', version: '1.0.0', main: 'index.js' },
        files: {
          'index.js': `
            exports.icon = require('./img/logo.png');
            exports.font = require('./fonts/Inter.ttf');
          `,
          'img/logo.png': ONE_BY_ONE_PNG,
          'img/logo@2x.png': ONE_BY_ONE_PNG,
          'img/logo@3x.ios.png': ONE_BY_ONE_PNG,
          'fonts/Inter.ttf': Buffer.from('FAKE_FONT_BYTES'),
        },
      },
    ]);

    const out = await bundlePackage({
      pkg: rootManifest,
      deep: null,
      platforms: ['ios', 'web'],
      externalDependencies: {},
      assetBaseUrl: 'https://snack-bundler.test/cdn/asset-pkg',
      client: new DirectNpmClient(),
      packageManager: pm,
    });

    // Verify iOS emitted @1x, @2x, @3x PNGs and font
    expect(Object.keys(out.files.ios!).sort()).toEqual([
      'assets/fonts_inter.ttf',
      'assets/img_logo.png',
      'assets/img_logo@2x.png',
      'assets/img_logo@3x.png',
      'bundle.js',
    ]);

    const registeredAssets: any[] = [];
    const iosMod = evaluateInSnackRuntime(out.files.ios!['bundle.js']!, 'asset-pkg', (id) => {
      if (id === 'AssetRegistry') {
        return {
          registerAsset: (meta: any) => {
            registeredAssets.push(meta);
            return registeredAssets.length;
          },
        };
      }
      throw new Error(`unexpected require: ${id}`);
    });

    expect(iosMod.icon).toBe(1);
    expect(registeredAssets[0]).toMatchObject({
      httpServerLocation: 'https://snack-bundler.test/cdn/asset-pkg-ios/assets',
      name: 'img_logo',
      width: 1,
      height: 1,
      type: 'png',
      scales: [1, 2, 3],
    });

    // On web, font exports direct URL string instead of AssetRegistry id
    const webAssets: any[] = [];
    const webMod = evaluateInSnackRuntime(out.files.web!['bundle.js']!, 'asset-pkg', (id) => {
      if (id === 'AssetRegistry') {
        return {
          registerAsset: (meta: any) => {
            webAssets.push(meta);
            return webAssets.length;
          },
        };
      }
      throw new Error(`unexpected require: ${id}`);
    });
    expect(webMod.font).toBe(
      'https://snack-bundler.test/cdn/asset-pkg-web/assets/fonts_inter.ttf',
    );
  });

  it('handles @types-only packages with empty bundles', async () => {
    const { pm, rootManifest } = createOfflinePackageManager([
      {
        manifest: { name: '@types/example', version: '1.0.0', types: 'index.d.ts' },
        files: {
          'index.d.ts': 'export type Foo = string;',
        },
      },
    ]);

    const out = await bundlePackage({
      pkg: rootManifest,
      deep: null,
      platforms: ['ios', 'android', 'web'],
      externalDependencies: {},
      assetBaseUrl: 'https://snack-bundler.test/cdn/types',
      client: new DirectNpmClient(),
      packageManager: pm,
    });

    expect(out.files.ios!['bundle.js']!.byteLength).toBe(0);
    expect(out.files.android!['bundle.js']!.byteLength).toBe(0);
    expect(out.files.web!['bundle.js']!.byteLength).toBe(0);
  });
});
