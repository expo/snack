import { createHash } from 'node:crypto';

import {
  collectAssetVariants,
  formatAssetLongName,
  getExtension,
  isBundledAssetPath,
  isExternalImport,
  isFontExtension,
  isValidNpmPackageName,
  splitPackageSpecifier,
  stripAssetSuffixes,
  type Platform,
} from '@snack-bundler/shared';
import type { Loader, Plugin } from 'esbuild';
import { imageSize } from 'image-size';

import {
  lookupPackageFieldRemap,
  resolveFileOrDirInVfs,
  resolvePackageEntryInVfs,
} from './resolveVfs.js';
import {
  applyRequireContextTransform,
  applyWorkletsTransform,
  likelyContainsFlow,
  likelyNeedsWorkletsTransform,
  stripFlowSyntax,
} from './transforms.js';
import {
  basenameVirtual,
  dirnameVirtual,
  joinVirtual,
  relativeVirtual,
} from '../vfs/VfsStore.js';
import type { InMemoryPackageManager } from '../vfs/npmResolver.js';

const VFS_NAMESPACE = 'snack-vfs';
const EMPTY_NAMESPACE = 'snack-empty';

export type EmittedAsset = {
  /** Destination path relative to `<handle>-<platform>/` (e.g. `assets/foo@2x.png`). */
  destination: string;
  content: Uint8Array;
};

export type SnackEsbuildPluginOptions = {
  packageManager: InMemoryPackageManager;
  rootDir: string;
  platform: Platform;
  peerExternals: ReadonlySet<string>;
  /** Full CDN base URL prefix for assets (e.g. `https://.../cdn/<handle>-<platform>`). */
  assetPlatformBaseUrl: string;
  reanimatedPlugin: boolean;
  expoRouterPlugin: boolean;
  /** Collector populated with every emitted asset for this platform build. */
  emittedAssets: Map<string, Uint8Array>;
};

function rewriteBabelRuntimeEsmSpecifier(specifier: string): string {
  // Rewrite `@babel/runtime/helpers/esm/<name>` (without `.mjs`) to CJS helper path
  // matching Snackager's `RewriteImportsPlugin`.
  if (specifier.startsWith('@babel/runtime/helpers/esm/') && !specifier.endsWith('.mjs')) {
    return specifier.replace('@babel/runtime/helpers/esm/', '@babel/runtime/helpers/');
  }
  return specifier;
}

function getEsbuildLoader(filePath: string): Loader {
  const ext = getExtension(filePath);
  switch (ext) {
    case 'ts':
      return 'ts';
    case 'tsx':
      return 'tsx';
    case 'jsx':
      return 'jsx';
    case 'json':
      return 'json';
    case 'js':
    case 'mjs':
    case 'cjs':
    default:
      // Many React Native npm packages ship JSX inside `.js` files
      return 'jsx';
  }
}

/**
 * Create an `esbuild` plugin backed exclusively by `InMemoryPackageManager` + `VfsStore`.
 *
 * Security invariants:
 * - Never calls `node:fs`.
 * - Rejects inline Webpack loader syntax (`!`) immediately.
 * - Enforces virtual path boundaries inside `/vfs/pkgs/...`.
 */
export function createSnackVfsPlugin(options: SnackEsbuildPluginOptions): Plugin {
  const {
    packageManager,
    rootDir,
    platform,
    peerExternals,
    assetPlatformBaseUrl,
    reanimatedPlugin,
    expoRouterPlugin,
    emittedAssets,
  } = options;
  const { vfs } = packageManager;

  return {
    name: 'snack-bundler-vfs',
    setup(build) {
      // Empty module stub (used for `browser: { "fs": false }` remappings)
      build.onResolve({ filter: /.*/, namespace: EMPTY_NAMESPACE }, () => ({
        path: 'empty',
        namespace: EMPTY_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: EMPTY_NAMESPACE }, () => ({
        contents: 'module.exports = {};',
        loader: 'js',
      }));

      // Intercept every import/require inside the VFS (and the virtual entry point)
      build.onResolve({ filter: /.*/ }, async (args) => {
        const rawSpec = args.path;

        // Disallow Webpack inline loader syntax (`evil-loader!./file`)
        if (rawSpec.includes('!')) {
          return {
            errors: [{ text: 'Package-supplied inline loaders are not supported' }],
          };
        }

        // Virtual entry point passed directly as a `/vfs/pkgs/...` path
        if (args.kind === 'entry-point' && rawSpec.startsWith('/vfs/')) {
          return { path: rawSpec, namespace: VFS_NAMESPACE };
        }

        const importerPath = args.importer || '';
        const ownerKey = importerPath ? packageManager.findOwnerPackageKey(importerPath) : null;
        const ownerPkg = ownerKey ? packageManager.getPackageByKey(ownerKey) : undefined;

        // 1. Relative imports (`./...`, `../...`)
        if (rawSpec.startsWith('./') || rawSpec.startsWith('../') || rawSpec === '.' || rawSpec === '..') {
          const baseDir = importerPath ? dirnameVirtual(importerPath) : rootDir;
          const candidate = joinVirtual(baseDir, rawSpec);
          const resolved = resolveFileOrDirInVfs(
            vfs,
            candidate,
            platform,
            ownerPkg?.rootDir ?? rootDir,
            ownerPkg?.manifest,
          );
          if (!resolved) {
            return {
              errors: [{ text: `Could not resolve "${rawSpec}" from "${importerPath}"` }],
            };
          }
          if (resolved.kind === 'empty') {
            return { path: rawSpec, namespace: EMPTY_NAMESPACE };
          }
          return { path: resolved.path, namespace: VFS_NAMESPACE };
        }

        // 2. Rewrite malformed `@babel/runtime/helpers/esm/...` imports
        const specifier = rewriteBabelRuntimeEsmSpecifier(rawSpec);

        // 3. Check `browser` / `react-native` package-level remappings on bare specifiers
        if (ownerPkg) {
          const remapped = lookupPackageFieldRemap(ownerPkg.manifest, platform, specifier);
          if (remapped === false) {
            return { path: specifier, namespace: EMPTY_NAMESPACE };
          }
          if (typeof remapped === 'string') {
            if (remapped.startsWith('./') || remapped.startsWith('../')) {
              const target = joinVirtual(ownerPkg.rootDir, remapped);
              const resolved = resolveFileOrDirInVfs(vfs, target, platform, ownerPkg.rootDir);
              if (resolved?.kind === 'file') {
                return { path: resolved.path, namespace: VFS_NAMESPACE };
              }
            }
          }
        }

        // 4. Check exact & regex externals BEFORE splitting into packageName/subpath
        //    (preserves `react-native/Libraries/...`, `@expo/vector-icons/*`, etc.)
        if (isExternalImport(specifier, peerExternals, { expoRouterPlugin })) {
          return { path: specifier, external: true };
        }

        // 5. Bare npm package import (`pkg` or `pkg/subpath`)
        const { packageName, subpath } = splitPackageSpecifier(specifier);

        // If the package itself is external and there is NO subpath, externalize it
        if (!subpath && isExternalImport(packageName, peerExternals, { expoRouterPlugin })) {
          return { path: specifier, external: true };
        }

        if (!isValidNpmPackageName(packageName)) {
          return {
            errors: [{ text: `Cannot resolve invalid module "${specifier}"` }],
          };
        }

        // Try resolving the target package from VFS (or lazily install undeclared/subpath dep)
        const targetPkg = await packageManager.resolveDependencyPackage(ownerKey, packageName, {
          allowLazyInstall: true,
        });
        if (!targetPkg) {
          return {
            errors: [{ text: `Module not found: Can't resolve '${specifier}'` }],
          };
        }

        const resolved = resolvePackageEntryInVfs(
          vfs,
          targetPkg.rootDir,
          targetPkg.manifest,
          subpath,
          platform,
        );
        if (!resolved) {
          return {
            errors: [
              {
                text: `Module not found: Can't resolve '${specifier}' inside ${targetPkg.key}`,
              },
            ],
          };
        }
        if (resolved.kind === 'empty') {
          return { path: specifier, namespace: EMPTY_NAMESPACE };
        }
        return { path: resolved.path, namespace: VFS_NAMESPACE };
      });

      // Load every file purely from VfsStore
      build.onLoad({ filter: /.*/, namespace: VFS_NAMESPACE }, async (args) => {
        const filePath = args.path;
        const ext = getExtension(filePath);

        // 1. Asset files (images, fonts, video) -> emit scale variants + AssetRegistry module
        if (isBundledAssetPath(filePath)) {
          return loadAssetFromVfs({
            filePath,
            vfs,
            rootDir,
            platform,
            assetPlatformBaseUrl,
            emittedAssets,
          });
        }

        // 2. JSON files -> native esbuild JSON loader
        if (ext === 'json') {
          const text = vfs.readText(filePath);
          if (text === undefined) {
            return { errors: [{ text: `VFS file not found: ${filePath}` }] };
          }
          return { contents: text, loader: 'json' };
        }

        // 3. JavaScript / TypeScript / JSX files
        let code = vfs.readText(filePath);
        if (code === undefined) {
          return { errors: [{ text: `VFS file not found: ${filePath}` }] };
        }

        const isTypeScript = ext === 'ts' || ext === 'tsx';

        // Selective Expo Router `require.context` transform
        if (expoRouterPlugin && code.includes('require.context')) {
          code = applyRequireContextTransform(code, filePath);
        }

        // Selective Reanimated / Worklets transform (only for worklet-enabled packages)
        if (reanimatedPlugin && likelyNeedsWorkletsTransform(code)) {
          code = applyWorkletsTransform(code, filePath, {
            isTypeScript,
            virtualRootPrefix: rootDir,
          });
          // After Babel preset-typescript / worklets transform, output is plain JS/JSX
          return { contents: code, loader: 'jsx' };
        }

        // Selective Flow stripping via Hermes parser (only for files with Flow syntax)
        if (!isTypeScript && likelyContainsFlow(code, ext)) {
          code = stripFlowSyntax(code, filePath);
          return { contents: code, loader: 'jsx' };
        }

        return {
          contents: code,
          loader: getEsbuildLoader(filePath),
        };
      });
    },
  };
}

function loadAssetFromVfs(options: {
  filePath: string;
  vfs: InMemoryPackageManager['vfs'];
  rootDir: string;
  platform: Platform;
  assetPlatformBaseUrl: string;
  emittedAssets: Map<string, Uint8Array>;
}): { contents: string; loader: Loader } {
  const { filePath, vfs, rootDir, platform, assetPlatformBaseUrl, emittedAssets } = options;

  const rawBytes = vfs.readFile(filePath);
  if (!rawBytes) {
    throw new Error(`Asset file not found in VFS: ${filePath}`);
  }

  let width: number | null = null;
  let height: number | null = null;
  try {
    const info = imageSize(rawBytes);
    width = info.width ?? null;
    height = info.height ?? null;
  } catch {
    // Non-image asset (e.g. font or mp4)
  }

  const dir = dirnameVirtual(filePath);
  const type = getExtension(filePath);
  const baseName = basenameVirtual(filePath);
  const filename = stripAssetSuffixes(baseName, type, platform);

  let relDir: string;
  try {
    relDir = relativeVirtual(rootDir, dir);
  } catch {
    // Asset resides in a transitive dependency package under `/vfs/pkgs/...`
    relDir = dir.replace(/^\/vfs\/pkgs\//, '');
  }
  const longname = formatAssetLongName(relDir, filename);

  const siblings = vfs.readdir(dir);
  const variants = collectAssetVariants(siblings, { name: filename, type, platform });

  const scaleKeys = Object.keys(variants);
  if (scaleKeys.length === 0) {
    variants['@1x'] = { platform: undefined, name: baseName };
  }

  const sortedScaleEntries = Object.entries(variants).sort(
    ([a], [b]) => Number(a.replace(/[^\d.]/g, '')) - Number(b.replace(/[^\d.]/g, '')),
  );

  const scales: number[] = [];
  const hashes: string[] = [];

  for (const [scaleKey, variant] of sortedScaleEntries) {
    const scaleNum = Number(scaleKey.replace(/[^\d.]/g, '')) || 1;
    const variantPath = joinVirtual(dir, variant.name);
    const content = vfs.readFile(variantPath);
    if (!content) continue;

    const destFilename = `${longname}${scaleKey === '@1x' ? '' : scaleKey}.${type}`;
    const destPath = `assets/${destFilename}`;
    emittedAssets.set(destPath, content);

    scales.push(scaleNum);
    hashes.push(createHash('md5').update(content).digest('hex'));
  }

  const httpServerLocation = `${assetPlatformBaseUrl.replace(/\/$/, '')}/assets`;

  // Fonts on web must export a direct URL string rather than registering with AssetRegistry
  if (isFontExtension(type) && platform === 'web') {
    return {
      contents: `module.exports = ${JSON.stringify(`${httpServerLocation}/${longname}.${type}`)};`,
      loader: 'js',
    };
  }

  return {
    contents: [
      `var AssetRegistry = require('AssetRegistry');`,
      `module.exports = AssetRegistry.registerAsset({`,
      `  httpServerLocation: ${JSON.stringify(httpServerLocation)},`,
      `  name: ${JSON.stringify(longname)},`,
      `  width: ${JSON.stringify(width)},`,
      `  height: ${JSON.stringify(height)},`,
      `  type: ${JSON.stringify(type)},`,
      `  hash: ${JSON.stringify(hashes.join())},`,
      `  fileHashes: ${JSON.stringify(hashes)},`,
      `  scales: ${JSON.stringify(scales)},`,
      `});`,
    ].join('\n'),
    loader: 'js',
  };
}
