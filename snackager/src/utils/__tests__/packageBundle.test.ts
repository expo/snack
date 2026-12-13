import { expect, it, mock } from 'bun:test';

const fetch = mock();
mock.module('node-fetch', () => ({ default: fetch }));
const { getBundledVersionAsync }: typeof import('../packageBundle') = require('../packageBundle');

it('resolves a native module version only when the SDK lists the package', async () => {
  const version = { npmPackage: 'expo-modules-core', versionRange: '~1.5.10' };
  fetch.mockImplementation(async () => Response.json({ data: [version] }));
  expect(await getBundledVersionAsync('expo-modules-core', '49.0.0')).toBe('~1.5.10');
  expect(await getBundledVersionAsync('expo-modules-extra', '49.0.0')).toBeNull();
  fetch.mockResolvedValueOnce(Response.json({ data: [] }));
  expect(await getBundledVersionAsync('expo-modules-core', '999.999.999')).toBeNull();
});
