import {
  collectAssetVariants,
  createPlatformExtensions,
  getExportsConditions,
  getExtension,
  getMainFields,
  isResolvableAssetPath,
  type PackageManifest,
  type Platform,
} from '@snack-bundler/shared';
import { exports as resolvePackageExports } from 'resolve.exports';

import {
  basenameVirtual,
  dirnameVirtual,
  joinVirtual,
  normalizeVirtualPath,
  type VfsStore,
} from '../vfs/VfsStore.js';

export type VfsResolveResult =
  | { kind: 'file'; path: string }
  | { kind: 'empty' }
  | null;

/**
 * Look up a `package.json` `browser` or `react-native` object remapping
 * (e.g. `{ "./foo.js": "./foo.browser.js", "crypto": false }`).
 */
export function lookupPackageFieldRemap(
  manifest: PackageManifest,
  platform: Platform,
  key: string,
): string | false | undefined {
  const fields: ('react-native' | 'browser')[] =
    platform === 'web' ? ['browser'] : ['react-native', 'browser'];

  for (const field of fields) {
    const value = manifest[field];
    if (!value || typeof value !== 'object') continue;
    const map = value as Record<string, string | false>;

    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return map[key];
    }
    // Also check with/without leading `./` and `.js` suffix per browser-field spec
    if (key.startsWith('./')) {
      const noDot = key.slice(2);
      if (Object.prototype.hasOwnProperty.call(map, noDot)) return map[noDot];
      if (!key.endsWith('.js') && Object.prototype.hasOwnProperty.call(map, `${key}.js`)) {
        return map[`${key}.js`];
      }
    } else if (!key.startsWith('/')) {
      const withDot = `./${key}`;
      if (Object.prototype.hasOwnProperty.call(map, withDot)) return map[withDot];
    }
  }
  return undefined;
}

/**
 * Resolve a file path in the VFS, probing exact path, platform + language
 * extensions, multi-scale React Native assets, and directory index files.
 */
export function resolveFileOrDirInVfs(
  vfs: VfsStore,
  candidatePath: string,
  platform: Platform,
  pkgRoot?: string,
  pkgManifest?: PackageManifest,
): VfsResolveResult {
  let normalized: string;
  try {
    normalized = normalizeVirtualPath(candidatePath);
  } catch {
    return null;
  }

  // Enforce package boundary when resolving within a package
  if (pkgRoot) {
    const normalizedRoot = normalizeVirtualPath(pkgRoot);
    if (normalized !== normalizedRoot && !normalized.startsWith(`${normalizedRoot}/`)) {
      return null;
    }

    // Apply package-level `react-native` / `browser` file remaps if present
    if (pkgManifest && normalized !== normalizedRoot) {
      const rel = `./${normalized.slice(normalizedRoot.length + 1)}`;
      const remapped = lookupPackageFieldRemap(pkgManifest, platform, rel);
      if (remapped === false) {
        return { kind: 'empty' };
      }
      if (typeof remapped === 'string' && remapped !== rel) {
        const target = joinVirtual(normalizedRoot, remapped);
        // Prevent infinite recursion by not passing pkgManifest on remapped lookup
        const resolved = resolveFileOrDirInVfs(vfs, target, platform, normalizedRoot);
        if (resolved) return resolved;
      }
    }
  }

  const extensions = createPlatformExtensions(platform);

  // 1. Check platform-specific variant of an explicit extension first if it's a JS/TS file
  //    e.g. importing `./Foo.js` when `./Foo.ios.js` exists
  const explicitExt = getExtension(normalized);
  if (explicitExt && !isResolvableAssetPath(normalized)) {
    const stem = normalized.slice(0, -(explicitExt.length + 1));
    const platformPrefixes = platform === 'web' ? ['web'] : [platform, 'native'];
    for (const p of platformPrefixes) {
      const platFile = `${stem}.${p}.${explicitExt}`;
      if (vfs.hasFile(platFile)) {
        return { kind: 'file', path: platFile };
      }
    }
  }

  // 2. Exact file match
  if (vfs.hasFile(normalized)) {
    return { kind: 'file', path: normalized };
  }

  // 3. Multi-scale / platform asset resolution (e.g. `icon.png` -> `icon@2x.ios.png`)
  if (isResolvableAssetPath(normalized)) {
    const assetResolved = resolveAssetInVfs(vfs, normalized, platform);
    if (assetResolved) {
      return { kind: 'file', path: assetResolved };
    }
  }

  // 4. Probe platform + language extensions (`candidate.ios.ts`, `candidate.native.js`, `candidate.js`, ...)
  for (const ext of extensions) {
    const withExt = `${normalized}${ext}`;
    if (vfs.hasFile(withExt)) {
      return { kind: 'file', path: withExt };
    }
  }

  // 5. TypeScript ESM convention: importing `./foo.js` when source file is `./foo.ts` or `./foo.tsx`
  if (explicitExt === 'js' || explicitExt === 'mjs' || explicitExt === 'cjs') {
    const stem = normalized.slice(0, -(explicitExt.length + 1));
    for (const ext of extensions) {
      const alt = `${stem}${ext}`;
      if (vfs.hasFile(alt)) {
        return { kind: 'file', path: alt };
      }
    }
  }

  // 6. Directory resolution: nested `package.json` mainFields, then `index<ext>`
  if (vfs.hasDir(normalized)) {
    const nestedPkgJson = vfs.readJson<PackageManifest>(joinVirtual(normalized, 'package.json'));
    if (nestedPkgJson) {
      for (const field of getMainFields(platform)) {
        const entry = nestedPkgJson[field as keyof PackageManifest];
        if (typeof entry === 'string' && entry.length > 0) {
          const target = joinVirtual(normalized, entry);
          if (target !== normalized) {
            const resolved = resolveFileOrDirInVfs(vfs, target, platform, pkgRoot, pkgManifest);
            if (resolved) return resolved;
          }
        }
      }
    }

    for (const ext of extensions) {
      const indexFile = joinVirtual(normalized, `index${ext}`);
      if (vfs.hasFile(indexFile)) {
        return { kind: 'file', path: indexFile };
      }
    }
  }

  return null;
}

function resolveAssetInVfs(vfs: VfsStore, filePath: string, platform: Platform): string | null {
  const dir = dirnameVirtual(filePath);
  const base = basenameVirtual(filePath);
  const type = getExtension(base);
  if (!type) return null;

  const name = base.slice(0, -(type.length + 1));
  const entries = vfs.readdir(dir);
  if (entries.length === 0) return null;

  const map = collectAssetVariants(entries, { name, type, platform });
  const scales = Object.keys(map);
  if (scales.length === 0) return null;

  const preferredKey = map['@1x']
    ? '@1x'
    : scales.sort(
        (a, b) => Number(a.replace(/[^\d.]/g, '')) - Number(b.replace(/[^\d.]/g, '')),
      )[0];

  const chosen = preferredKey ? map[preferredKey]?.name : undefined;
  return chosen ? joinVirtual(dir, chosen) : null;
}

/**
 * Resolve a package root or subpath entry inside its VFS root directory using:
 *   1. `package.json` `exports` field (with RN / web conditions)
 *   2. Direct subpath resolution (for packages without `exports` or deep source paths)
 *   3. `mainFields` (`react-native`, `browser`, `module`, `main`) for root entry
 *   4. Default `index` entry
 */
export function resolvePackageEntryInVfs(
  vfs: VfsStore,
  pkgRoot: string,
  manifest: PackageManifest,
  subpath: string | null,
  platform: Platform,
): VfsResolveResult {
  const normalizedRoot = normalizeVirtualPath(pkgRoot);
  const normalizedSubpath = subpath ? `./${subpath.replace(/^\.\//, '')}` : '.';

  // 1. Check `package.json` `exports` field when present
  if (manifest.exports !== undefined && manifest.exports !== null) {
    const conditions = getExportsConditions(platform);
    try {
      const targets = resolvePackageExports(
        manifest as Record<string, unknown>,
        normalizedSubpath,
        {
          browser: platform === 'web',
          conditions,
          unsafe: true,
        },
      );
      if (targets) {
        for (const target of targets) {
          const candidate = joinVirtual(normalizedRoot, target);
          const resolved = resolveFileOrDirInVfs(vfs, candidate, platform, normalizedRoot, manifest);
          if (resolved) return resolved;
        }
      }
    } catch {
      // Fall through to legacy mainFields / subpath resolution for packages whose
      // `exports` omits a deep subpath (common in older RN packages).
    }
  }

  // 2. Explicit subpath inside package
  if (subpath) {
    const direct = resolveFileOrDirInVfs(
      vfs,
      joinVirtual(normalizedRoot, subpath),
      platform,
      normalizedRoot,
      manifest,
    );
    if (direct) return direct;
    return null;
  }

  // 3. Root entry via `mainFields`
  for (const field of getMainFields(platform)) {
    const entry = manifest[field as keyof PackageManifest];
    if (typeof entry === 'string' && entry.length > 0) {
      const resolved = resolveFileOrDirInVfs(
        vfs,
        joinVirtual(normalizedRoot, entry),
        platform,
        normalizedRoot,
        manifest,
      );
      if (resolved) return resolved;
    }
  }

  // 4. Fallback to `index` in package root
  return resolveFileOrDirInVfs(
    vfs,
    joinVirtual(normalizedRoot, 'index'),
    platform,
    normalizedRoot,
    manifest,
  );
}
