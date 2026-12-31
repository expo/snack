import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import fs from 'fs';
import path from 'node:path';
import process from 'node:process';
import { PackageNotFoundError } from 'smolpm';
import webpack from 'webpack';

import { FixturePackage, runBundle } from './helpers/fixturePackage';
import { ModuleCompileError } from '../../bundler/StopOnBuildFailurePlugin';
import {
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../../shared/errors';
import { getFirebaseBundle } from '../../../../shared/firebase';
import logger from '../../../../shared/logger';

const installDependencies = mock();
mock.module('../installDependencies', () => ({ default: installDependencies }));
const {
  default: packageBundle,
  packageBundleWithScope,
}: typeof import('../packageBundle') = require('../packageBundle');

let fixture: FixturePackage;

beforeEach(() => {
  // Use the bundler's in-process minifier for these single-file bundles
  process.env = { ...process.env, SNACKAGER_BUNDLER: '1' };
  fixture = new FixturePackage();
  fixture.writeManifest();
});

afterEach(() => {
  installDependencies.mockReset();
  fixture.remove();
});

it('fails as retryable without a package directory', async () => {
  await expect(packageBundle(fixture.bundleOptions({ cwd: undefined }))).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Missing package directory for "fixture@1.0.0".',
    retryable: true,
  });
});

it.each([
  { manifest: { types: 'lib/types.d.ts', typings: 'missing.d.ts' }, file: 'lib/types.d.ts' },
  { manifest: { typings: 'lib/typings' }, file: 'lib/typings.d.ts' },
  { manifest: {}, file: 'index.d.ts' },
])('bundles nothing for a type definition package in $file', async ({ manifest, file }) => {
  fixture.writeManifest({ main: undefined, ...manifest });
  fixture.write(file, 'export declare const value: number;');
  expect(await packageBundle(fixture.bundleOptions({ platforms: ['ios', 'web'] }))).toEqual({
    ios: { 'bundle.js': Buffer.alloc(0) },
    web: { 'bundle.js': Buffer.alloc(0) },
  });
});

it('fails with the resolution error when a package has no entry or type definitions', async () => {
  fixture.writeManifest({ main: 'missing.js' });
  const failure = await packageBundle(fixture.bundleOptions({ platforms: ['ios', 'web'] })).catch(
    (e: unknown) => e,
  );
  expect(failure).toBeInstanceOf(UnbundleablePackageError);
  expect(failure).toMatchObject({
    retryable: false,
    message: expect.stringContaining(`Can't resolve '' in '${fixture.root}'`),
  });
  expect((failure as Error).message).toBe(((failure as Error).cause as Error).message);
});

it('exports an empty object for the root of a package that exports only subpaths', async () => {
  fixture.writeManifest({
    main: undefined,
    exports: { './app': './app/index.js', './package.json': './package.json' },
  });
  fixture.write('app/index.js', 'module.exports = "app";');
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['ios', 'web'] }));
  for (const platform of ['ios', 'web']) {
    expect(runBundle(files[platform]['bundle.js']).fixture).toEqual({});
  }
});

it.each([
  { exports: './missing.js', message: "Can't resolve" },
  { exports: ['./missing.js'], message: "Can't resolve" },
  { exports: {}, message: 'Package path . is not exported' },
  { exports: { '.': './missing.js', './app': './app/index.js' }, message: "Can't resolve" },
])('fails with the resolution error when exports is $exports', async ({ exports, message }) => {
  fixture.writeManifest({ main: undefined, exports });
  fixture.write('app/index.js', 'module.exports = "app";');
  await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: expect.stringContaining(message),
  });
});

it('fails with the resolution error for a missing subpath of a package that exports only subpaths', async () => {
  fixture.writeManifest({ main: undefined, exports: { './app': './app/index.js' } });
  fixture.write('app/index.js', 'module.exports = "app";');
  await expect(packageBundle(fixture.bundleOptions({ deep: 'missing' }))).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: expect.stringContaining('Package path ./missing is not exported'),
  });
});

it.each([
  { subpath: '.', deep: undefined },
  { subpath: './react', deep: 'react' },
])(
  'resolves $subpath through exports with the entry conditions for each platform',
  async ({ subpath, deep }) => {
    const conditions = {
      require: './dist/require.js',
      'react-native': './dist/native.js',
      import: './dist/import.js',
    };
    fixture.writeManifest({ main: undefined, exports: { [subpath]: conditions } });
    fixture.write('dist/native.js', 'module.exports = "native";');
    fixture.write('dist/import.js', 'module.exports = "import";');
    const files = await packageBundle(fixture.bundleOptions({ deep, platforms: ['ios', 'web'] }));
    const name = deep ? `fixture/${deep}` : 'fixture';
    expect(runBundle(files.ios['bundle.js'])[name]).toBe('native');
    expect(runBundle(files.web['bundle.js'])[name]).toBe('import');
  },
);

it('prefers a subpath directory over its export', async () => {
  fixture.writeManifest({ exports: { './app': './dist/app.js' } });
  fixture.write('app/index.js', 'module.exports = "folder";');
  fixture.write('dist/app.js', 'module.exports = "exports";');
  const files = await packageBundle(fixture.bundleOptions({ deep: 'app' }));
  expect(runBundle(files.web['bundle.js'])['fixture/app']).toBe('folder');
});

it('keeps the native directory entry when main and exports point elsewhere', async () => {
  fixture.writeManifest({ 'react-native': './', main: 'main.js', exports: './export.js' });
  fixture.write('index.js', 'module.exports = "native";');
  fixture.write('main.js', 'module.exports = "main";');
  fixture.write('export.js', 'module.exports = "export";');
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['ios'] }));
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('native');
});

it('rejects a missing export target even if another copy of the package provides it', async () => {
  fixture.writeManifest({ exports: { './app': './missing.js' } });
  fixture.write('node_modules/fixture/app.js', 'module.exports = "other version";');
  await expect(packageBundle(fixture.bundleOptions({ deep: 'app' }))).rejects.toThrow(
    "Can't resolve 'fixture/app'",
  );
});

it('keeps the Firestore pipelines API when bundling its export on native', async () => {
  const pkg = { name: '@firebase/firestore', version: '1.0.0' };
  fixture.writeManifest({
    ...pkg,
    exports: { './pipelines': { 'react-native': './index.js', browser: './dist/pipelines.js' } },
  });
  fixture.write('index.js', 'module.exports = {};');
  fixture.write('dist/pipelines.js', 'exports.Pipeline = () => {};');
  const files = await packageBundle(
    fixture.bundleOptions({ pkg, deep: 'pipelines', platforms: ['android'] }),
  );
  expect(
    typeof runBundle(files.android['bundle.js'])['@firebase/firestore/pipelines'].Pipeline,
  ).toBe('function');
});

it('retries an export that resolves to a directory index until a peer is installed', async () => {
  fixture.writeManifest({ main: undefined, exports: ['./platform', './index/index.js'] });
  fixture.write('platform/package.json', '{"react-native":"../node_modules/peer/native"}');
  fixture.write('index/index.js', 'require("peer/native"); require("./broken");');
  fixture.write('index/broken.js', 'module.exports = ;');
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/peer/native.js', 'module.exports = "installed";');
  });
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['ios'] }));
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('installed');
});

it('fails as retryable for no platforms when the package has no type definitions', async () => {
  fixture.write('index.js', 'module.exports = 42;');
  await expect(packageBundle(fixture.bundleOptions({ platforms: [] }))).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: expect.stringContaining(`${fixture.root}/index.d.ts`),
    retryable: true,
  });
});

it('bundles the platforms whose entry resolves and leaves the others empty', async () => {
  fixture.writeManifest({ main: './index' });
  fixture.write('index.ios.js', 'module.exports = "ios entry";');
  const warn = spyOn(logger, 'warn');
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['ios', 'web'] }));
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('ios entry');
  expect(files.web).toEqual({ 'bundle.js': Buffer.alloc(0) });
  expect(warn).toHaveBeenCalledWith(
    expect.anything(),
    'entry for platforms "web" could not be found. Proceeding with platforms "ios".',
  );
});

it('keeps lazily imported code in bundle.js and serves other files by their URL', async () => {
  fixture.write(
    'index.js',
    `exports.load = () => import("./lazy");
     exports.json = require("./data.json");
     exports.urls = [
       new URL("./data.bin", import.meta.url),
       new URL("./data.json", import.meta.url),
       new URL("./script.js", import.meta.url),
       new URL("./image.png", import.meta.url),
     ];`,
  );
  fixture.write('lazy.js', 'globalThis.loaded = true; export default "lazy";');
  const served = ['data', '{"a":1}', 'class Script { static { self.ready = true; } }', 'image'];
  fixture.write('data.bin', served[0]);
  fixture.write('data.json', served[1]);
  fixture.write('script.js', served[2]);
  fixture.write('image.png', served[3]);
  const platforms = ['ios', 'android', 'web'];
  const files = await packageBundle(fixture.bundleOptions({ platforms }));
  for (const platform of platforms) {
    expect(Object.keys(files[platform])).toHaveLength(1 + served.length);
    const { load, json, urls } = runBundle(files[platform]['bundle.js']).fixture;
    expect(globalThis).not.toHaveProperty('loaded');
    expect((await load()).default).toBe('lazy');
    delete (globalThis as { loaded?: boolean }).loaded;
    expect(json).toEqual({ a: 1 });
    const names = urls.map((url: URL) =>
      url.href.replace(`https://cdn.example/fixture-${platform}/`, ''),
    );
    expect(names.map((name: string) => files[platform][name].toString())).toEqual(served);
  }
});

it('publishes one copy of each asset and points every platform at the files it resolves', async () => {
  fixture.write(
    'index.js',
    'module.exports = { font: require("./font.ttf"), logo: require("./logo.png"), icon: require("./icon.png") };',
  );
  fixture.write('font.ttf', 'font');
  fixture.write('logo.png', 'logo');
  fixture.write('logo@2x.png', 'large logo');
  // Give iOS and Android the same contents at different scales
  fixture.write('icon.ios.png', 'small');
  fixture.write('icon@2x.ios.png', 'large');
  fixture.write('icon@2x.android.png', 'small');
  fixture.write('icon@3x.android.png', 'large');
  // Give web the same names as iOS with other contents
  fixture.write('icon.web.png', 'web');
  fixture.write('icon@2x.web.png', 'large web');

  const files = await packageBundle(
    fixture.bundleOptions({ platforms: ['web', 'ios', 'android'] }),
  );

  const font = ['font'];
  const logo = ['logo', 'large logo'];
  expect(loadAssets(files, 'ios')).toEqual({ font, logo, icon: ['small', 'large'] });
  expect(loadAssets(files, 'android')).toEqual({ font, logo, icon: ['small', 'large'] });
  expect(loadAssets(files, 'web')).toEqual({ font, logo, icon: ['web', 'large web'] });
  expect(Object.keys(files.ios)).toEqual(['bundle.js']);
  expect(Object.keys(files.web)).toEqual(['bundle.js']);
  const published = Object.keys(files.android).map((name) => name.split('/').at(-1));
  expect(published.sort()).toEqual([
    '_font.ttf',
    '_icon.png',
    '_icon.png',
    '_icon@2x.png',
    '_icon@2x.png',
    '_icon@2x.png',
    '_icon@3x.png',
    '_logo.png',
    '_logo@2x.png',
    'bundle.js',
  ]);
});

it('publishes assets with a platform that has an entry', async () => {
  fixture.writeManifest({ main: 'index' });
  fixture.write('index.ios.js', 'module.exports = { font: require("./font.ttf") };');
  fixture.write('index.web.js', 'module.exports = { font: require("./font.ttf") };');
  fixture.write('font.ttf', 'font');
  const files = await packageBundle(
    fixture.bundleOptions({ platforms: ['android', 'ios', 'web'] }),
  );
  expect(files.android).toEqual({ 'bundle.js': Buffer.alloc(0) });
  expect(loadAssets(files, 'web')).toEqual({ font: ['font'] });
  expect(loadAssets(files, 'ios')).toEqual({ font: ['font'] });
});

it('replaces node: imports of built-ins with empty modules on web', async () => {
  fixture.writeManifest({ main: './index' });
  fixture.write('index.js', 'module.exports = "native";');
  fixture.write(
    'index.web.js',
    `import { AsyncLocalStorage } from "node:async_hooks";
     export const storageType = typeof AsyncLocalStorage;
     export const promises = require("node:fs/promises");
     export const reporters = require("node:test/reporters");
     export const loadPromises = () => import("node:fs/promises");`,
  );
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['ios', 'web'] }));
  const web = runBundle(files.web['bundle.js']).fixture;
  expect(web.storageType).toBe('undefined');
  expect(web.promises).toEqual({});
  expect(web.reporters).toEqual({});
  expect((await web.loadPromises()).default).toBe(web.promises);
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('native');
});

it('preserves bare imports and explicit node: externals on web', async () => {
  fixture.write('node_modules/path/index.js', 'module.exports = "local";');
  fixture.write('index.js', 'module.exports = [require("path"), require("node:path")];');
  const files = await packageBundle(
    fixture.bundleOptions({ externalDependencies: { 'node:path': '*' } }),
  );
  const modules = { 'node:path': 'external' };
  expect(runBundle(files.web['bundle.js'], modules).fixture).toEqual(['local', 'external']);
});

it.each([
  ['ios', 'require("node:async_hooks")'],
  ['web', 'require("node:ws")'],
  ['web', 'new URL("node:fs", import.meta.url)'],
  ['web', 'new Worker(new URL("node:fs", import.meta.url))'],
])('rejects %s builds that use %s', async (platform, expression) => {
  fixture.write('index.js', `module.exports = ${expression};`);
  await expect(packageBundle(fixture.bundleOptions({ platforms: [platform] }))).rejects.toThrow(
    /Module not found: .*node:/,
  );
});

it('reads the exports only when no platform has a file entry', async () => {
  fixture.writeManifest({
    main: undefined,
    exports: { 'react-native': './dist/native.js', browser: './dist/browser.js' },
  });
  fixture.write('index.ios.js', 'module.exports = "ios";');
  fixture.write('dist/native.js', 'module.exports = "native";');
  fixture.write('dist/browser.js', 'module.exports = ;');
  const files = await packageBundle(
    fixture.bundleOptions({ platforms: ['ios', 'android', 'web'] }),
  );
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('ios');
  expect(files.android['bundle.js']).toHaveLength(0);
  expect(files.web['bundle.js']).toHaveLength(0);
});

it('resolves dependency exports in manifest order with the conditions for each platform', async () => {
  fixture.write(
    'index.js',
    'module.exports = [require("dependency"), require("dependency/browser"), require("dependency/commonjs")];',
  );
  fixture.writeManifest(
    {
      name: 'dependency',
      exports: {
        '.': { 'react-native': './native.js', browser: './browser.js' },
        './browser': { node: './node.js', browser: './browser.js' },
        './commonjs': { require: './commonjs.js', 'react-native': './native.js' },
      },
    },
    'node_modules/dependency/package.json',
  );
  for (const build of ['node', 'native', 'browser', 'commonjs']) {
    fixture.write(`node_modules/dependency/${build}.js`, `module.exports = "${build}";`);
  }
  const files = await packageBundle(
    fixture.bundleOptions({ platforms: ['ios', 'android', 'web'] }),
  );
  expect(runBundle(files.ios['bundle.js']).fixture).toEqual(['native', 'browser', 'commonjs']);
  expect(runBundle(files.android['bundle.js']).fixture).toEqual(['native', 'browser', 'commonjs']);
  expect(runBundle(files.web['bundle.js']).fixture).toEqual(['browser', 'browser', 'commonjs']);
});

it('bundles the code of a scoped vector icon package and its scoped dependency', async () => {
  const name = '@react-native-vector-icons/feather';
  fixture.writeManifest({ name }, `node_modules/${name}/package.json`);
  fixture.write(
    `node_modules/${name}/index.js`,
    'module.exports = require("@react-native-vector-icons/common") + " feather";',
  );
  fixture.write(
    `node_modules/${name}/node_modules/@react-native-vector-icons/common/index.js`,
    'module.exports = "common";',
  );
  const files = await packageBundle(
    fixture.bundleOptions({
      pkg: { name, version: '1.0.0' },
      cwd: path.join(fixture.root, 'node_modules', name),
    }),
  );
  expect(runBundle(files.web['bundle.js'])[name]).toBe('common feather');
});

it('keeps the Firestore pipelines API when another package imports it on native', async () => {
  fixture.write('index.js', 'module.exports = require("@firebase/firestore/pipelines");');
  fixture.writeManifest(
    {
      name: '@firebase/firestore',
      exports: { './pipelines': { 'react-native': './index.js', browser: './pipelines.js' } },
    },
    'node_modules/@firebase/firestore/package.json',
  );
  fixture.write('node_modules/@firebase/firestore/index.js', 'module.exports = {};');
  fixture.write('node_modules/@firebase/firestore/pipelines.js', 'exports.Pipeline = () => {};');
  const files = await packageBundle(fixture.bundleOptions({ platforms: ['android'] }));
  expect(typeof runBundle(files.android['bundle.js']).fixture.Pipeline).toBe('function');
});

it('stops at a failed index entry of a package without main fields', async () => {
  fixture.writeManifest({ main: undefined });
  fixture.write('index.js', 'module.exports = ;');
  const logError = spyOn(logger, 'error');
  const failure = packageBundle(fixture.bundleOptions({ platforms: ['ios'] }));
  await expect(failure).rejects.toBeInstanceOf(ModuleCompileError);
  expect(logError).not.toHaveBeenCalled();
});

it.each([
  [{ name: 'react-native-reanimated', version: '2.0.0' }, true],
  [{ name: 'react-native-reanimated', version: '1.13.0' }, false],
  [{ name: 'moti', version: '0.29.0' }, true],
  [{ name: '@motify/components', version: '0.18.0' }, true],
])('transforms worklets when bundling %o: %p', async (pkg, transformed) => {
  fixture.write('index.js', 'module.exports = function worklet() { "worklet"; return 42; };');
  const files = await packageBundle(fixture.bundleOptions({ pkg }));
  expect(files.web['bundle.js'].toString().includes('__workletHash')).toBe(transformed);
});

it.each(['The compiler failed', ''])(
  'logs a fatal compiler error and fails as retryable (message %p)',
  async (message) => {
    fixture.write('index.js', 'module.exports = 42;');
    const error = new Error(message);
    spyOn(webpack.MultiCompiler.prototype, 'run').mockImplementation((callback) => callback(error));
    const logError = spyOn(logger, 'error').mockReturnValue(undefined);
    await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
      name: 'UnbundleablePackageError',
      message,
      cause: error,
      retryable: true,
    });
    expect(logError).toHaveBeenCalledWith({ error }, 'error running compiler');
  },
);

it('installs each missing dependency at the version the package or SDK declares', async () => {
  const clerkRange = '^18.0.0 || ~19.0.3 || ~19.1.4 || ~19.2.3 || ~19.3.0-0';
  const requests = [
    'from-dependencies',
    'react-dom/client',
    'multiline/lib',
    'listed-external/lib',
    'from-dev-dependencies',
    '@scope/from-sdk/lib',
    'Legacy-Name',
    'unknown',
  ];
  fixture.write(
    'index.js',
    `module.exports = [${requests.map((request) => `require(${JSON.stringify(request)})`)}];`,
  );
  installDependencies.mockImplementationOnce(() => {
    for (const request of requests) {
      fixture.write(`node_modules/${request}.js`, `module.exports = "installed ${request}";`);
    }
  });
  const { files, sdkDependent } = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: {
        name: 'fixture',
        version: '1.0.0',
        dependencies: { 'from-dependencies': '^1.0.0' },
        peerDependencies: { 'react-dom': clerkRange, multiline: '>=2\n<4' },
        devDependencies: {
          'from-dependencies': '^9.0.0',
          'from-dev-dependencies': '^2.0.0',
        },
      },
      externalDependencies: {
        'listed-external': '3.0.0',
        multiline: '>=2 <4',
        'react-dom': '19.3.0-0',
      },
      nativeModules: {
        '@scope/from-sdk': '4.0.0',
        'from-dev-dependencies': '9.0.0',
      },
    }),
  );
  expect(sdkDependent).toBe(true);
  expect(installDependencies).toHaveBeenCalledTimes(1);
  expect(installDependencies.mock.calls[0][2]).toEqual({
    'from-dependencies': '^1.0.0',
    'listed-external': '3.0.0',
    multiline: '>=2 <4',
    'react-dom': clerkRange,
    'from-dev-dependencies': '^2.0.0',
    '@scope/from-sdk': '4.0.0',
    'Legacy-Name': '*',
    unknown: '*',
  });
  expect(runBundle(files.web['bundle.js']).fixture).toEqual(
    requests.map((name) => `installed ${name}`),
  );
});

it('bundles React DOM subpaths with the renderer that matches the SDK runtime', async () => {
  fixture.write('index.js', 'module.exports = require("react-dom/client");');
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/react-dom/client.js', 'module.exports = {};');
  });
  const { sdkDependent } = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: {
        name: 'fixture',
        version: '1.0.0',
        peerDependencies: { 'react-dom': '^18 || ~19.3.0-0' },
      },
      externalDependencies: { 'react-dom': '19.3.0-0' },
      nativeModules: { 'react-dom': '19.1.0' },
    }),
  );
  expect(installDependencies.mock.calls[0][2]).toEqual({
    'react-dom': '19.1.0',
  });
  expect(sdkDependent).toBe(true);
});

it.each([
  { sdkReactNative: '0.79.6', installed: '^0.76.0' },
  { sdkReactNative: '0.81.5', installed: '0.81.5' },
  { sdkReactNative: '0.88.0-rc.1', installed: '0.88.0-rc.1' },
])(
  'installs React Native $installed when the SDK uses $sdkReactNative and switches asset URLs to scopedBase',
  async ({ sdkReactNative, installed }) => {
    fixture.write(
      'index.js',
      'require("react-native/lib"); module.exports = require("./logo.png");',
    );
    fixture.write('logo.png', 'logo');
    installDependencies.mockImplementationOnce(() => {
      fixture.write('node_modules/react-native/lib.js', '');
    });
    const { files, sdkDependent } = await packageBundleWithScope(
      fixture.bundleOptions({
        scopedBase: 'https://cdn.example/fixture-sdk',
        externalDependencies: { 'react-native': '^0.76.0' },
        nativeModules: { 'react-native': sdkReactNative },
      }),
    );
    expect(installDependencies.mock.calls[0][2]).toEqual({ 'react-native': installed });
    expect(sdkDependent).toBe(true);
    const AssetRegistry = { registerAsset: (asset: object) => asset };
    const asset = runBundle(files.web['bundle.js'], { AssetRegistry }).fixture;
    expect(asset.httpServerLocation).toMatch(/^https:\/\/cdn\.example\/fixture-sdk-web\/assets\//);
  },
);

it('reports whether bundling depended on SDK native modules and fails retryably if nativeModules is null for react-native', async () => {
  fixture.write('index.js', 'module.exports = require("./logo.png");');
  fixture.write('logo.png', 'logo');
  const pure = await packageBundleWithScope(
    fixture.bundleOptions({ scopedBase: 'https://cdn.example/fixture-sdk' }),
  );
  expect(pure.sdkDependent).toBe(false);
  const AssetRegistry = { registerAsset: (asset: object) => asset };
  expect(
    runBundle(pure.files.web['bundle.js'], { AssetRegistry }).fixture.httpServerLocation,
  ).toMatch(/^https:\/\/cdn\.example\/fixture-web\/assets\//);

  // Missing dependency listed in externalDependencies or devDependencies stays shared
  fixture.write(
    'index.js',
    'module.exports = [require("from-peer/lib"), require("from-dev/lib")];',
  );
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/from-peer/lib.js', 'module.exports = 1;');
    fixture.write('node_modules/from-dev/lib.js', 'module.exports = 2;');
  });
  const peerAndDev = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: { name: 'fixture', version: '1.0.0', devDependencies: { 'from-dev': '2.0.0' } },
      scopedBase: 'https://cdn.example/fixture-sdk',
      externalDependencies: { 'from-peer': '1.0.0' },
    }),
  );
  expect(peerAndDev.sdkDependent).toBe(false);

  // Missing react-native subpath fails retryably when nativeModules lookup failed, even with a peer range
  fixture.write('index.js', 'require("react-native/lib");');
  await expect(
    packageBundleWithScope(
      fixture.bundleOptions({
        externalDependencies: { 'react-native': '^0.76.0' },
        nativeModules: null,
      }),
    ),
  ).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'The SDK version lookup failed. Retry the build.',
    retryable: true,
  });

  // Missing react-native subpath pinned in pkg.dependencies stays shared
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/react-native/lib.js', '');
  });
  const directDep = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: { name: 'fixture', version: '1.0.0', dependencies: { 'react-native': '0.88.2' } },
      nativeModules: null,
    }),
  );
  expect(directDep.sdkDependent).toBe(false);

  // Missing react-native subpath with no peer/SDK falls back to devDependencies and is still sdkDependent
  fixture.write('index.js', 'require("react-native/dev-lib");');
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/react-native/dev-lib.js', '');
  });
  const devDep = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: { name: 'fixture', version: '1.0.0', devDependencies: { 'react-native': '0.79.0' } },
      nativeModules: undefined,
    }),
  );
  expect(devDep.sdkDependent).toBe(true);
});

it('keeps failed SDK lookups out of the web fallback, keeps missing web installs on the fallback, and scopes react-native web fallbacks', async () => {
  fixture.write('index.js', 'module.exports = require("./view");');
  fixture.write('view.js', 'module.exports = 1;');
  fixture.write(
    'view.web.js',
    'require("react-native/Libraries/Foo"); module.exports = require("widget/dist/index.web.js");',
  );

  // Failed SDK lookup on a .web. import must fail retryably instead of publishing an empty web bundle
  await expect(
    packageBundleWithScope(
      fixture.bundleOptions({
        pkg: { name: 'fixture', version: '1.0.0', devDependencies: { widget: '1.0.0' } },
        externalDependencies: { 'react-native': '^0.76.0' },
        platforms: ['ios', 'android', 'web'],
        nativeModules: null,
      }),
    ),
  ).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'The SDK version lookup failed. Retry the build.',
    retryable: true,
  });

  // An uninstallable web-only dependency still drops web so native platforms build, scoped to the SDK
  installDependencies.mockRejectedValueOnce(new Error('Package not found: widget'));
  const missingWebDep = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: { name: 'fixture', version: '1.0.0', devDependencies: { widget: '1.0.0' } },
      externalDependencies: { 'react-native': '^0.76.0' },
      platforms: ['ios', 'android', 'web'],
      nativeModules: { 'react-native': '0.88.2' },
    }),
  );
  expect(missingWebDep.sdkDependent).toBe(true);
  expect(missingWebDep.files.web['bundle.js'].length).toBe(0);
  expect(runBundle(missingWebDep.files.ios['bundle.js']).fixture).toBe(1);

  // Permanent non-semver devDep failure for react-native on .web. drops web, but keeps sdkDependent true
  const scopedFallback = await packageBundleWithScope(
    fixture.bundleOptions({
      pkg: {
        name: 'fixture',
        version: '1.0.0',
        devDependencies: { 'react-native': 'github:owner/rn', widget: '1.0.0' },
      },
      platforms: ['ios', 'android', 'web'],
      nativeModules: { 'react-native': '0.79.6' },
    }),
  );
  expect(scopedFallback.sdkDependent).toBe(true);
  expect(scopedFallback.files.web['bundle.js'].length).toBe(0);
  expect(runBundle(scopedFallback.files.ios['bundle.js']).fixture).toBe(1);
});

it.each(['_private', '@scope'])('fails on the invalid package name in %s', async (request) => {
  fixture.write('index.js', `require(${JSON.stringify(request)});`);
  await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: `Invalid module ${request} - Module not found: Error: Can't resolve '${request}' in '${fixture.root}'`,
    retryable: false,
  });
  expect(installDependencies).not.toHaveBeenCalled();
});

it.each([
  { name: 'worker_threads', retryable: false },
  { name: 'buffer', request: 'buffer/', retryable: true },
  { name: 'ws', retryable: true },
  { name: 'test', retryable: true },
  { name: 'widget', retryable: true },
])(
  'classifies a missing npm package for an undeclared import of $name',
  async ({ name, request, retryable }) => {
    fixture.write('index.js', `require("${request ?? name}");`);
    installDependencies.mockRejectedValueOnce(new PackageNotFoundError(name));
    await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
      name: 'UnbundleablePackageError',
      message: retryable
        ? `Package not found: ${name}`
        : expect.stringContaining('Node.js built-in "worker_threads"'),
      retryable,
    });
  },
);

it.each([
  { section: 'dependencies', spec: '*' },
  { section: 'dependencies', spec: '' },
  { section: 'optionalDependencies', spec: '^1.0.0' },
  { section: 'devDependencies', spec: '' },
])('retries a missing npm shim declared in $section as "$spec"', async ({ section, spec }) => {
  fixture.write('index.js', 'require("buffer");');
  installDependencies.mockRejectedValueOnce(new PackageNotFoundError('buffer'));
  const pkg = {
    name: 'fixture',
    version: '1.0.0',
    [section]: { buffer: spec },
  };
  await expect(packageBundle(fixture.bundleOptions({ pkg }))).rejects.toMatchObject({
    message: 'Package not found: buffer',
    retryable: true,
  });
});

it('fails when an installed dependency still cannot be resolved', async () => {
  fixture.write('index.js', 'require("peer");');
  await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Cannot resolve module peer after installing it as a dependency',
    retryable: false,
  });
  expect(installDependencies).toHaveBeenCalledTimes(1);
});

it('rejects a dev dependency version that is not semver', async () => {
  fixture.write('index.js', 'require("peer");');
  const pkg = { name: 'fixture', version: '1.0.0', devDependencies: { peer: 'github:owner/peer' } };
  const failure = await packageBundle(fixture.bundleOptions({ pkg })).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UnsupportedVersionPackageError);
  expect((failure as Error).message).toBe(
    'Snack does not support non-semver version references, found: "peer" = "github:owner/peer".',
  );
  expect(installDependencies).not.toHaveBeenCalled();
});

// webpack applies externals to imports but not to require.context, so the external stays missing
it('gives up after ten attempts when a missing context names an external package', async () => {
  fixture.write('index.js', 'module.exports = require.context("react-native", false, /\\.js$/);');
  const run = spyOn(webpack.Compiler.prototype, 'run');
  await expect(packageBundle(fixture.bundleOptions())).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Bundling failed, too many cycles',
    retryable: false,
  });
  expect(run).toHaveBeenCalledTimes(10);
  expect(installDependencies).not.toHaveBeenCalled();
});

it('transforms worklets after an import shows the package uses Reanimated', async () => {
  fixture.write(
    'index.js',
    'require("react-native-reanimated/lib/core"); module.exports = function worklet() { "worklet"; return 42; };',
  );
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/react-native-reanimated/lib/core.js', 'module.exports = 1;');
  });
  const files = await packageBundle(fixture.bundleOptions());
  expect(installDependencies.mock.calls[0][2]).toEqual({ 'react-native-reanimated': '*' });
  expect(files.web['bundle.js'].toString()).toContain('__workletHash');
});

it('returns the bundle when it cannot remove the Babel cache folder', async () => {
  fixture.write('index.js', 'module.exports = "bundled";');
  const rm = fs.promises.rm;
  const error = new Error('EBUSY: resource busy or locked');
  let babelCacheDirectory: string | undefined;
  spyOn(fs.promises, 'rm').mockImplementation((target, options) => {
    if (!String(target).includes('snackager-babel-')) {
      return rm(target, options);
    }
    babelCacheDirectory = String(target);
    return Promise.reject(error);
  });
  const warn = spyOn(logger, 'warn');
  try {
    const files = await packageBundle(fixture.bundleOptions());
    expect(runBundle(files.web['bundle.js']).fixture).toBe('bundled');
    expect(warn).toHaveBeenCalledWith(
      { error, babelCacheDirectory },
      'could not remove the Babel cache folder',
    );
  } finally {
    if (babelCacheDirectory) {
      await rm(babelCacheDirectory, { recursive: true, force: true });
    }
  }
});

it('shares private Firebase classes and state for the lifetime of a loaded app bundle', async () => {
  fixture.write(
    'node_modules/@firebase/util/index.js',
    'exports.FirebaseError = function FirebaseError() {};',
  );
  fixture.write(
    'node_modules/@firebase/app/index.js',
    'exports.getApps = () => []; exports.FirebaseError = require("@firebase/util").FirebaseError;',
  );
  fixture.write('app/index.js', 'module.exports = require("@firebase/app");');
  fixture.write(
    'firestore/index.js',
    'exports.apps = require("@firebase/app").getApps; exports.Error = require("@firebase/util").FirebaseError;',
  );

  fixture.write('auth/index.js', 'module.exports = require("@firebase/app").getApps;');
  const appCode = await bundleSubpath('9.0.0', 'app');
  const serviceCode = await bundleSubpath('9.0.0', 'firestore');
  const first = runBundle(appCode)['firebase/app'];
  const second = runBundle(appCode)['firebase/app'];
  expect(first.FirebaseError).not.toBe(second.FirebaseError);
  const auth = runBundle(await bundleSubpath('9.0.0', 'auth'), { 'firebase/app': first });
  expect(auth['firebase/auth']).toBe(first.getApps);
  for (const app of [first, second]) {
    const service = runBundle(serviceCode, { 'firebase/app': app })['firebase/firestore'];
    expect(service.apps).toBe(app.getApps);
    expect(service.Error).toBe(app.FirebaseError);
  }
});

it.each(['8.10.1', '9.0.0'])(
  'accepts a builder job for firebase@%s that lists only the root peer',
  async (version) => {
    fixture.write('node_modules/@firebase/app/index.js', 'exports.getApps = () => [];');
    fixture.write('firestore/index.js', 'module.exports = require("@firebase/app").getApps();');
    const files = await packageBundle(
      fixture.bundleOptions({
        pkg: { name: 'firebase', version },
        deep: 'firestore',
        externalDependencies: { firebase: version },
      }),
    );
    expect(runBundle(files.web['bundle.js'])['firebase/firestore']).toEqual([]);
  },
);

async function bundleSubpath(version: string, deep: string): Promise<Buffer> {
  const pkg = { name: 'firebase', version };
  const dependencies: Record<string, string | null> = { firebase: version };
  const firebase = getFirebaseBundle(pkg.name, version, deep);
  if (firebase) {
    for (const [request] of Object.values(firebase.externals)) {
      dependencies[request] = version;
    }
  }
  const files = await packageBundle(
    fixture.bundleOptions({ pkg, deep, externalDependencies: dependencies }),
  );
  return files.web['bundle.js'];
}

// Runs a platform's bundle, which exports assets by name, and reads every scale of each from the
// output at the URL the Snack runtime requests
function loadAssets(
  files: Awaited<ReturnType<typeof packageBundle>>,
  platform: string,
): Record<string, string[]> {
  const AssetRegistry = { registerAsset: (asset: object) => asset };
  const exported: Record<string, any> = runBundle(files[platform]['bundle.js'], {
    AssetRegistry,
  }).fixture;
  return Object.fromEntries(
    Object.entries(exported).map(([key, asset]) => {
      const urls: string[] =
        typeof asset === 'string'
          ? [asset]
          : asset.scales.map(
              (scale: number) =>
                `${asset.httpServerLocation}/${asset.name}${scale === 1 ? '' : `@${scale}x`}.${asset.type}`,
            );
      return [
        key,
        urls.map((url) => {
          const [, folder, name] = /^https:\/\/cdn\.example\/fixture-(\w+)\/(.+)$/.exec(url)!;
          return files[folder][name].toString();
        }),
      ];
    }),
  );
}
