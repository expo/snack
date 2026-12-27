import {
  buildHandle,
  findVersion,
  parseRequest,
  resolveDependencies,
  type Platform,
} from '@snack-bundler/shared';
import { describe, expect, it } from 'vitest';

import { DirectNpmClient, bundlePackage } from '../index.js';

const client = new DirectNpmClient();

function extractExternals(bytes: Uint8Array): string[] {
  const code = new TextDecoder().decode(bytes);
  return Array.from(
    new Set(Array.from(code.matchAll(/require\("([^"]+)"\)/g)).map((m) => m[1]!)),
  ).sort();
}

async function bundleFromNpm(spec: string, platforms: Platform[] = ['ios', 'android', 'web']) {
  const req = parseRequest(`/${spec}?platforms=${platforms.join(',')}`);
  const meta = await client.fetchMetadata(req.qualified);
  const { version, isLatest } = findVersion(req.qualified, meta, req.tag);
  const { pkg, dependencies, hash } = resolveDependencies(meta, version, isLatest, req.deep);
  const handle = buildHandle(req.deep ? `${pkg.name}/${req.deep}` : pkg.name, hash);

  const result = await bundlePackage({
    pkg,
    deep: req.deep,
    platforms: req.platforms,
    externalDependencies: dependencies,
    assetBaseUrl: `https://snack-bundler.test/cdn/${encodeURIComponent(handle)}`,
    client,
  });

  return { pkg, version, dependencies, handle, result };
}

describe('Real npm React Native package e2e bundling', () => {
  it('bundles graphql@14.0.0 and graphql@15.5.1 (.mjs extensionless relative imports)', async () => {
    for (const spec of ['graphql@14.0.0', 'graphql@15.5.1']) {
      const { result } = await bundleFromNpm(spec);
      for (const platform of ['ios', 'android', 'web']) {
        const bytes = result.files[platform]!['bundle.js']!;
        expect(bytes.byteLength).toBeGreaterThan(50_000);
        const externals = extractExternals(bytes);
        expect(externals.some((e) => e.includes('./'))).toBe(false);
      }
    }
  }, 60_000);

  it('bundles lottie-react-native@6.7.0 with internal RN externals', async () => {
    const { result } = await bundleFromNpm('lottie-react-native@6.7.0');
    const iosExternals = extractExternals(result.files.ios!['bundle.js']!);
    expect(iosExternals).toContain('react-native/Libraries/Utilities/codegenNativeCommands');
    expect(iosExternals).toContain('react-native/Libraries/Utilities/codegenNativeComponent');
  }, 60_000);

  it('bundles moti@0.10.0 with Reanimated worklets compiled', async () => {
    const { result } = await bundleFromNpm('moti@0.10.0');
    for (const platform of ['ios', 'android', 'web']) {
      const bytes = result.files[platform]!['bundle.js']!;
      const code = new TextDecoder().decode(bytes);
      expect(bytes.byteLength).toBeLessThanOrEqual(200_000);
      expect(extractExternals(bytes)).toContain('react-native-reanimated');
      expect(code).toContain('__workletHash');
    }
  }, 60_000);

  it('bundles react-native-svg@12.1.1 (JSON imports)', async () => {
    const { result } = await bundleFromNpm('react-native-svg@12.1.1');
    for (const platform of ['ios', 'android', 'web']) {
      expect(result.files[platform]!['bundle.js']!.byteLength).toBeGreaterThan(15_000);
    }
  }, 60_000);

  it('bundles react-native-web/src/modules/normalizeColor@0.14.4 (subpath of core pkg)', async () => {
    const { result } = await bundleFromNpm('react-native-web/src/modules/normalizeColor@0.14.4');
    for (const platform of ['ios', 'android', 'web']) {
      expect(result.files[platform]!['bundle.js']!.byteLength).toBeGreaterThan(1_000);
    }
  }, 60_000);

  it('bundles @react-navigation/native@5.7.3 and @react-navigation/stack@7.0.0-rc.15 with assets', async () => {
    const nav = await bundleFromNpm('@react-navigation/native@5.7.3');
    expect(extractExternals(nav.result.files.android!['bundle.js']!)).not.toContain(
      '@react-navigation/core',
    );

    const stack = await bundleFromNpm('@react-navigation/stack@7.0.0-rc.15');
    expect(extractExternals(stack.result.files.ios!['bundle.js']!)).toContain(
      '@react-navigation/native',
    );
    expect(Object.keys(stack.result.files.ios!).some((k) => k.startsWith('assets/'))).toBe(true);
  }, 60_000);

  it('bundles @shopify/flash-list@1.2.0 without leaking @babel/runtime peer dep', async () => {
    const { dependencies, result } = await bundleFromNpm('@shopify/flash-list@1.2.0');
    expect(dependencies).not.toHaveProperty('@babel/runtime');
    expect(result.files.ios!['bundle.js']!.byteLength).toBeGreaterThan(10_000);
  }, 60_000);

  it('bundles @react-native-community/datetimepicker@3.0.3 without react-native-windows peer', async () => {
    const { dependencies, result } = await bundleFromNpm(
      '@react-native-community/datetimepicker@3.0.3',
    );
    expect(dependencies['react-native-windows']).toBeUndefined();
    expect(result.files.ios!['bundle.js']!.byteLength).toBeGreaterThan(2_000);
  }, 60_000);

  it('bundles @draftbit/ui@40.34.4 and externalizes transitive PACKAGE_EXTERNALS', async () => {
    const { result } = await bundleFromNpm('@draftbit/ui@40.34.4');
    for (const platform of ['ios', 'android', 'web']) {
      expect(extractExternals(result.files[platform]!['bundle.js']!)).toContain(
        'react-native-safe-area-context',
      );
    }
  }, 60_000);

  it('bundles react-native-webview@13.12.5 with modern Flow mapped types', async () => {
    const { result } = await bundleFromNpm('react-native-webview@13.12.5');
    expect(extractExternals(result.files.android!['bundle.js']!)).toContain(
      'react-native/Libraries/BatchedBridge/BatchedBridge',
    );
    expect(result.files.ios!['bundle.js']!.byteLength).toBeGreaterThan(5_000);
  }, 90_000);

  it('bundles react-native-screens/native-stack@2.11.0 (native-only with graceful web fallback)', async () => {
    const { result } = await bundleFromNpm('react-native-screens/native-stack@2.11.0');
    expect(result.files.ios!['bundle.js']!.byteLength).toBeGreaterThan(4_000);
    expect(result.files.android!['bundle.js']!.byteLength).toBeGreaterThan(4_000);
    // Web fails to resolve native-only AppContainer and gracefully gets an empty bundle
    expect(result.files.web!['bundle.js']).toBeDefined();
  }, 90_000);
});
