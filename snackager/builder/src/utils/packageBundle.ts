import { randomUUID } from 'crypto';
import enhancedResolve from 'enhanced-resolve';
import fs from 'fs';
import _ from 'lodash';
import MemoryFS from 'memory-fs';
import os from 'os';
import path from 'path';
import semver from 'semver';
import { PackageNotFoundError, UnsupportedSpecifierError } from 'smolpm';
import validate from 'validate-npm-package-name';
import webpack from 'webpack';
import ResolverFactory from 'webpack/lib/ResolverFactory';

import installDependencies, { type InstalledPackage } from './installDependencies';
import {
  isValidVersionSpecifier,
  normalizeVersionSpecifier,
} from '../../../shared/versionSpecifier';
import { ModuleCompileError } from '../bundler/StopOnBuildFailurePlugin';
import { isExternal } from '../../../shared/externals';
import { getFirebaseBundle } from '../../../shared/firebase';
import getResolverConfig, { getMainFields, useNativeExports } from '../bundler/getResolverConfig';
import makeConfig, { bareNodeBuiltins } from '../bundler/makeConfig';
import { UnbundleablePackageError, UnsupportedVersionPackageError } from '../../../shared/errors';
import logger from '../../../shared/logger';
import { Package } from '../../../shared/types';

type UnsafeOptions = {
  pkg: Package;
  cwd?: string;
  deep?: string | null;
  base: string;
  externals: string[]; // array of peerDependencies. e.g. `["graphql"]`
  platforms: string[];
  installed?: InstalledPackage;
  noxcturnal?: boolean;
  babelCacheDirectory: string;
  minifiedSources: Map<string, webpack.sources.Source>;
};

type Options = {
  pkg: Package;
  cwd?: string;
  deep?: string | null;
  base: string;
  scopedBase?: string;
  externalDependencies: { [key: string]: string | null };
  platforms: string[];
  nativeModules?: Record<string, string> | null;
  installed?: InstalledPackage;
  noxcturnal?: boolean;
};

export type BundleOutput = {
  files: { [key: string]: { [key: string]: Buffer } };
  sdkDependent: boolean;
};

type ResolvedEntry = {
  platform: string;
  entry: string;
  error?: Error | null;
};

async function packageBundleUnsafe({
  pkg,
  cwd,
  deep,
  externals,
  platforms,
  base,
  installed,
  noxcturnal,
  babelCacheDirectory,
  minifiedSources,
}: UnsafeOptions): Promise<{ [key: string]: { [key: string]: Buffer } }> {
  const packageDir = installed?.cwd ?? cwd;
  if (!packageDir) {
    throw new Error(`Missing package directory for "${pkg.name}@${pkg.version}".`);
  }
  const mountRoot = installed?.mountRoot ?? packageDir;
  const content = await fs.promises.readFile(path.join(packageDir, 'package.json'), 'utf8');
  const packageJson = JSON.parse(content);
  const request = deep ? `${pkg.name}/${deep}` : pkg.name;

  const entryPath = path.join(packageDir, deep ?? '');
  let entries = await Promise.all(platforms.map((platform) => resolveEntry(platform, entryPath)));
  const fromExports = packageJson.exports && entries.every(({ error }) => error);
  if (fromExports) {
    entries = await Promise.all(
      platforms.map((platform) => resolveEntry(platform, packageDir, request)),
    );
  }
  const [invalidEntries, validEntries] = _.partition(entries, 'error');

  if (!validEntries.length) {
    // The runtime rejects an empty response body. Export an empty namespace so a Snack can
    // load the root alongside the subpaths that contain the implementation.
    if (!deep && exportsOnlySubpaths(packageJson)) {
      logger.info({ pkg, platforms }, `the package exports only subpaths, so its root is empty`);
      const bundle = Buffer.from(`exports[${JSON.stringify(pkg.name)}] = {};`);
      return Object.fromEntries(platforms.map((platform) => [platform, { 'bundle.js': bundle }]));
    }
    try {
      const file = path.join(packageDir, packageJson.types || packageJson.typings || 'index');
      await fs.promises.stat(file.endsWith('.d.ts') ? file : `${file}.d.ts`);
      logger.warn(
        { pkg, platforms },
        `no valid entry found, assuming this is a TypeScript definition package`,
      );
      return platforms.reduce(
        (acc, platform) => ({
          ...acc,
          [platform]: '',
        }),
        {},
      );
    } catch (err) {
      const resolutionError = entries[0]?.error;
      if (resolutionError) {
        throw new UnbundleablePackageError(resolutionError.message, { cause: resolutionError });
      }
      throw err;
    }
  }

  // Warn about entries that could not be resolved
  if (invalidEntries.length) {
    logger.warn(
      { pkg, platforms },
      `entry for platforms "${invalidEntries
        .map(({ platform }) => platform)
        .join(', ')}" could not be found. Proceeding with platforms "${validEntries
        .map(({ platform }) => platform)
        .join(', ')}".`,
    );
  }

  const firebase = getFirebaseBundle(pkg.name, pkg.version, deep);
  // An older API can send jobs to a newer builder during deployment. Only emit requires that
  // the API lists as peers, since the runtime resolves them from the Snack's dependencies.
  const shareFirebase =
    firebase && Object.values(firebase.externals).every(([peer]) => externals.includes(peer));
  // Keep one copy of each asset, in one platform's folder, and load it from there on every platform.
  // Choose the platform by name, since the API lists platforms in an order that varies.
  const [assetPlatform] = validEntries.map(({ platform }) => platform).sort();
  const assets = {
    path: `/${assetPlatform}/assets`,
    publicPath: `${base}-${assetPlatform}/assets`,
  };
  const configs = validEntries.map(({ entry, platform }, index) => ({
    // Compile the platforms one after another, so each reuses the Babel output of the ones before
    name: platform,
    dependencies: index ? [validEntries[index - 1].platform] : undefined,
    ...makeConfig({
      root: mountRoot,
      packageRoot: packageDir,
      entry,
      output: {
        path: `/${platform}`,
        filename: 'bundle.js',
        library: request,
        publicPath: `${base}-${platform}/`,
      },
      assets,
      externals,
      firebase: shareFirebase ? firebase : undefined,
      platform,
      // An install can change which export target resolves, so allow retries even for a failed entry
      entryRequest: fromExports
        ? undefined
        : (deep ??
          getMainFields(platform)
            .map((field) => packageJson[field])
            .find((value) => typeof value === 'string' && value.length) ??
          'index'),
      // The reanimated2 plugin scans the package for worklets and converts
      // them so they can be executed directly on the UI thread.
      // This is currently only done for the reanimated package itsself, but
      // in the future third-party packages may also contain worklets that would
      // need to be converted.
      reanimatedPlugin:
        (pkg.name === 'react-native-reanimated' && semver.major(pkg.version) >= 2) ||
        pkg.name === 'moti' ||
        pkg.name.startsWith('@motify/') ||
        externals.includes('react-native-reanimated'),

      // Enable `require.context` and special environment variables replacements for Expo Router
      expoRouterPlugin: pkg.name.startsWith('expo-router'),
      noxcturnal,
      babelCacheDirectory,
      minifiedSources,
    }),
  }));

  logger.info(
    {
      pkg,
      packageJson: {
        ...packageJson,
        keywords: undefined,
        scripts: undefined,
      },
      platforms,
    },
    `creating bundle with webpack`,
  );

  const compiler = webpack(configs);
  if (installed) {
    for (const childCompiler of compiler.compilers) {
      childCompiler.inputFileSystem = fs as any;
    }
  }
  const memoryFs = new MemoryFS();
  compiler.outputFileSystem = memoryFs;

  let stats: webpack.MultiStats;

  try {
    stats = await new Promise((resolve, reject) =>
      compiler.run((err, stats) => {
        if (err) {
          reject(err);
        } else {
          resolve(stats!);
        }
      }),
    );
  } catch (error) {
    if (!(error instanceof ModuleCompileError)) {
      logger.error({ error }, 'error running compiler');
    }
    throw error;
  } finally {
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }

  const errors = stats.toJson({ all: false, errors: true }).errors!;

  if (errors.length) {
    throw new UnbundleablePackageError(errors.map((error) => error.message).join('\n'));
  }

  logger.info({ pkg }, `bundle generated`);

  const list = (
    root: string,
    items: { [key: string]: Buffer },
    replace: RegExp | string,
  ): { [key: string]: Buffer } => {
    memoryFs.readdirSync(root).forEach((name) => {
      const stat = memoryFs.statSync(path.join(root, name));

      if (stat.isDirectory()) {
        list(path.join(root, name), items, replace);
      } else {
        const key = `${root}/${name}`.replace(replace, '');
        items[key] = memoryFs.readFileSync(path.join(root, name));

        // Remove internal directory paths encoded by certain plugins like reanimated2
        if (name.endsWith('.js')) {
          const code = items[key].toString('utf8');
          const stripped =
            mountRoot === packageDir
              ? code.split(packageDir).join('')
              : code.split(packageDir).join('').split(mountRoot).join('');
          items[key] = Buffer.from(stripped, 'utf8');
        }
      }
    });

    return items;
  };

  const files = validEntries.reduce(
    (acc, { platform }) => ({
      ...acc,
      [platform]: list(path.join('/', platform), {}, new RegExp(`^/${platform}/`)),
    }),
    {},
  );

  return files;
}

export default async function packageBundle(
  options: Options,
): Promise<{ [key: string]: { [key: string]: Buffer } }> {
  return (await packageBundleWithScope(options)).files;
}

export async function packageBundleWithScope(options: Options): Promise<BundleOutput> {
  // Share Babel's output and minified scripts between platforms and attempts. babel-loader creates
  // the folder on its first write.
  const babelCacheDirectory = path.join(os.tmpdir(), `snackager-babel-${randomUUID()}`);
  try {
    return await bundleWithRetries(options, babelCacheDirectory, new Map());
  } finally {
    await fs.promises
      .rm(babelCacheDirectory, { recursive: true, force: true })
      .catch((e) =>
        logger.warn({ error: e, babelCacheDirectory }, 'could not remove the Babel cache folder'),
      );
  }
}

function needsLegacyRuntime(message: string, root: string): boolean {
  const runtime = path.join(root, 'node_modules/@babel/runtime');
  const missingHelper =
    /^Module not found: Error: Package path \.\/helpers\/(?:esm\/)?(?:slicedToArrayLoose|iterableToArrayLimitLoose|AsyncGenerator) is not exported from package (.+?) \(see exports field in /gm;
  for (const match of message.matchAll(missingHelper)) {
    if (match[1] === runtime) return true;
  }
  return false;
}

async function bundleWithRetries(
  {
    pkg,
    cwd,
    deep,
    externalDependencies,
    platforms,
    base,
    scopedBase,
    nativeModules,
    installed,
    noxcturnal,
  }: Options,
  babelCacheDirectory: string,
  minifiedSources: Map<string, webpack.sources.Source>,
): Promise<BundleOutput> {
  let externals = Object.keys(externalDependencies);
  const logMetadata = { pkg };
  const initialPlatforms = platforms;
  let installedDependencies: string[] = [];
  let sdkDependent = false;

  // Scope the result even when this SDK omits a version. Another SDK may supply it.
  function sdkVersion(name: string): string | undefined {
    sdkDependent = true;
    if (nativeModules === null) {
      throw new UnbundleablePackageError('The SDK version lookup failed. Retry the build.', {
        retryable: true,
      });
    }
    return nativeModules && Object.hasOwn(nativeModules, name) ? nativeModules[name] : undefined;
  }

  for (let i = 0; i < 10; i++) {
    try {
      const files = await packageBundleUnsafe({
        pkg,
        cwd,
        deep,
        externals,
        platforms,
        base: sdkDependent && scopedBase ? scopedBase : base,
        installed,
        noxcturnal,
        babelCacheDirectory,
        minifiedSources,
      });
      initialPlatforms.forEach((platform) => {
        if (!files[platform]) {
          files[platform] = { 'bundle.js': Buffer.alloc(0) };
        }
      });
      return { files, sdkDependent };
    } catch (e) {
      if (e instanceof ModuleCompileError) {
        throw e;
      }
      const inferredBuiltins = new Set<string>();
      try {
        // A lot of packages have a missing peerDep.
        // For example 'react-native-responsive-grid@0.32.4' has a dependency
        // on prop-types but no peerDep listed in package.json. We try to catch
        // these errors and then list those dependencies as a Webpack external
        // (https://webpack.js.org/configuration/externals/). This means that it
        // waits until runtime to resolve the invalid import, which should
        // be closer to matching the behavior in a standard RN project.
        const errorMessage = e.message;
        if (errorMessage) {
          // Babel 7.24.7 removed three helpers used by precompiled packages. Only
          // retry for the runtime we injected at the install root. extraDeps includes
          // the requested package and every dependency added on a retry.
          if (
            installed &&
            installed.deps['@babel/runtime'] &&
            !installed.extraDeps.has('@babel/runtime') &&
            needsLegacyRuntime(errorMessage, installed.mountRoot)
          ) {
            await installDependencies(pkg, installed, { '@babel/runtime': '7.24.6' });
            continue;
          }

          const regex = /Module not found: Error: Can't resolve '(\S+)'/g;
          let match: RegExpExecArray | null = null;
          const matches: string[] = [];
          while ((match = regex.exec(e.message)) != null) {
            matches.push(match[1]);
          }
          const packageUsesSources: { [key: string]: boolean } = {};
          const missingPackages = _.uniq(
            _.uniq(matches).map((module) => {
              // Parse the package-name from the import (e.g. "react-native-web/src/modules" => "react-native-web")
              const comps = module.split('/');
              const packageName =
                module.startsWith('@') && comps.length >= 2 ? `${comps[0]}/${comps[1]}` : comps[0];
              const result = validate(packageName);
              if (!result.validForNewPackages && !result.validForOldPackages) {
                throw new UnbundleablePackageError(
                  `Invalid module ${module} - ${e.message.split('\n')[0]}`,
                );
              }

              if (installedDependencies.includes(packageName)) {
                throw new UnbundleablePackageError(
                  `Cannot resolve module ${module} after installing it as a dependency`,
                );
              }

              // When the import contains more than just the package-name (e.g. "react-native-web/src/modules/normalizeColor"),
              // then we need to install the package as a dependency so the import can be resolved using the source-code of the package.
              if (comps.length > (module.startsWith('@') ? 2 : 1)) {
                packageUsesSources[packageName] = true;
              }
              return packageName;
            }),
          );

          if (missingPackages.length) {
            const missingDependencies: Record<string, string> = {};
            externals = [...externals];
            for (const packageName of missingPackages) {
              // Install all missing packages that either require the source-code
              // to be present, or which are not marked as external
              if (
                packageUsesSources[packageName] ||
                (!externals.includes(packageName) && !isExternal(packageName))
              ) {
                const version = resolveMissingDependencyVersion(
                  pkg,
                  externalDependencies,
                  sdkVersion,
                  packageName,
                );

                if (version === null) {
                  // A trailing slash, as in "buffer/", explicitly requests an npm package
                  if (!packageUsesSources[packageName] && bareNodeBuiltins.has(packageName)) {
                    inferredBuiltins.add(packageName);
                  }
                  logger.warn(
                    logMetadata,
                    `Dependency found on "${packageName}" that is required for bundling, but its version is not defined in package.json. Using "*" instead.`,
                  );
                }
                missingDependencies[packageName] = version ?? '*';
              }

              // Update the externals for the webpack bundler
              if (!externals.includes(packageName) && isExternal(packageName)) {
                externals.push(packageName);
              }
            }

            // Install dependencies and re-try bundling
            if (Object.keys(missingDependencies).length) {
              await installDependencies(pkg, installed, missingDependencies);
              installedDependencies = [
                ...installedDependencies,
                ...Object.keys(missingDependencies),
              ];
            }
          } else {
            // Bundling failed and no "Missing modules" were found
            throw e;
          }
        } else {
          // No error.message
          throw e;
        }
      } catch (err) {
        // A failed SDK lookup is temporary, so do not publish a build without web because of it
        const lookupFailed = sdkDependent && nativeModules === null;
        // Not all packages bundle correctly on the web platform.
        // An example is "react-native-screens/native-stack" which imports
        // "react-native/Libraries/ReactNative/AppContainer". This import depends on
        // "../../Utilities/Platform.ios.js" or "../../Utilities/Platform.android.js",
        // but fails to resolve on web. When bundling for web fails, continue with
        // the other platforms.
        if (
          !lookupFailed &&
          e.message.includes('.web.') &&
          platforms.includes('web') &&
          platforms.length > 1
        ) {
          platforms = platforms.filter((platform) => platform !== 'web');
          logger.warn(
            logMetadata,
            `An error occured "${
              err.message.split('\n')[0]
            }" when bundling the "web" platform. Proceeding with platforms "${platforms.join(
              ', ',
            )}".`,
          );
        } else {
          if (
            err instanceof UnbundleablePackageError ||
            err instanceof UnsupportedVersionPackageError ||
            err instanceof UnsupportedSpecifierError
          ) {
            throw err;
          }
          // Give npm shims a chance to resolve. A missing declared package may still be propagating.
          if (err instanceof PackageNotFoundError && inferredBuiltins.has(err.packageName)) {
            throw new UnbundleablePackageError(
              `Snack cannot bundle "${pkg.name}" because it imports the Node.js built-in "${err.packageName}". Use a package that supports React Native or the web.`,
              { cause: err },
            );
          }
          // Preserve the 422 response, but retry failed SDK lookups and dependency installs sooner
          throw new UnbundleablePackageError(err.message, {
            cause: err,
            retryable: true,
          });
        }
      }
    }
  }

  // Abort when the bundler takes many cycles to complete.
  // This is a fail-safe situation in case the installation of dependencies
  // does not resolve the "Missing modules" reported by the bundler.
  throw new UnbundleablePackageError('Bundling failed, too many cycles');
}

function resolveMissingDependencyVersion(
  pkg: Package,
  externalDependencies: { [key: string]: string | null },
  sdkVersion: (name: string) => string | undefined,
  packageName: string,
): string | null {
  // Optional dependencies override regular dependencies. An empty range also declares a package.
  const declared = pkg.optionalDependencies?.[packageName] ?? pkg.dependencies?.[packageName];
  if (declared !== undefined) {
    return declared;
  }
  if (packageName === 'react-dom') {
    // React DOM's renderer checks for the exact React version that the runtime provides
    const renderer = sdkVersion(packageName);
    if (renderer) {
      return renderer;
    }
  }
  if (packageName === 'react-native') {
    const sdkReactNative = sdkVersion(packageName);
    if (sdkReactNative && semver.gte(semver.minVersion(sdkReactNative)!, '0.81.0')) {
      // Match the React Native that the app runs. SDK 53 and older are left out because
      // `processColor` in their versions does not build for web, and smolpm cannot install
      // those of SDK 52 and 53.
      return sdkReactNative;
    }
  }
  // A peer suggestion can name a range boundary that was never published
  const external = externalDependencies[packageName];
  if (external != null) {
    return normalizeVersionSpecifier(pkg.peerDependencies?.[packageName] ?? external);
  }
  const version = pkg.devDependencies?.[packageName];
  if (version !== undefined) {
    if (!isValidVersionSpecifier(version)) {
      throw new UnsupportedVersionPackageError(
        `Snack does not support non-semver version references, found: "${packageName}" = "${version}".`,
      );
    }
    return version;
  }
  return sdkVersion(packageName) ?? null;
}

function resolveEntry(
  platform: string,
  directory: string,
  request?: string,
): Promise<ResolvedEntry> {
  const options = { ...getResolverConfig(platform), fileSystem: fs };
  return new Promise((resolve) => {
    const done = (error?: Error | null, entry = ''): void => resolve({ platform, entry, error });
    if (!request) {
      // Keep enhanced-resolve 4 for paths. Version 5 skips main fields set to "./".
      const resolvePath = enhancedResolve.create(
        options as enhancedResolve.ResolverFactory.ResolverOption,
      );
      resolvePath(directory, '', done);
      return;
    }
    // Use webpack's enhanced-resolve 5 and its production entry conditions. Webpack applies
    // browser aliases when it compiles the resolved file.
    const resolver = new ResolverFactory().get('normal', {
      ...options,
      // Resolve only the package's self-reference, even if another version is installed nearby
      modules: [],
      conditionNames: [
        ...(platform !== 'web' && useNativeExports(request) ? ['react-native'] : []),
        'import',
        'module',
        'webpack',
        'production',
        'browser',
      ],
    });
    resolver.resolve({}, directory, request, {}, done);
  });
}

function exportsOnlySubpaths({ exports }: { exports?: unknown }): boolean {
  const keys = Object.keys(exports ?? {});
  return keys.length > 0 && keys.every((key) => key.startsWith('./'));
}
