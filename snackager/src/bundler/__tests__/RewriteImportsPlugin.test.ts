import { transformSync } from '@babel/core';
import { expect, it } from 'bun:test';

import RewriteImportsPlugin from '../RewriteImportsPlugin';

it('rewrites ESM Babel helper paths in imports, re-exports and requires to the CommonJS helpers', () => {
  const source = [
    'import extend from "@babel/runtime/helpers/esm/extends";',
    'export { default as spread } from "@babel/runtime/helpers/esm/objectSpread2";',
    'require("@babel/runtime/helpers/esm/defineProperty");',
  ].join('\n');
  expect(transform(source)).toBe(
    [
      'import extend from "@babel/runtime/helpers/extends";',
      'export { default as spread } from "@babel/runtime/helpers/objectSpread2";',
      'require("@babel/runtime/helpers/defineProperty");',
    ].join('\n'),
  );
});

it('leaves other specifiers and calls unchanged', () => {
  const source = [
    'import "@babel/runtime/helpers/esm/extends.mjs";',
    'import other from "lib/@babel/runtime/helpers/esm/extends";',
    'export const local = 1;',
    'export { other };',
    'require(name);',
    'require();',
    'load("@babel/runtime/helpers/esm/extends");',
    'module.require("@babel/runtime/helpers/esm/extends");',
  ].join('\n');
  expect(transform(source)).toBe(source);
});

function transform(source: string): string | null | undefined {
  return transformSync(source, {
    babelrc: false,
    configFile: false,
    plugins: [RewriteImportsPlugin],
  })?.code;
}
