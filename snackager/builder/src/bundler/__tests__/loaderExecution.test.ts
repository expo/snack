import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import fs from 'fs';
import process from 'node:process';
import os from 'os';
import path from 'path';
import { UnsupportedSpecifierError } from 'smolpm';
import { pathToFileURL } from 'url';
import webpack from 'webpack';

import { UnbundleablePackageError } from '../../../../shared/errors';
import { compile, FixturePackage, runBundle } from '../../utils/__tests__/helpers/fixturePackage';
import RestrictLoadersPlugin from '../RestrictLoadersPlugin';
import makeConfig from '../makeConfig';

const installDependencies = mock();
mock.module('../../utils/installDependencies', () => ({ default: installDependencies }));
const {
  default: packageBundle,
}: typeof import('../../utils/packageBundle') = require('../../utils/packageBundle');

let fixture: FixturePackage;
const executionEvent = 'snackager:test:untrusted-execution';
const recordExecution = mock();

it('rejects each form of inline loader before it can run', async () => {
  const requests = {
    inline: 'require("./loader.js!./input.js")',
    bang: 'require("!./loader.js!./input.js")',
    dashBang: 'require("-!./loader.js!./input.js")',
    doubleBang: 'require("!!./loader.js!./input.js")',
    absolute: `require(${JSON.stringify(path.join(fixture.root, 'loader.js') + '!./input.js')})`,
    options: 'require("./loader.js?value=1!./input.js")',
    matchResource: 'require("./virtual.js!=!./loader.js!./input.js")',
    dynamic: 'import("./loader.js!./input.js")',
    context: 'require.context("!!./loader.js!./context", false, /\\.js$/)',
    disable: 'require("!!./input.js")',
    trusted: `require(${JSON.stringify(
      '!!' + require.resolve('babel-loader') + '?{}!./input.js',
    )})`,
  };
  fixture.write('context/value.js', 'module.exports = 42;');
  // Give each form its own module so one rejection cannot hide a missed case
  for (const [name, expression] of Object.entries(requests)) {
    fixture.write(name + '.js', 'module.exports = ' + expression + ';');
  }
  const modules = Object.keys(requests).map((name) => './' + name + '.js');
  fixture.write('index.js', modules.map((name) => `require("${name}");`).join('\n'));
  const errors = await compileFixtureEntry('./index.js');
  expect(errors.map((e) => e.moduleName).sort()).toEqual(modules.sort());
  for (const error of errors) {
    expect(error.message).toContain('Package-supplied Webpack loaders are not supported');
  }
  expect(recordExecution).not.toHaveBeenCalled();
});

it('rejects a loader in a bundled nested dependency on all platforms', async () => {
  fixture.write('index.js', 'module.exports = require("nested");');
  fixture.write(
    'node_modules/nested/package.json',
    JSON.stringify({ name: 'nested', main: 'index.js' }),
  );
  fixture.write(
    'node_modules/nested/index.js',
    'module.exports = require("!!../../loader.js!../../input.js");',
  );
  await expect(bundleFixturePackage({ platforms: ['ios', 'android', 'web'] })).rejects.toThrow(
    'Package-supplied Webpack loaders are not supported',
  );
  expect(recordExecution).not.toHaveBeenCalled();
  expect(installDependencies).not.toHaveBeenCalled();
});

it('rejects inline loaders in an entry request', async () => {
  const errors = await compileFixtureEntry('!!./loader.js!./input.js');
  expect(errors[0].message).toContain('Package-supplied Webpack loaders are not supported');
  expect(recordExecution).not.toHaveBeenCalled();
});

it('rejects a configured loader substituted during resolution', async () => {
  fixture.write('index.js', 'module.exports = 42;');
  const errors = await compileFixtureEntry('./index.js', (config) => {
    config.resolveLoader = {
      alias: { [require.resolve('babel-loader')]: path.join(fixture.root, 'loader.js') },
    };
  });
  expect(errors[0].message).toContain('Package-supplied Webpack loaders are not supported');
  expect(recordExecution).not.toHaveBeenCalled();
});

// Webpack passes false to later context hooks when a plugin ignores the request
it('lets an earlier plugin ignore a context request with an inline loader', async () => {
  fixture.write('context/value.js', 'module.exports = 42;');
  fixture.write(
    'index.js',
    'module.exports = require.context("!!./loader.js!./context", false, /\\.js$/);',
  );
  const errors = await compileFixtureEntry('./index.js', (config) => {
    config.plugins!.unshift(new webpack.IgnorePlugin({ resourceRegExp: /loader\.js!/ }));
  });
  expect(errors).toEqual([]);
  expect(recordExecution).not.toHaveBeenCalled();
});

it('lets an earlier plugin ignore a resolved context outside the package', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-private-'));
  try {
    fixture.write(
      'index.js',
      `module.exports = require.context(${JSON.stringify(outside)}, false, /\\.json$/);`,
    );
    const errors = await compileFixtureEntry('./index.js', (config) => {
      config.plugins!.unshift({
        apply(compiler: webpack.Compiler) {
          compiler.hooks.contextModuleFactory.tap('IgnoreContexts', (factory) => {
            factory.hooks.afterResolve.tap('IgnoreContexts', () => false);
          });
        },
      });
    });
    expect(errors).toEqual([]);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

it.each([
  ['browser', 'web'],
  ['react-native', 'ios'],
])('checks imports reached through the %s package mapping', async (field, platform) => {
  fixture.writeManifest({ [field]: './mapped.js' });
  fixture.write('index.js', 'module.exports = 42;');
  fixture.write('mapped.js', 'module.exports = require("!!./loader.js!./input.js");');
  await expect(bundleFixturePackage({ platforms: [platform] })).rejects.toThrow(
    'Package-supplied Webpack loaders are not supported',
  );
  expect(recordExecution).not.toHaveBeenCalled();
});

it('applies the automatic JSX runtime to a TSX entry with noxcturnal', async () => {
  fixture.writeManifest({ main: './entry.tsx' });
  fixture.write('entry.tsx', 'const n: number = 42; module.exports = <View title={n} />;');
  const babel = await bundleFixturePackage();
  const files = await bundleFixturePackage({ noxcturnal: true });
  expect(files.web['bundle.js'].toString()).toContain('react/jsx-runtime');
  // Babel also emits the automatic runtime, so check that the option changed the transformer
  expect(files.web['bundle.js'].equals(babel.web['bundle.js'])).toBe(false);
});

it.each(['js', 'jsx'])('transforms JSX in .%s files alongside static blocks', async (ext) => {
  fixture.writeManifest({ main: './entry.' + ext });
  fixture.write(
    'entry.' + ext,
    'class View { static { this.title = "Hello"; } } module.exports = <View title={View.title} />;',
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios'] });
  expect(
    runBundle(files.ios['bundle.js'], { 'react/jsx-runtime': require('react/jsx-runtime') })
      .fixture,
  ).toMatchObject({ props: { title: 'Hello' } });
});

it('keeps optional access on imported bindings through webpack', async () => {
  fixture.write(
    'index.js',
    `import { NativeModules } from 'react-native';
     export const height = NativeModules.NativeUnimoduleProxy?.modulesConstants?.ExponentConstants?.statusBarHeight ?? 0;`,
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios', 'web'] });
  for (const platform of ['ios', 'web']) {
    const code = files[platform]['bundle.js'].toString();
    expect(runBundle(code, { 'react-native': { NativeModules: {} } }).fixture).toMatchObject({
      height: 0,
    });
  }
});

it.each([
  'export const result = { exports: value }.exports;',
  'export const result = "exports" && value;',
  'const module = { exports: value }; export const result = module.exports;',
  'export const result = ((exports) => exports.default)({ default: value });',
])('keeps the import condition for ordinary ESM containing %s', async (source) => {
  fixture.write('index.js', `import { value } from "dep"; ${source}`);
  fixture.write(
    'node_modules/dep/package.json',
    JSON.stringify({
      name: 'dep',
      exports: { import: './esm.js', require: './cjs.js' },
    }),
  );
  fixture.write('node_modules/dep/esm.js', 'export const value = "esm";');
  fixture.write('node_modules/dep/cjs.js', 'exports.value = "cjs";');
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios', 'web'] });
  for (const platform of ['ios', 'web']) {
    expect(runBundle(files[platform]['bundle.js']).fixture.result).toBe('esm');
  }
});

it('keeps an import-only dependency bound to a local named exports', async () => {
  fixture.write('index.js', 'import exports from "dep"; export default exports.default;');
  fixture.write(
    'node_modules/dep/package.json',
    JSON.stringify({ name: 'dep', exports: { import: './esm.js' } }),
  );
  fixture.write('node_modules/dep/esm.js', 'export default { default: 42 };');
  const files = await bundleFixturePackage({ noxcturnal: true });
  expect(runBundle(files.web['bundle.js']).fixture.default).toBe(42);
});

it.each([
  ['module.exports = value + 1', 42],
  ['exports.answer = value + 1', { answer: 42 }],
] as const)('preserves %s alongside a static import', async (assignment, expected) => {
  installBabelRuntime();
  fixture.write('other.js', 'export default 41;');
  fixture.write('index.js', `import value from "./other"; ${assignment};`);
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios', 'web'] });
  for (const platform of ['ios', 'web']) {
    expect(runBundle(files[platform]['bundle.js']).fixture).toEqual(expected);
  }
});

it('targets legacy Hermes on native and modern browsers on web', async () => {
  installBabelRuntime();
  fixture.write(
    'index.js',
    `module.exports = (async function load({ key, ...rest } = {}, ...args) {
      await null;
      const match = /(?<word>[a-z]+)/u.exec(key);
      return { ...rest, word: match.groups.word, count: args.length };
    })({ key: 'hello', value: 42 }, 1, 2);`,
  );
  const files = await bundleFixturePackage({
    noxcturnal: true,
    platforms: ['ios', 'android', 'web'],
  });
  for (const platform of ['ios', 'android', 'web']) {
    const code = files[platform]['bundle.js'].toString();
    if (platform === 'web') {
      expect(code).toMatch(/\basync\b/);
    } else {
      expect(code).not.toMatch(/\basync\b|\(\?<word>|\.\.\./);
    }
    expect(await runBundle(code).fixture).toEqual({
      word: 'hello',
      value: 42,
      count: 2,
    });
  }
});

it('preserves default parameter scope and function length through minification', async () => {
  installBabelRuntime();
  fixture.write(
    'index.js',
    `const size = 4;
     function double(value = size) { var size = value * 2; return size; }
     const triple = (value = size) => { const size = value * 3; return size; };
     function quadruple(value = size) { let size = value * 4; return size; }
     const functions = [({ a, ...b }, [c]) => a, async ({ a }) => a, ({ a }, b = 1) => a];
     module.exports = [double(), triple(), quadruple(), ...functions.map(f => f.length)];`,
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios', 'web'] });
  for (const platform of ['ios', 'web']) {
    expect(runBundle(files[platform]['bundle.js']).fixture).toEqual([8, 12, 16, 2, 1, 1]);
  }
});

it('preserves static initialization and fields named get and set on web', async () => {
  fixture.write(
    'index.js',
    `class Registry { static all = []; static { this.all.push('ready'); } }
     class Field { get; set; }
     module.exports = [Registry.all, Object.keys(new Field())];`,
  );
  const files = await bundleFixturePackage({ noxcturnal: true });
  expect(runBundle(files.web['bundle.js']).fixture).toEqual([['ready'], ['get', 'set']]);
});

it('uses the JSX runtime named by a pragma in a .js file', async () => {
  fixture.write('index.js', '/** @jsxImportSource other */ module.exports = <a />;');
  fixture.write('node_modules/other/jsx-runtime.js', 'exports.jsx = () => "other";');
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios', 'web'] });
  for (const platform of ['ios', 'web']) {
    expect(runBundle(files[platform]['bundle.js']).fixture).toBe('other');
  }
});

it('reuses the same Babel fallback across noxcturnal platforms', async () => {
  fixture.write('index.js', 'module.exports = "codegenNativeComponent";');
  const babelCacheDirectory = path.join(fixture.root, 'babel-cache');
  for (const platform of ['ios', 'web']) {
    const { errors, files } = await compile(
      makeConfig({
        root: fixture.root,
        entry: './index.js',
        platform,
        noxcturnal: true,
        babelCacheDirectory,
        externals: [],
        output: {
          path: path.join(fixture.root, platform),
          filename: 'bundle.js',
          library: 'fixture',
        },
        assets: { path: path.join(fixture.root, platform, 'assets'), publicPath: '/assets' },
      }),
    );
    expect(errors).toEqual([]);
    expect(runBundle(files['bundle.js']).fixture).toBe('codegenNativeComponent');
    expect(fs.readdirSync(babelCacheDirectory)).toHaveLength(1);
  }
});

it('binds async helpers and preserves enumerable symbols in object rest', async () => {
  installBabelRuntime();
  fixture.write(
    'index.js',
    `const key = Symbol();
     const load = async ({ x, ...rest }) => [x, rest[key]];
     module.exports = load({ x: 1, [key]: 2 });`,
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios'] });
  expect(await runBundle(files.ios['bundle.js'].toString()).fixture).toEqual([1, 2]);
});

it('lowers private fields and static blocks in initialization order', async () => {
  installBabelRuntime();
  fixture.write(
    'index.js',
    `
    class Counter {
      static initial = 40;
      static { this.initial++; }
      #value = Counter.initial;
      read() { return #value in this && ++this.#value; }
    }
    module.exports = new Counter().read();
  `,
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios'] });
  expect(runBundle(files.ios['bundle.js'].toString()).fixture).toBe(42);
});

it('inlines helpers when the only Babel runtime is above the build root', async () => {
  installBabelRuntime();
  fixture.writeManifest({}, 'app/package.json');
  fixture.write('app/index.js', 'module.exports = /(?<word>abc)/.exec("abc").groups.word;');
  const files = await bundleFixturePackage({
    cwd: path.join(fixture.root, 'app'),
    noxcturnal: true,
    platforms: ['ios'],
  });
  expect(runBundle(files.ios['bundle.js']).fixture).toBe('abc');
});

it('uses the Babel runtime resolved from each dependency', async () => {
  installBabelRuntime();
  fixture.write('index.js', 'module.exports = require("./nested");');
  fixture.write(
    'nested/node_modules/@babel/runtime/package.json',
    JSON.stringify({
      name: '@babel/runtime',
      version: '7.0.0',
    }),
  );
  fixture.write('nested/index.js', 'module.exports = /(?<word>abc)/.exec("abc").groups.word;');
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['android'] });
  const code = files.android['bundle.js'].toString();
  expect(code).not.toContain('(?<word>');
  expect(runBundle(code).fixture).toBe('abc');
});

it('supports delegated async generators with a pre-7.19 Babel runtime', async () => {
  installBabelRuntime();
  fixture.write(
    'node_modules/@babel/runtime/package.json',
    JSON.stringify({ name: '@babel/runtime', version: '7.18.9' }),
  );
  // The old helper requires a second argument that newer transforms omit.
  fixture.write(
    'node_modules/@babel/runtime/helpers/asyncGeneratorDelegate.js',
    `module.exports = (inner, awaitWrap) => ({
      [Symbol.iterator]() { return this; },
      next() { return { value: awaitWrap(inner.next()), done: false }; }
    });`,
  );
  fixture.write(
    'index.js',
    'async function* values() { yield* [42]; } module.exports = values().next();',
  );
  const files = await bundleFixturePackage({ noxcturnal: true, platforms: ['ios'] });
  expect(await runBundle(files.ios['bundle.js'].toString()).fixture).toEqual({
    value: 42,
    done: false,
  });
});

it('bundles a CommonJS helper when noxcturnal leaves an ESM helper import to Babel', async () => {
  fixture.write('index.js', 'module.exports = require("@babel/runtime/helpers/esm/extends");');
  fixture.write('node_modules/@babel/runtime/helpers/extends.js', 'module.exports = "commonjs";');
  const files = await bundleFixturePackage({ noxcturnal: true });
  expect(runBundle(files.web['bundle.js']).fixture).toBe('commonjs');
});

it('keeps a failed SDK lookup retryable when resolving a missing dependency', async () => {
  fixture.write('index.js', 'module.exports = require("missing-dependency");');
  await expect(bundleFixturePackage({ nativeModules: null })).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'The SDK version lookup failed. Retry the build.',
    retryable: true,
  });
});

it.each([
  {
    failure: 'an unsupported specifier',
    error: new UnsupportedSpecifierError('missing-dependency', 'child', 'file:./child'),
  },
  {
    failure: 'a package error that is not retryable',
    error: new UnbundleablePackageError('Unsafe tar entry path: package/../escape.js'),
  },
])('preserves $failure from a dependency discovered by webpack', async ({ error }) => {
  fixture.write('index.js', 'module.exports = require("missing-dependency");');
  installDependencies.mockRejectedValueOnce(error);
  await expect(bundleFixturePackage()).rejects.toBe(error);
});

it('bundles TypeScript and assets with the configured loaders on all platforms', async () => {
  fixture.writeManifest({ main: 'index.ts' });
  fixture.write(
    'index.ts',
    'const value: number = 42; module.exports = { value, font: require("./font.ttf"), bold: require("./bold.ttf") };',
  );
  fixture.write('font.ttf', 'fixture font');
  const bold = Buffer.from([0, 255, 128]);
  fixture.write('bold.ttf', bold);
  const files = await bundleFixturePackage({ platforms: ['web', 'ios', 'android'] });
  for (const platform of ['web', 'ios', 'android']) {
    expect(files[platform]['bundle.js'].toString()).toContain('42');
  }
  const { 'bundle.js': _, ...assets } = files.android;
  expect(Object.values(assets)).toEqual(
    expect.arrayContaining([Buffer.from('fixture font'), bold]),
  );
  expect(recordExecution).not.toHaveBeenCalled();
});

it('runs a static class block after the static fields above it', async () => {
  fixture.write(
    'index.js',
    `class Shape {
      static #sides = 3;
      static names = ['triangle'];
      static { this.names.push('square'); this.sides = Shape.#sides + 1; }
    }
    module.exports = { names: Shape.names, sides: Shape.sides };`,
  );
  installBabelRuntime();
  const files = await bundleFixturePackage();
  const code = files.web['bundle.js'].toString();
  // Older Hermes versions cannot parse static blocks
  expect(code).not.toMatch(/static\s*\{/);
  expect(runBundle(code).fixture).toEqual({ names: ['triangle', 'square'], sides: 4 });
});

it('gives a native component the view config for its TypeScript props', async () => {
  fixture.writeManifest({ main: 'BoxNativeComponent.ts' });
  fixture.write(
    'BoxNativeComponent.ts',
    `import { codegenNativeComponent } from 'react-native';
    import type { CodegenTypes, ColorValue, ViewProps } from 'react-native';
    interface NativeProps extends ViewProps { minX?: CodegenTypes.Float; tint?: ColorValue }
    export default codegenNativeComponent<NativeProps>('Box');`,
  );
  // Every React Native version has processColor, unlike the `colorAttribute` that newer codegen uses
  const processColor = 'node_modules/react-native/Libraries/StyleSheet/processColor.js';
  fixture.write(processColor, 'exports.default = "processColor";');
  const files = await bundleFixturePackage({ platforms: ['ios'] });
  const { fixture: component } = runBundle(files.ios['bundle.js'], {
    'react-native': {},
    'react-native/Libraries/NativeComponent/NativeComponentRegistry': {
      get: (_name: string, viewConfig: () => unknown) => viewConfig(),
    },
  });
  expect(component.default).toEqual({
    uiViewClassName: 'Box',
    validAttributes: { minX: true, tint: { process: 'processColor' } },
  });
});

it.each([false, true])('uses Babel for worklets with noxcturnal set to %s', async (noxcturnal) => {
  fixture.write('index.js', 'module.exports = function worklet() { "worklet"; return 42; };');
  const files = await bundleFixturePackage({
    externalDependencies: { 'react-native-reanimated': '*' },
    noxcturnal,
  });
  expect(files.web['bundle.js'].toString()).toContain('__workletHash');
});

it('bundles Expo Router context imports with the configured Babel plugin', async () => {
  fixture.write('index.js', 'module.exports = require.context(process.env.EXPO_ROUTER_APP_ROOT);');
  const files = await bundleFixturePackage({
    pkg: { name: 'expo-router', version: '1.0.0' },
  });
  expect(files.web['bundle.js'].toString()).toContain('module://app');
});

it('rejects loader syntax introduced by resolving the package entry filename', async () => {
  fixture.writeManifest({ main: 'loader.js!input.js' });
  fixture.write('loader.js!input.js', 'module.exports = 0;');
  await expect(bundleFixturePackage()).rejects.toThrow(
    'Package-supplied Webpack loaders are not supported',
  );
  expect(recordExecution).not.toHaveBeenCalled();
});

it('bundles ordinary context imports and ignores package Babel configuration', async () => {
  fixture.write('index.js', 'module.exports = require.context("./context", false, /\\.js$/);');
  fixture.write('context/value.js', 'module.exports = "hello!";');
  const untrustedConfig = `require('process').emit(${JSON.stringify(
    executionEvent,
  )}, 'configure'); module.exports = {};`;
  fixture.write('babel.config.js', untrustedConfig);
  fixture.write('.babelrc.js', untrustedConfig);
  const files = await bundleFixturePackage();
  expect(files.web['bundle.js'].toString()).toContain('hello!');
  expect(recordExecution).not.toHaveBeenCalled();
});

it.each(['query', 'fragment', 'file URL'])('bundles valid resource syntax: %s', async (kind) => {
  const suffix = kind === 'query' ? '?variant' : kind === 'fragment' ? '#section' : '';
  const request =
    kind === 'file URL'
      ? pathToFileURL(path.join(fixture.root, 'input.js')).href
      : './input.js' + suffix;
  fixture.write('context/value.js', 'module.exports = 43;');
  fixture.write(
    'index.js',
    `module.exports = [require(${JSON.stringify(request)}), require.context(${JSON.stringify(
      './context' + suffix,
    )}, false, /\\.js$/)('./value.js')];`,
  );
  const files = await bundleFixturePackage();
  expect(files.web['bundle.js'].toString()).toContain('42');
  expect(files.web['bundle.js'].toString()).toContain('43');
});

it.each(['absolute import', 'symlink import', 'context import', 'asset variant'])(
  'rejects reads outside the package through %s',
  async (kind) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-private-'));
    try {
      const filename = path.join(outside, 'private.json');
      fixture.write('image.png', 'fixture image');
      fs.writeFileSync(filename, '{"private":"local fixture"}');
      let source = `require(${JSON.stringify(filename)})`;
      if (kind === 'symlink import') {
        fs.symlinkSync(filename, path.join(fixture.root, 'linked.json'));
        source = 'require("./linked.json")';
      } else if (kind === 'context import') {
        source = `require.context(${JSON.stringify(outside)}, false, /\\.json$/)`;
      } else if (kind === 'asset variant') {
        fs.symlinkSync(filename, path.join(fixture.root, 'image@2x.png'));
        source = 'require("./image.png")';
      }
      fixture.write('index.js', `module.exports = ${source};`);
      await expect(bundleFixturePackage()).rejects.toThrow(
        'Package files must remain inside the package directory',
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  },
);

it('observes loader evaluation, pitching, and execution when the guard is disabled', async () => {
  const errors = await compileFixtureEntry('!!./loader.js!./input.js', (config) => {
    config.plugins = config.plugins?.filter((plugin) => !(plugin instanceof RestrictLoadersPlugin));
  });
  expect(errors).toEqual([]);
  expect(recordExecution.mock.calls).toEqual([['evaluate'], ['pitch'], ['execute']]);
});

it('observes Babel configuration execution when discovery is enabled', async () => {
  const untrustedConfig = `require('process').emit(${JSON.stringify(
    executionEvent,
  )}, 'configure'); module.exports = {};`;
  fixture.write('babel.config.js', untrustedConfig);
  fixture.write('.babelrc.js', untrustedConfig);
  const errors = await compileFixtureEntry('./input.js', (config) => {
    const babelRule = config.module!.rules![1] as webpack.RuleSetRule;
    const babelUse = babelRule.use as { options: Record<string, unknown> };
    babelUse.options.configFile = path.join(fixture.root, 'babel.config.js');
    babelUse.options.babelrc = true;
    babelUse.options.babelrcRoots = fixture.root;
  });
  expect(errors).toEqual([]);
  expect(recordExecution.mock.calls).toEqual([['configure'], ['configure']]);
});

beforeEach(() => {
  // Use the bundler's in-process minifier for these single-file bundles
  process.env = { ...process.env, SNACKAGER_BUNDLER: '1' };
  fixture = new FixturePackage();
  process.on(executionEvent, recordExecution);
  fixture.writeManifest();
  fixture.write('input.js', 'module.exports = 42;');
  // Use a process event so the fixture can report loader execution across module contexts
  fixture.write(
    'loader.js',
    `
    const recordExecution = (phase) => require('process').emit(${JSON.stringify(
      executionEvent,
    )}, phase);
    recordExecution('evaluate');
    module.exports = function () { recordExecution('execute'); return 'module.exports = 42;'; };
    module.exports.pitch = function () { recordExecution('pitch'); };
  `,
  );
});

afterEach(() => {
  installDependencies.mockReset();
  process.removeListener(executionEvent, recordExecution);
  fixture.remove();
});

it.each(['ios', 'android'])('stops after %s fails to build a package module', async (platform) => {
  const run = spyOn(webpack.Compiler.prototype, 'run');
  fixture.write('index.js', 'require("missing-peer"); module.exports = require("./broken");');
  fixture.write('broken.js', 'module.exports = 42;');
  fixture.write(`broken.${platform}.js`, 'module.exports = ;');
  const failure = await bundleFixturePackage({ platforms: ['ios', 'android', 'web'] }).catch(
    (e: unknown) => e,
  );
  expect(failure).toBeInstanceOf(UnbundleablePackageError);
  expect(failure).toMatchObject({
    retryable: false,
    message: expect.stringContaining(`broken.${platform}.js`),
  });
  expect(run).toHaveBeenCalledTimes(platform === 'ios' ? 1 : 2);
  expect(installDependencies).not.toHaveBeenCalled();
});

it('stops after iOS fails to build a module reached through a directory index', async () => {
  const run = spyOn(webpack.Compiler.prototype, 'run');
  fixture.writeManifest({ browser: { 'unused-peer': false } });
  fixture.write('index.js', 'require("missing-peer"); module.exports = require("./lib");');
  fixture.write('lib/index.js', 'module.exports = 42;');
  fixture.write('lib/index.ios.js', 'module.exports = ;');
  const failure = await bundleFixturePackage({ platforms: ['ios', 'android', 'web'] }).catch(
    (e: unknown) => e,
  );
  expect(failure).toMatchObject({ message: expect.stringContaining('lib/index.ios.js') });
  expect(run).toHaveBeenCalledTimes(1);
  expect(installDependencies).not.toHaveBeenCalled();
});

it.each(['dependency', 'directory import'])(
  'retries when a missing subpath changes a %s',
  async (source) => {
    fixture.writeManifest({ main: './index' });
    if (source === 'dependency') {
      fixture.write('index.ios.js', 'module.exports = require("peer");');
      fixture.write('node_modules/peer/package.json', '{"name":"peer","version":"1.0.0"}');
      fixture.write('node_modules/peer/index.js', 'module.exports = require("../../broken");');
      fixture.write('broken.js', 'module.exports = ;');
    } else {
      fixture.write('index.ios.js', 'module.exports = require("./lib");');
      fixture.write('lib/package.json', '{"react-native":"../node_modules/peer/native"}');
      fixture.write('lib/index.js', 'module.exports = ;');
    }
    fixture.write('index.android.js', 'module.exports = require("peer/android");');
    installDependencies.mockImplementationOnce(() => {
      fixture.write('node_modules/peer/index.js', 'module.exports = 42;');
      fixture.write('node_modules/peer/native.js', 'module.exports = 42;');
      fixture.write('node_modules/peer/android.js', 'module.exports = 43;');
    });
    const files = await bundleFixturePackage({ platforms: ['ios', 'android'] });
    expect(files.ios['bundle.js'].toString()).toContain('42');
    expect(files.android['bundle.js'].toString()).toContain('43');
  },
);

it('retries when a browser mapping redirects a directory to a fallback index', async () => {
  fixture.writeManifest({ main: './index', browser: { './lib': './redirect' } });
  fixture.write(
    'redirect/package.json',
    '{"react-native":"../node_modules/peer/native","main":"../lib/index.js"}',
  );
  fixture.write('index.ios.js', 'module.exports = require("./lib");');
  fixture.write('index.android.js', 'module.exports = require("peer/native");');
  fixture.write('lib/index.js', 'module.exports = ;');
  installDependencies.mockImplementationOnce(() => {
    fixture.write('node_modules/peer/native.js', 'module.exports = "installed native file";');
  });
  const files = await bundleFixturePackage({ platforms: ['ios', 'android'] });
  for (const platform of ['ios', 'android']) {
    expect(files[platform]['bundle.js'].toString()).toContain('installed native file');
  }
});

it('leaves out web when only the .web.js module fails to build', async () => {
  fixture.write('index.js', 'module.exports = require("./broken");');
  fixture.write('broken.js', 'module.exports = 42;');
  fixture.write('broken.web.js', 'module.exports = ;');
  const files = await bundleFixturePackage({ platforms: ['ios', 'android', 'web'] });
  expect(files.ios['bundle.js'].length).toBeGreaterThan(0);
  expect(files.android['bundle.js'].length).toBeGreaterThan(0);
  expect(files.web['bundle.js'].length).toBe(0);
});

// Builds install @babel/runtime beside the package for the helpers that transformed code imports
function installBabelRuntime(): void {
  fs.cpSync(
    path.dirname(require.resolve('@babel/runtime/package.json')),
    path.join(fixture.root, 'node_modules/@babel/runtime'),
    { recursive: true },
  );
}

function bundleFixturePackage(
  options: Partial<Parameters<typeof packageBundle>[0]> = {},
): ReturnType<typeof packageBundle> {
  return packageBundle(fixture.bundleOptions(options));
}

async function compileFixtureEntry(
  entry: string,
  configure?: (config: webpack.Configuration) => void,
): Promise<webpack.StatsError[]> {
  const config = makeConfig({
    root: fixture.root,
    entry,
    platform: 'web',
    externals: [],
    output: { path: path.join(fixture.root, 'output'), filename: 'bundle.js', library: 'fixture' },
    assets: { path: path.join(fixture.root, 'output/assets'), publicPath: '/assets' },
  });
  configure?.(config);
  return (await compile(config)).errors;
}
