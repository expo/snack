import { expect, it } from 'bun:test';

import parseRequest from '../parseRequest';

it.each([
  '/..',
  '/@../lodash',
  '/@scope/.',
  '/@scope/..',
  '/lodash/../private',
  '/lodash/src/..\\private',
  '/lodash?platforms=ios,invalid',
  '/lodash?platforms=../private',
  '/lodash?platforms=ios&platforms=web',
])('rejects unsafe package paths or platforms: %s', (url) => {
  expect(() => parseRequest(url)).toThrow();
});

const scoped = { scope: 'scoped', qualified: '@scoped/lodash' };
const deep = { deep: 'bounce/index' };
const tagged = { tag: '14.5.2' };

it.each([
  ['/lodash', {}],
  ['/@scoped/lodash', scoped],
  ['/lodash/bounce/index', deep],
  ['/lodash/bounce/index?platforms=ios', { ...deep, platforms: ['ios'] }],
  ['/lodash@14.5.2', tagged],
  ['/lodash/bounce/index@14.5.2', { ...deep, ...tagged }],
  [
    '/lodash/bounce/index?sdkVersion=49.0.0&platforms=ios',
    { ...deep, sdkVersion: '49.0.0', platforms: ['ios'] },
  ],
  [
    '/lodash/bounce/index?platforms=android,ios,android',
    { ...deep, platforms: ['ios', 'android'] },
  ],
  [
    '/@scoped/lodash/bounce/index@14.5.2?platforms=ios',
    { ...scoped, ...deep, ...tagged, platforms: ['ios'] },
  ],
])('parses %s', (url, fields) => {
  expect(parseRequest(url)).toStrictEqual({
    qualified: 'lodash',
    scope: undefined,
    id: 'lodash',
    tag: 'latest',
    deep: undefined,
    platforms: ['ios', 'android', 'web'],
    rebuild: false,
    bypassMetadataCache: false,
    versionSnackager: false,
    sdkVersion: undefined,
    ...fields,
  });
});
