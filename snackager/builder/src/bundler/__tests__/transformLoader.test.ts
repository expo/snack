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
  ['flow.js', 'opaque type Token = string; module.exports = 42;'],
])('passes %s and its input map to Babel', (filename, source) => {
  const callback = mock();
  const context: Pick<
    LoaderContext,
    'resourcePath' | 'callback' | 'async' | 'getOptions' | 'resolve'
  > = {
    getOptions: mock().mockReturnValue({ caller: { platform: 'ios' } }),
    async: () => callback,
    resolve: (_context, _request, done) => done(new Error('No runtime')),
    resourcePath: filename,
    callback,
  };
  const inputMap = { version: 3, sources: [filename], names: [], mappings: 'AAAA' };
  transformLoader.call(context as LoaderContext, source, inputMap);
  expect(babelLoader).toHaveBeenCalledTimes(1);
  expect(babelLoader.mock.contexts[0]).toBe(context);
  expect(babelLoader).toHaveBeenCalledWith(source, inputMap);
  expect(context.callback).not.toHaveBeenCalled();
});
