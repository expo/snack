import { expect, it } from 'bun:test';
import process from 'node:process';

import parseRequest from '../parseRequest';

it.each([
  '/..',
  '/@../lodash',
  '/@scope/.',
  '/@scope/..',
  '/lodash/.',
  '/lodash/./index',
  '/lodash/lib/./index',
  '/lodash/../private',
  '/lodash/src/..\\private',
  '/lodash/lib//index',
  '/lodash/lib/',
  '/lodash/lib#frag',
  '/lodash/lib\x00index',
  '/lodash/lib\x7findex',
  '/lodash?platforms=ios,invalid',
  '/lodash?platforms=../private',
  '/lodash?platforms=ios&platforms=web',
  '/lodash?sdkVersion=',
  '/lodash?sdkVersion=0.0.0',
  '/lodash?sdkVersion=058.0.0',
  '/lodash?sdkVersion=58.1.0',
  '/lodash?sdkVersion=58.0.1',
  '/lodash?sdkVersion=201.0.0',
  '/lodash?sdkVersion=999.999.999',
  '/lodash?sdkVersion=49',
  '/lodash?sdkVersion=49.0.0-beta',
  '/lodash?sdkVersion=../49.0.0',
  '/lodash?sdkVersion=49.0.0&sdkVersion=50.0.0',
])('rejects unsafe package paths, platforms, or SDK versions: %s', (url) => {
  expect(() => parseRequest(url)).toThrow();
});

const scoped = { scope: 'scoped', qualified: '@scoped/lodash' };
const deep = { deep: 'bounce/index' };
const tagged = { tag: '14.5.2' };

it.each([
  ['/lodash', {}],
  ['/@scoped/lodash', scoped],
  ['/lodash/bounce/index', deep],
  ['/lodash/bounce~index', { deep: 'bounce~index' }],
  ['/lodash/bounce/index?platforms=ios', { ...deep, platforms: ['ios'] }],
  ['/lodash@14.5.2', tagged],
  ['/lodash/bounce/index@14.5.2', { ...deep, ...tagged }],
  [
    '/lodash/bounce/index?sdkVersion=49.0.0&platforms=ios',
    { ...deep, sdkVersion: '49.0.0', platforms: ['ios'] },
  ],
  ['/lodash?sdkVersion=1.0.0', { sdkVersion: '1.0.0' }],
  ['/lodash?sdkVersion=200.0.0', { sdkVersion: '200.0.0' }],
  ['/lodash?sdkVersion=UNVERSIONED', { sdkVersion: 'UNVERSIONED' }],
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

it.each([
  ['lodash', 'Failed to parse request'],
  ['/', 'Failed to parse request'],
  ['/react-native', "Bundling core module 'react-native' is prohibited"],
  [
    '/react-native/Libraries/Image/AssetRegistry',
    "Bundling core module 'react-native/Libraries/Image/AssetRegistry' is prohibited",
  ],
])('rejects %s', (url, message) => {
  expect(() => parseRequest(url)).toThrow(message);
});

it('reads sdkVersion and the cache options from the query', () => {
  expect(
    parseRequest('/lodash?sdkVersion=49.0.0&bypassCache=true&version_snackager=true'),
  ).toMatchObject({ sdkVersion: '49.0.0', bypassMetadataCache: true, versionSnackager: true });
});

it('rejects repeated boolean flags and double question marks', () => {
  process.env = { ...process.env, NODE_ENV: 'development' };
  expect(
    parseRequest(
      '/lodash?bypassCache=true&bypassCache=false&version_snackager=true&version_snackager=true&rebuild=true&rebuild=false',
    ),
  ).toMatchObject({
    bypassMetadataCache: false,
    versionSnackager: false,
    rebuild: false,
  });
  expect(parseRequest('/lodash??bypassCache=true')).toMatchObject({
    bypassMetadataCache: false,
  });
});

it.each([
  { when: 'with local files', variables: { DEBUG_LOCAL_FILES: '1' }, rebuild: true },
  { when: 'in development', variables: { NODE_ENV: 'development' }, rebuild: true },
  { when: 'in a deployed Snackager API', variables: { NODE_ENV: 'production' }, rebuild: false },
])('rebuilds on request $when: $rebuild', ({ variables, rebuild }) => {
  process.env = { ...process.env, ...variables };
  if (!('DEBUG_LOCAL_FILES' in variables)) {
    delete process.env.DEBUG_LOCAL_FILES;
  }
  expect(parseRequest('/lodash?rebuild=true').rebuild).toBe(rebuild);
  expect(parseRequest('/lodash?rebuild=1').rebuild).toBe(false);
});
