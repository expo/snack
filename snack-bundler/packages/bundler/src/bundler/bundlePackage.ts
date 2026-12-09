import {
  UnbundleablePackageError,
  type PackageManifest,
  type Platform,
} from '@snack-bundler/shared';
import * as esbuild from 'esbuild';
import semver from 'semver';

import { createSnackVfsPlugin } from './esbuildPlugin.js';
import { resolvePackageEntryInVfs } from './resolveVfs.js';
import { stripFlowSyntax } from './transforms.js';
import { joinVirtual } from '../vfs/VfsStore.js';
import { InMemoryPackageManager, type RegistryClient } from '../vfs/npmResolver.js';

export type BundlePackageOptions = {
  pkg: PackageManifest;
  deep: string | null;
  platforms: Platform[];
  externalDependencies: Record<string, string | null>;
  /** Base CDN URL prefix without `-<platform>`, e.g. `https://.../cdn/<handle>`. */
  assetBaseUrl: string;
  sdkVersion?: string;
  client: RegistryClient;
  /** Optional shared/pre-populated package manager (primarily for unit tests). */
  packageManager?: InMemoryPackageManager;
};

export type BundlePackageOutput = {
  /** Built files per platform: `platform -> { 'bundle.js': Uint8Array, 'assets/...': Uint8Array }`. */
  files: Record<string, Record<string, Uint8Array>>;
  /** Platforms that produced a non-empty or valid bundle. */
  platformsBuilt: Platform[];
  timings: {
    resolveMs: number;
    bundleMs: number;
  };
};

const textEncoder = new TextEncoder();

/**
 * Wrap `esbuild`'s CommonJS output in Snack Runtime's exact expected envelope.
 *
 * Snack Runtime evaluates bundles via:
 *   var __SNACK_PACKAGE_EXPORTS = {};
 *   var __SNACK_PACKAGE_MODULE = { exports: __SNACK_PACKAGE_EXPORTS };
 *   (function (module, exports) { ${bundle} })(__SNACK_PACKAGE_MODULE, __SNACK_PACKAGE_EXPORTS);
 *   module.exports = __SNACK_PACKAGE_EXPORTS[path];
 *
 * Because `require` is not shadowed inside the IIFE, every external `require("...")`
 * resolves cleanly against SystemJS's module `require`.
 */
export function wrapForSnackRuntime(cjsBundle: string, libraryName: string): Uint8Array {
  const wrapped =
    `var __snack_m={exports:{}};` +
    `(function(module,exports){${cjsBundle}})(__snack_m,__snack_m.exports);` +
    `exports[${JSON.stringify(libraryName)}]=__snack_m.exports;`;
  return textEncoder.encode(wrapped);
}

function shouldEnableReanimatedPlugin(
  pkg: PackageManifest,
  peerExternals: ReadonlySet<string>,
): boolean {
  const major = semver.valid(pkg.version) ? semver.major(pkg.version) : 0;
  return (
    (pkg.name === 'react-native-reanimated' && major >= 2) ||
    pkg.name === 'moti' ||
    pkg.name.startsWith('@motify/') ||
    peerExternals.has('react-native-reanimated') ||
    peerExternals.has('react-native-worklets')
  );
}

function isTypeScriptDefinitionOnlyPackage(
  packageManager: InMemoryPackageManager,
  rootDir: string,
  manifest: PackageManifest,
): boolean {
  const typesEntry = manifest.types || manifest.typings || 'index';
  const candidate = typesEntry.endsWith('.d.ts') ? typesEntry : `${typesEntry}.d.ts`;
  return packageManager.vfs.hasFile(joinVirtual(rootDir, candidate));
}

/**
 * Resolve and bundle an npm package purely in memory for one or more React Native
 * platforms (`ios`, `android`, `web`), outputting Snack Runtime compatible bundles.
 */
export async function bundlePackage(options: BundlePackageOptions): Promise<BundlePackageOutput> {
  const { pkg, deep, platforms, externalDependencies, assetBaseUrl, sdkVersion, client } = options;

  const peerExternals = new Set(Object.keys(externalDependencies));
  const libraryName = deep ? `${pkg.name}/${deep}` : pkg.name;

  const resolveStart = performance.now();
  const packageManager =
    options.packageManager ??
    new InMemoryPackageManager({
      client,
      peerExternals,
      externalDependencies,
      sdkVersion,
    });

  const rootPkg = options.packageManager
    ? options.packageManager.getRootPackage()
    : await packageManager.installRoot(pkg);
  const resolveMs = Math.round(performance.now() - resolveStart);

  const bundleStart = performance.now();

  // Resolve entry file per platform
  const entries = platforms.map((platform) => {
    const resolved = resolvePackageEntryInVfs(
      packageManager.vfs,
      rootPkg.rootDir,
      rootPkg.manifest,
      deep,
      platform,
    );
    return {
      platform,
      entry: resolved?.kind === 'file' ? resolved.path : null,
      isEmpty: resolved?.kind === 'empty',
    };
  });

  const validEntries = entries.filter((e) => e.entry !== null || e.isEmpty);

  // TypeScript-only (`@types/*`) packages emit empty bundles for all requested platforms
  if (validEntries.length === 0) {
    if (isTypeScriptDefinitionOnlyPackage(packageManager, rootPkg.rootDir, rootPkg.manifest)) {
      const files: Record<string, Record<string, Uint8Array>> = {};
      for (const platform of platforms) {
        files[platform] = { 'bundle.js': new Uint8Array(0) };
      }
      return {
        files,
        platformsBuilt: [...platforms],
        timings: { resolveMs, bundleMs: Math.round(performance.now() - bundleStart) },
      };
    }
    throw new UnbundleablePackageError(
      `Could not resolve entry point for "${libraryName}@${pkg.version}" on platforms: ${platforms.join(', ')}`,
    );
  }

  const reanimatedPlugin = shouldEnableReanimatedPlugin(rootPkg.manifest, peerExternals);
  const expoRouterPlugin = pkg.name.startsWith('expo-router');

  const files: Record<string, Record<string, Uint8Array>> = {};
  const platformErrors = new Map<Platform, Error>();

  // Build platforms in parallel with native esbuild
  await Promise.all(
    validEntries.map(async ({ platform, entry, isEmpty }) => {
      if (isEmpty || !entry) {
        files[platform] = { 'bundle.js': wrapForSnackRuntime('module.exports={};', libraryName) };
        return;
      }

      try {
        const result = await buildSinglePlatformWithFlowRetry({
          packageManager,
          rootDir: rootPkg.rootDir,
          entry,
          libraryName,
          platform,
          peerExternals,
          assetPlatformBaseUrl: `${assetBaseUrl}-${platform}`,
          reanimatedPlugin,
          expoRouterPlugin,
        });
        files[platform] = result;
      } catch (err) {
        platformErrors.set(platform, err instanceof Error ? err : new Error(String(err)));
      }
    }),
  );

  // If `web` failed (e.g. native-only package importing iOS/Android internals) while
  // at least one native platform succeeded, emit an empty bundle for `web` instead of failing.
  const succeededPlatforms = Object.keys(files) as Platform[];
  if (platformErrors.size > 0) {
    const onlyWebFailed =
      platformErrors.size === 1 && platformErrors.has('web') && succeededPlatforms.length > 0;
    if (!onlyWebFailed) {
      const firstError = platformErrors.values().next().value!;
      if (firstError instanceof UnbundleablePackageError) {
        throw firstError;
      }
      throw new UnbundleablePackageError(firstError.message, { cause: firstError });
    }
  }

  // Fill any skipped platforms with an empty bundle (matching Snackager's contract)
  for (const platform of platforms) {
    if (!files[platform]) {
      files[platform] = { 'bundle.js': new Uint8Array(0) };
    }
  }

  return {
    files,
    platformsBuilt: [...platforms],
    timings: {
      resolveMs,
      bundleMs: Math.round(performance.now() - bundleStart),
    },
  };
}

/**
 * Run `esbuild.build` for one platform. If `esbuild` encounters a syntax error in a
 * `.js`/`.jsx` file that omitted `@flow` pragma (rare in React Native ecosystem),
 * strip Flow on that specific VFS file with Hermes parser and retry (up to 5 files).
 */
async function buildSinglePlatformWithFlowRetry(options: {
  packageManager: InMemoryPackageManager;
  rootDir: string;
  entry: string;
  libraryName: string;
  platform: Platform;
  peerExternals: ReadonlySet<string>;
  assetPlatformBaseUrl: string;
  reanimatedPlugin: boolean;
  expoRouterPlugin: boolean;
}): Promise<Record<string, Uint8Array>> {
  const {
    packageManager,
    rootDir,
    entry,
    libraryName,
    platform,
    peerExternals,
    assetPlatformBaseUrl,
    reanimatedPlugin,
    expoRouterPlugin,
  } = options;

  const strippedFlowFiles = new Set<string>();

  for (let attempt = 0; attempt < 6; attempt++) {
    const emittedAssets = new Map<string, Uint8Array>();

    try {
      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'neutral',
        target: ['es2019'],
        jsx: 'transform',
        minify: true,
        legalComments: 'none',
        logLevel: 'silent',
        define: {
          'process.env.NODE_ENV': '"production"',
          __DEV__: 'false',
        },
        plugins: [
          createSnackVfsPlugin({
            packageManager,
            rootDir,
            platform,
            peerExternals,
            assetPlatformBaseUrl,
            reanimatedPlugin,
            expoRouterPlugin,
            emittedAssets,
          }),
        ],
      });

      const outputFile = result.outputFiles?.[0];
      if (!outputFile) {
        throw new UnbundleablePackageError(`Bundler produced no output for ${platform}`);
      }

      // Remove any accidental virtual root path strings embedded by transforms
      const cleanCode = outputFile.text.split(rootDir).join('');
      const platformFiles: Record<string, Uint8Array> = {
        'bundle.js': wrapForSnackRuntime(cleanCode, libraryName),
      };
      for (const [assetPath, bytes] of emittedAssets.entries()) {
        platformFiles[assetPath] = bytes;
      }
      return platformFiles;
    } catch (err) {
      // Check if this is an esbuild parse failure on an unannotated Flow `.js` file
      const buildFailure = err as esbuild.BuildFailure;
      const errors = buildFailure?.errors;
      if (Array.isArray(errors) && errors.length > 0) {
        let strippedAny = false;
        for (const e of errors) {
          const rawFile = e.location?.file;
          if (!rawFile) continue;
          const vfsPath = rawFile.startsWith('snack-vfs:')
            ? rawFile.slice('snack-vfs:'.length)
            : rawFile;
          if (
            vfsPath.startsWith('/vfs/') &&
            /\.(?:js|jsx|mjs|cjs)$/.test(vfsPath) &&
            !strippedFlowFiles.has(vfsPath)
          ) {
            const rawText = packageManager.vfs.readText(vfsPath);
            if (rawText !== undefined) {
              try {
                const stripped = stripFlowSyntax(rawText, vfsPath);
                if (stripped !== rawText) {
                  packageManager.vfs.writeText(vfsPath, stripped);
                  strippedFlowFiles.add(vfsPath);
                  strippedAny = true;
                }
              } catch {
                // Not valid Flow either; surface original esbuild error
              }
            }
          }
        }
        if (strippedAny) {
          continue;
        }
        const formatted = errors
          .map((e) => (e.location ? `${e.location.file}:${e.location.line}: ${e.text}` : e.text))
          .join('\n');
        throw new UnbundleablePackageError(formatted);
      }
      throw err;
    }
  }

  throw new UnbundleablePackageError('Bundling exceeded Flow fallback retries');
}
