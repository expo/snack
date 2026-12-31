import { expect, it, mock } from 'bun:test';

const babelLoader = mock();
mock.module('babel-loader', () => babelLoader);
const {
  default: transformLoader,
}: typeof import('../transformLoader') = require('../transformLoader');

type LoaderContext = ThisParameterType<typeof transformLoader>;

it.each([
  ['component.js', 'module.exports = "codegenNativeComponent";'],
  ['commands.js', 'module.exports = "codegenNativeCommands";'],
  ['helper.js', 'module.exports = require("@babel/runtime/helpers/esm/extends");'],
  ['bailout.mtsx', '/* @flow */ module.exports = 42;'],
  ['computed.js', 'import value from "dep"; module["exports"] = value;'],
  ['escaped.js', 'import value from "dep"; module.expor\\u0074s = value;'],
  ['named.js', 'export const value = 42; Object.assign(exports, { value });'],
  ['flow.js', 'opaque type Token = string; module.exports = 42;'],
])('passes %s and its input map to Babel', (filename, source) => {
  const { context } = loaderContext(filename, 'ios');
  const inputMap = { version: 3, sources: [filename], names: [], mappings: 'AAAA' };
  transformLoader.call(context, source, inputMap);
  expect(babelLoader).toHaveBeenCalledTimes(1);
  expect(babelLoader.mock.contexts[0]).toBe(context);
  expect(babelLoader).toHaveBeenCalledWith(source, inputMap);
  expect(context.callback).not.toHaveBeenCalled();
});

it.each([
  ['@mark class View {}', /@mark/],
  ['function f(value = size) { var size = value; }', /value\s*=\s*size/],
  ['/** @jsxImportSource other */ module.exports = <a />;', /react\/jsx-runtime/],
  ['export * as values from "./values";', /export\s*\*\s*as/],
  ['class View { static { this.ready = true; } }', /static\s*\{/],
])('lowers %s before webpack without falling back to Babel', (source, syntax) => {
  const { context, callback } = loaderContext('index.js', 'web');
  transformLoader.call(context, source);
  expect(babelLoader).not.toHaveBeenCalled();
  expect(callback).toHaveBeenCalledTimes(1);
  const code = callback.mock.calls[0][1];
  expect(code).toBeString();
  expect(code).not.toMatch(syntax);
});

it.each([
  'module.exports = import("./other");',
  'module.exports = "export";',
  'module.exports = { import: true };',
])('keeps %s on noxcturnal without static ESM declarations', (source) => {
  const { context, callback } = loaderContext('index.js', 'ios');
  transformLoader.call(context, source);
  expect(babelLoader).not.toHaveBeenCalled();
  expect(callback).toHaveBeenCalledTimes(1);
});

function loaderContext(filename: string, platform: string) {
  const callback = mock();
  const context: Pick<
    LoaderContext,
    'resourcePath' | 'callback' | 'async' | 'snackagerPlatform' | 'resolve'
  > = {
    snackagerPlatform: platform,
    async: () => callback,
    resolve: (_context, _request, done) => done(new Error('No runtime')),
    resourcePath: filename,
    callback,
  };
  return { context: context as LoaderContext, callback };
}
