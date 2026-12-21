import path from 'path';
import {
  createRegistry,
  createResources,
  installFsOverlay,
  type Registry,
  type Resources,
  type UnpackOptions,
} from 'smolpm';

import { installAndMount, type InstalledPackage } from './installDependencies';
import * as settings from '../../../shared/settings';
import logger from '../../../shared/logger';
import { Package } from '../../../shared/types';

// Bump SMOLPM_UNPACK_DISK_VERSION whenever defaultUnpackFilter changes so warm store caches invalidate.
export const SMOLPM_UNPACK_DISK_VERSION = 'snackager-filter-v3';

let sharedResources: Resources | undefined;

export interface InstallPackageOptions {
  storeDir?: string;
  registryUrl?: string;
  registry?: Registry;
  resources?: Resources;
  unpack?: UnpackOptions;
}

export default async function installPackage(
  pkg: Pick<Package, 'name' | 'version' | 'dependencies'>,
  options: InstallPackageOptions = {},
): Promise<InstalledPackage> {
  installFsOverlay();

  const deps: Record<string, string> = {
    [pkg.name]: pkg.version,
  };
  if (pkg.name !== '@babel/runtime' && !pkg.dependencies?.['@babel/runtime']) {
    deps['@babel/runtime'] = require('@babel/runtime/package.json').version;
  }

  logger.info(
    { pkg: { name: pkg.name, version: pkg.version }, dependencies: Object.keys(deps) },
    `installing with smolpm, dependencies: ${Object.keys(deps).join(', ')}`,
  );

  const storeDir = options.storeDir ?? path.join(settings.tmpdir, '.smolpm-store');
  const resources = options.resources ?? (sharedResources ??= createResources());
  const unpack: UnpackOptions = options.unpack ?? {
    filter: defaultUnpackFilter,
    diskVersion: SMOLPM_UNPACK_DISK_VERSION,
  };
  const registry =
    options.registry ??
    createRegistry({
      url: options.registryUrl ?? settings.registry,
      resources,
    });

  const extraDeps = new Set([pkg.name]);
  const { view, mountRoot, cwd } = await installAndMount(deps, {
    registry,
    storeDir,
    resources,
    unpack,
    extraDeps,
    packageName: pkg.name,
  });

  return {
    view,
    mountRoot,
    cwd,
    storeDir,
    registry,
    deps,
    extraDeps,
    packageName: pkg.name,
    resources,
    unpack,
  };
}

export function defaultUnpackFilter(entryPath: string): boolean {
  const parts = entryPath.split('/');
  if (parts.length > 1 && isNativeArtifactDir(parts[0].toLowerCase())) {
    return false;
  }

  for (let i = 0; i < parts.length - 1; i++) {
    const dir = parts[i].toLowerCase();
    const dot = dir.lastIndexOf('.');
    if (dot !== -1 && isNativeBundleDirExt(dir.slice(dot))) {
      return false;
    }
  }

  const basename = parts[parts.length - 1].toLowerCase();
  const dot = basename.lastIndexOf('.');
  return dot === -1 || !isNonRuntimeExt(basename.slice(dot));
}

function isNativeArtifactDir(dir: string): boolean {
  switch (dir) {
    case 'prebuilds':
    case 'local-maven-repo':
      return true;
    default:
      return false;
  }
}

function isNativeBundleDirExt(ext: string): boolean {
  switch (ext) {
    case '.xcframework':
    case '.framework':
    case '.dsym':
    case '.xcodeproj':
    case '.xcworkspace':
      return true;
    default:
      return false;
  }
}

function isNonRuntimeExt(ext: string): boolean {
  switch (ext) {
    // Docs, sourcemaps, and TypeScript incremental build info
    case '.map':
    case '.md':
    case '.markdown':
    case '.tsbuildinfo':
      return true;
    // Compiled native binaries and platform archives
    case '.node':
    case '.a':
    case '.so':
    case '.dylib':
    case '.dll':
    case '.exe':
    case '.lib':
    case '.o':
    case '.obj':
    case '.aar':
    case '.jar':
    case '.dex':
    case '.apk':
    case '.ipa':
      return true;
    // Embedded tarballs and archives
    case '.tar':
    case '.tgz':
    case '.gz':
    case '.bz2':
    case '.xz':
    case '.zst':
    case '.zip':
      return true;
    // Native source and build files
    case '.c':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.h':
    case '.hh':
    case '.hpp':
    case '.hxx':
    case '.m':
    case '.mm':
    case '.swift':
    case '.kt':
    case '.kts':
    case '.java':
    case '.gradle':
    case '.podspec':
    case '.plist':
    case '.pbxproj':
    case '.cmake':
    case '.gyp':
    case '.gypi':
    case '.xcconfig':
    case '.modulemap':
    case '.pch':
    case '.sln':
    case '.vcxproj':
    case '.props':
    case '.targets':
    case '.storyboard':
    case '.xib':
    case '.xcprivacy':
      return true;
    default:
      return false;
  }
}
