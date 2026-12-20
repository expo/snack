import { expect, it } from 'bun:test';

import findVersion from '../findVersion';
import peerDependencyVersion from '../peerDependencyVersion';

it.each([
  ['^18.2.0', '18.2.0'],
  ['~1.2', '1.2.0'],
  ['^4', '4.0.0'],
  ['1.2.3', '1.2.3'],
  ['^1.0.0-beta.2', '1.0.0-beta.2'],
  ['^19.2.0-next.0', '19.2.0-next.0'],
  ['v1.2.3+expo.1', '1.2.3+expo.1'],
  ['16.8.0 - 18', '18.0.0'],
  ['^0.2.1 || ^1.0.0', '1.0.0'],
  ['^5.15.4 || ^4.15.4', '4.15.4'],
  ['^4 || >=2 <4', '4.0.0'],
])('keeps the final named version of %p when the declaration accepts %p', (range, version) => {
  expect(peerDependencyVersion(range)).toBe(version);
});

it.each([
  ['>=16.8.0', '^16.8.0'],
  ['>4.0.0', '^4.0.0'],
  ['>4', '^5.0.0'],
  ['>= 0.60', '^0.60.0'],
  ['>=4 *', '^4.0.0'],
  ['^3.0.0 || >=4', '^4.0.0'],
])('answers %p, whose last alternative has only a lower bound, as %p', (range, version) => {
  expect(peerDependencyVersion(range)).toBe(version);
});

it.each([
  ['12.x || 13.x', '13.x'],
  ['1.2.x', '1.2.x'],
  ['0.x', '0.x'],
  ['>=2.5 <4', '>=2.5 <4'],
  ['>=2\n<4', '>=2 <4'],
  ['* >=2 <4', '* >=2 <4'],
  ['>1.0.0 <2', '>1.0.0 <2'],
  ['<5', '<5'],
  ['>2 <1', '>2 <1'],
  ['2 - 1', '2 - 1'],
  ['*', '*'],
  ['', ''],
])('keeps the final alternative of %p as %p for registry lookup', (range, version) => {
  expect(peerDependencyVersion(range)).toBe(version);
});

it('answers a dist-tag as itself', () => {
  expect(peerDependencyVersion('latest')).toBe('latest');
});

it('resolves a bounded peer range when the registry has no release at its lower endpoint', () => {
  const selector = peerDependencyVersion('>=1.3.0 <3');
  const meta = { name: 'webpack', versions: ['2.7.0', '3.0.0'], 'dist-tags': {} };
  expect(findVersion(meta.name, meta, selector).version).toBe('2.7.0');
});
