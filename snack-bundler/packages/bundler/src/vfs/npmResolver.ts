import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  BuildLimitError,
  PackageNotFoundError,
  UnsupportedVersionPackageError,
  findVersion,
  isExternalImport,
  isValidNpmPackageName,
  isValidVersionSpecifier,
  normalizeWorkspaceRange,
  parseNpmAlias,
  type PackageManifest,
  type RegistryMetadata,
} from '@snack-bundler/shared';

import { VfsStore, joinVirtual } from './VfsStore.js';
import { extractTarballToVfs } from './tarball.js';

export type RegistryClient = {
  fetchMetadata(packageName: string): Promise<RegistryMetadata>;
  fetchTarball(packageName: string, tarballUrl: string): Promise<ReadableStream<Uint8Array>>;
  fetchBundledSdkVersion(packageName: string, sdkVersion: string): Promise<string | null>;
};

const ALLOWED_TARBALL_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);

/**
 * Direct HTTPS npm registry client for local CLI and e2e tests.
 * Validates all tarball URLs against trusted npm registry hosts.
 */
export class DirectNpmClient implements RegistryClient {
  private readonly registryUrl: string;
  private readonly expoApiUrl: string;
  private readonly sdkModulesCache = new Map<string, Promise<Map<string, string>>>();

  constructor(options: { registryUrl?: string; expoApiUrl?: string } = {}) {
    this.registryUrl = (options.registryUrl ?? 'https://registry.npmjs.org').replace(/\/$/, '');
    this.expoApiUrl = (options.expoApiUrl ?? 'https://api.expo.dev').replace(/\/$/, '');
  }

  async fetchMetadata(packageName: string): Promise<RegistryMetadata> {
    if (!isValidNpmPackageName(packageName)) {
      throw new PackageNotFoundError(`Invalid package name "${packageName}"`);
    }
    const encoded = packageName.startsWith('@')
      ? `@${encodeURIComponent(packageName.slice(1))}`
      : encodeURIComponent(packageName);

    const res = await fetch(`${this.registryUrl}/${encoded}`, {
      headers: {
        Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 404) {
      throw new PackageNotFoundError(`Package "${packageName}" not found in the registry`);
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch metadata for "${packageName}": HTTP ${res.status}`);
    }
    return (await res.json()) as RegistryMetadata;
  }

  async fetchTarball(packageName: string, tarballUrl: string): Promise<ReadableStream<Uint8Array>> {
    const parsed = new URL(tarballUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_TARBALL_HOSTS.has(parsed.hostname)) {
      throw new UnsupportedVersionPackageError(
        `Refusing to fetch tarball for "${packageName}" from untrusted host "${parsed.hostname}"`,
      );
    }

    const res = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to fetch tarball for "${packageName}": HTTP ${res.status}`);
    }
    return res.body;
  }

  async fetchBundledSdkVersion(packageName: string, sdkVersion: string): Promise<string | null> {
    if (!/^\d+\.\d+\.\d+$/.test(sdkVersion)) return null;
    let promise = this.sdkModulesCache.get(sdkVersion);
    if (!promise) {
      promise = (async () => {
        try {
          const res = await fetch(`${this.expoApiUrl}/v2/sdks/${sdkVersion}/native-modules`, {
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return new Map<string, string>();
          const json = (await res.json()) as {
            data?: { npmPackage?: string; versionRange?: string }[];
          };
          const map = new Map<string, string>();
          for (const item of json.data ?? []) {
            if (item.npmPackage && item.versionRange) {
              map.set(item.npmPackage, item.versionRange);
            }
          }
          return map;
        } catch {
          return new Map<string, string>();
        }
      })();
      this.sdkModulesCache.set(sdkVersion, promise);
    }
    const modules = await promise;
    return modules.get(packageName) ?? null;
  }
}

/**
 * Airgapped container registry client that talks exclusively to Cloudflare's
 * WorkerEntrypoint outbound HTTP intercept (`http://npm-proxy.internal`).
 */
export class GatewayNpmClient implements RegistryClient {
  private readonly baseUrl: string;
  private readonly sdkModulesCache = new Map<string, Promise<Map<string, string>>>();

  constructor(baseUrl = 'http://npm-proxy.internal') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async fetchMetadata(packageName: string): Promise<RegistryMetadata> {
    if (!isValidNpmPackageName(packageName)) {
      throw new PackageNotFoundError(`Invalid package name "${packageName}"`);
    }
    const encoded = encodeURIComponent(packageName);
    const res = await fetch(`${this.baseUrl}/meta/${encoded}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) {
      throw new PackageNotFoundError(`Package "${packageName}" not found in the registry`);
    }
    if (!res.ok) {
      throw new Error(`Registry gateway error for "${packageName}": HTTP ${res.status}`);
    }
    return (await res.json()) as RegistryMetadata;
  }

  async fetchTarball(packageName: string, tarballUrl: string): Promise<ReadableStream<Uint8Array>> {
    const parsed = new URL(tarballUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_TARBALL_HOSTS.has(parsed.hostname)) {
      throw new UnsupportedVersionPackageError(
        `Refusing to fetch tarball for "${packageName}" from untrusted host "${parsed.hostname}"`,
      );
    }
    // Forward only the validated pathname (e.g. `/@scope/pkg/-/pkg-1.0.0.tgz`)
    const res = await fetch(`${this.baseUrl}/tarball${parsed.pathname}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Tarball gateway error for "${packageName}": HTTP ${res.status}`);
    }
    return res.body;
  }

  async fetchBundledSdkVersion(packageName: string, sdkVersion: string): Promise<string | null> {
    if (!/^\d+\.\d+\.\d+$/.test(sdkVersion)) return null;
    let promise = this.sdkModulesCache.get(sdkVersion);
    if (!promise) {
      promise = (async () => {
        try {
          const res = await fetch(`${this.baseUrl}/sdk-modules/${sdkVersion}`, {
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return new Map<string, string>();
          const json = (await res.json()) as {
            data?: { npmPackage?: string; versionRange?: string }[];
          };
          const map = new Map<string, string>();
          for (const item of json.data ?? []) {
            if (item.npmPackage && item.versionRange) {
              map.set(item.npmPackage, item.versionRange);
            }
          }
          return map;
        } catch {
          return new Map<string, string>();
        }
      })();
      this.sdkModulesCache.set(sdkVersion, promise);
    }
    const modules = await promise;
    return modules.get(packageName) ?? null;
  }
}

export type ResolverLimits = {
  /** Max distinct unpacked packages per build (default: 200). */
  maxPackages: number;
  /** Max dependency tree depth (default: 20). */
  maxDepth: number;
  /** Max concurrent tarball downloads (default: 12). */
  concurrency: number;
};

const DEFAULT_RESOLVER_LIMITS: ResolverLimits = {
  maxPackages: 200,
  maxDepth: 20,
  concurrency: 12,
};

export type InstalledPackageInfo = {
  /** Unique package key `<name>@<exactVersion>`. */
  key: string;
  /** Virtual root directory `/vfs/pkgs/<name>@<exactVersion>`. */
  rootDir: string;
  manifest: PackageManifest;
};

/**
 * Pure in-memory npm dependency resolver & VFS installer.
 *
 * Replaces `yarn` / `npm` completely:
 * - Never spawns a child process.
 * - Never executes lifecycle scripts or reads `.yarnrc`/`.npmrc`.
 * - Never touches the host filesystem for untrusted packages.
 * - Deduplicates every `<name>@<exactVersion>` once in VFS and stores exact
 *   per-package dependency edges (supporting diamond deps without hoisting bugs).
 */
export class InMemoryPackageManager {
  readonly vfs: VfsStore;
  private readonly client: RegistryClient;
  private readonly limits: ResolverLimits;
  private readonly peerExternals: Set<string>;
  private readonly sdkVersion?: string;

  /** Memoized registry metadata fetches. */
  private readonly metadataCache = new Map<string, Promise<RegistryMetadata>>();
  /** Unpacked packages keyed by `<name>@<exactVersion>`. */
  private readonly installed = new Map<string, InstalledPackageInfo>();
  /** In-flight package installations keyed by `<name>@<exactVersion>`. */
  private readonly installing = new Map<string, Promise<InstalledPackageInfo>>();
  /** Per-package dependency map: `pkgKey -> Map<importedDepName, resolvedPkgKey>`. */
  private readonly depGraph = new Map<string, Map<string, string>>();
  /** Root package key after `installRoot`. */
  private rootKey: string | null = null;
  /** Root package manifest (retains original `dependencies`/`devDependencies` for lazy fallbacks). */
  private rootManifest: PackageManifest | null = null;
  private readonly externalDependencies: Record<string, string | null>;

  /** Baked-in `@babel/runtime` key when preloaded from the trusted container image. */
  private babelRuntimeKey: string | null = null;

  constructor(options: {
    client: RegistryClient;
    vfs?: VfsStore;
    peerExternals?: Iterable<string>;
    externalDependencies?: Record<string, string | null>;
    sdkVersion?: string;
    limits?: Partial<ResolverLimits>;
  }) {
    this.client = options.client;
    this.vfs = options.vfs ?? new VfsStore();
    this.peerExternals = new Set(options.peerExternals ?? []);
    this.externalDependencies = options.externalDependencies ?? {};
    this.sdkVersion = options.sdkVersion;
    this.limits = { ...DEFAULT_RESOLVER_LIMITS, ...options.limits };
  }

  getRootPackage(): InstalledPackageInfo {
    if (!this.rootKey) {
      throw new Error('Root package has not been installed');
    }
    return this.installed.get(this.rootKey)!;
  }

  getPackageByKey(pkgKey: string): InstalledPackageInfo | undefined {
    return this.installed.get(pkgKey);
  }

  /**
   * Determine which installed package owns a virtual file path `/vfs/pkgs/<key>/...`.
   */
  findOwnerPackageKey(virtualFilePath: string): string | null {
    const prefix = '/vfs/pkgs/';
    if (!virtualFilePath.startsWith(prefix)) return null;
    const rest = virtualFilePath.slice(prefix.length);
    const parts = rest.split('/');
    // Scoped package key is `@scope/name@version` (2 segments), unscoped is `name@version` (1 segment)
    const key = rest.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    return key && this.installed.has(key) ? key : null;
  }

  /**
   * Preload the container's own trusted `@babel/runtime` into the VFS so packages
   * referencing `@babel/runtime/helpers/...` resolve instantly with zero network calls.
   */
  preloadTrustedBabelRuntime(): void {
    if (this.babelRuntimeKey) return;
    try {
      const req = createRequire(import.meta.url);
      const pkgJsonPath = req.resolve('@babel/runtime/package.json');
      const runtimeDir = path.dirname(pkgJsonPath);
      const manifest = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as PackageManifest;
      const key = `@babel/runtime@${manifest.version}`;
      const rootDir = `/vfs/pkgs/${key}`;

      const walk = (diskDir: string, vfsDir: string) => {
        for (const entry of fs.readdirSync(diskDir, { withFileTypes: true })) {
          const fullDisk = path.join(diskDir, entry.name);
          const fullVfs = joinVirtual(vfsDir, entry.name);
          if (entry.isDirectory()) {
            walk(fullDisk, fullVfs);
          } else if (entry.isFile()) {
            this.vfs.writeFile(fullVfs, fs.readFileSync(fullDisk));
          }
        }
      };

      walk(runtimeDir, rootDir);
      this.installed.set(key, { key, rootDir, manifest });
      this.depGraph.set(key, new Map());
      this.babelRuntimeKey = key;
    } catch {
      // Fallback: will resolve `@babel/runtime` from registry if needed
    }
  }

  /**
   * Install the root package into the VFS and prefetch its 1-hop direct
   * non-external dependencies in parallel. Transitive and subpath-imported
   * dependencies are fetched strictly on demand during `esbuild` resolution so
   * unused transitive subtrees (e.g. `metro` under `react-native`) are never
   * downloaded or parsed.
   */
  async installRoot(pkg: PackageManifest): Promise<InstalledPackageInfo> {
    this.preloadTrustedBabelRuntime();
    this.rootManifest = pkg;

    const info = await this.installPackageManifest(pkg);
    this.rootKey = info.key;

    const rootDeps = this.depGraph.get(info.key)!;
    if (this.babelRuntimeKey && !rootDeps.has('@babel/runtime')) {
      rootDeps.set('@babel/runtime', this.babelRuntimeKey);
    }

    // 1-hop parallel prefetch of root's direct non-external production dependencies
    const directDeps: [string, string][] = [];
    for (const [depName, depRange] of Object.entries(info.manifest.dependencies ?? {})) {
      if (isExternalImport(depName, this.peerExternals)) continue;
      if (depName === '@babel/runtime' && this.babelRuntimeKey) {
        rootDeps.set('@babel/runtime', this.babelRuntimeKey);
        continue;
      }
      directDeps.push([depName, depRange]);
    }

    const concurrency = Math.max(1, this.limits.concurrency);
    for (let i = 0; i < directDeps.length; i += concurrency) {
      const batch = directDeps.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async ([depName, depRange]) => {
          const child = await this.resolveAndInstallSpec(depName, depRange);
          return [depName, child.key] as const;
        }),
      );
      for (const [depName, childKey] of results) {
        rootDeps.set(depName, childKey);
      }
    }

    return info;
  }

  /**
   * Resolve a bare package import (e.g. `lodash` or `react-native-web`) from
   * `fromPkgKey` purely on demand. Uses `fromPkgKey`'s own declared version
   * range first (supporting diamond dependencies with zero hoisting bugs), then
   * falls back to root / SDK / `*` ranges for undeclared or subpath-imported deps.
   */
  async resolveDependencyPackage(
    fromPkgKey: string | null,
    depName: string,
    options: { allowLazyInstall: boolean },
  ): Promise<InstalledPackageInfo | null> {
    // 1. Already-resolved direct dependency edge of the importing package
    if (fromPkgKey) {
      const directKey = this.depGraph.get(fromPkgKey)?.get(depName);
      if (directKey) {
        return this.installed.get(directKey) ?? null;
      }
    }

    // 2. Self-import (a package importing itself by name)
    const fromPkg = fromPkgKey ? this.installed.get(fromPkgKey) : undefined;
    if (fromPkg && fromPkg.manifest.name === depName) {
      return fromPkg;
    }

    // 3. Built-in trusted `@babel/runtime`
    if (depName === '@babel/runtime' && this.babelRuntimeKey) {
      if (fromPkgKey) {
        this.depGraph.get(fromPkgKey)?.set(depName, this.babelRuntimeKey);
      }
      return this.installed.get(this.babelRuntimeKey) ?? null;
    }

    // 4. Check the importing package's own `dependencies` / `optionalDependencies`
    //    before falling back to hoisted/root copies (preserves diamond dep versions)
    const declaredRange =
      fromPkg?.manifest.dependencies?.[depName] ??
      fromPkg?.manifest.optionalDependencies?.[depName];
    if (declaredRange) {
      const child = await this.resolveAndInstallSpec(depName, declaredRange);
      if (fromPkgKey) {
        this.depGraph.get(fromPkgKey)?.set(depName, child.key);
      }
      return child;
    }

    // 5. Root package self-match or root's direct dependency (hoisted fallback)
    if (this.rootKey) {
      const rootPkg = this.installed.get(this.rootKey);
      if (rootPkg && rootPkg.manifest.name === depName) {
        return rootPkg;
      }
      const rootDepKey = this.depGraph.get(this.rootKey)?.get(depName);
      if (rootDepKey) {
        return this.installed.get(rootDepKey) ?? null;
      }
    }

    // 6. Any already-installed package matching `depName` (hoisting fallback)
    for (const info of this.installed.values()) {
      if (info.manifest.name === depName) {
        return info;
      }
    }

    if (!options.allowLazyInstall || !isValidNpmPackageName(depName)) {
      return null;
    }

    // 7. On-demand install of undeclared dependency or subpath-imported external package
    let versionSpec = '*';
    if (fromPkg?.manifest.peerDependencies?.[depName]) {
      const peerSpec = fromPkg.manifest.peerDependencies[depName]!;
      if (isValidVersionSpecifier(peerSpec)) {
        versionSpec = peerSpec;
      }
    } else if (this.rootManifest?.dependencies?.[depName]) {
      versionSpec = this.rootManifest.dependencies[depName]!;
    } else if (this.externalDependencies[depName]) {
      versionSpec = this.externalDependencies[depName]!;
    } else if (this.rootManifest?.devDependencies?.[depName]) {
      const devSpec = this.rootManifest.devDependencies[depName]!;
      if (isValidVersionSpecifier(devSpec)) {
        versionSpec = devSpec;
      }
    } else if (this.sdkVersion) {
      const sdkVer = await this.client.fetchBundledSdkVersion(depName, this.sdkVersion);
      if (sdkVer && isValidVersionSpecifier(sdkVer)) {
        versionSpec = sdkVer;
      }
    }

    const installed = await this.resolveAndInstallSpec(depName, versionSpec);
    if (fromPkgKey) {
      this.depGraph.get(fromPkgKey)?.set(depName, installed.key);
    }
    return installed;
  }

  private getMetadata(packageName: string): Promise<RegistryMetadata> {
    let cached = this.metadataCache.get(packageName);
    if (!cached) {
      cached = this.client.fetchMetadata(packageName);
      this.metadataCache.set(packageName, cached);
    }
    return cached;
  }

  private async resolveAndInstallSpec(
    importedName: string,
    rawRange: string,
  ): Promise<InstalledPackageInfo> {
    if (!isValidVersionSpecifier(rawRange)) {
      throw new UnsupportedVersionPackageError(
        `Snack Bundler does not support non-semver version references, found: "${importedName}" = "${rawRange}".`,
      );
    }

    const alias = parseNpmAlias(rawRange);
    const registryPkgName = alias ? alias.targetPackage : importedName;
    const range = normalizeWorkspaceRange(alias ? alias.range : rawRange);

    const meta = await this.getMetadata(registryPkgName);
    const { version } = findVersion(registryPkgName, meta, range);
    const manifest = meta.versions[version];
    if (!manifest) {
      throw new PackageNotFoundError(`Version "${version}" of "${registryPkgName}" not found`);
    }

    return this.installPackageManifest(manifest);
  }

  private installPackageManifest(manifest: PackageManifest): Promise<InstalledPackageInfo> {
    const key = `${manifest.name}@${manifest.version}`;
    const existing = this.installed.get(key);
    if (existing) {
      return Promise.resolve(existing);
    }

    const inFlight = this.installing.get(key);
    if (inFlight) {
      return inFlight;
    }

    if (this.installed.size + this.installing.size >= this.limits.maxPackages) {
      throw new BuildLimitError(
        `Package dependency graph exceeded the maximum of ${this.limits.maxPackages} packages.`,
      );
    }

    const promise = this.doInstallPackageManifest(key, manifest);
    this.installing.set(key, promise);
    promise.finally(() => {
      this.installing.delete(key);
    });
    return promise;
  }

  private async doInstallPackageManifest(
    key: string,
    manifest: PackageManifest,
  ): Promise<InstalledPackageInfo> {
    const rootDir = `/vfs/pkgs/${key}`;
    const tarballUrl = manifest.dist?.tarball;
    if (!tarballUrl) {
      throw new PackageNotFoundError(`Package "${key}" has no tarball URL in registry metadata`);
    }

    const stream = await this.client.fetchTarball(manifest.name, tarballUrl);
    await extractTarballToVfs({
      source: stream,
      vfs: this.vfs,
      mountRoot: rootDir,
      integrity: {
        integrity: manifest.dist?.integrity,
        shasum: manifest.dist?.shasum,
      },
    });

    // Prefer the unpacked `package.json` from the tarball for exports/main/browser fields,
    // falling back to registry metadata if missing.
    const unpackedPkgJson = this.vfs.readJson<PackageManifest>(joinVirtual(rootDir, 'package.json'));
    const effectiveManifest: PackageManifest = {
      ...manifest,
      ...(unpackedPkgJson ?? {}),
      name: manifest.name,
      version: manifest.version,
      dist: manifest.dist,
    };

    const info: InstalledPackageInfo = { key, rootDir, manifest: effectiveManifest };
    this.installed.set(key, info);
    this.depGraph.set(key, new Map());
    return info;
  }
}
