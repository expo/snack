import { expect, it } from 'bun:test';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import config from '../../config';
import { nativeModules } from '../nativeModules';

const sampleModules = [{ npmPackage: 'expo-modules-core', versionRange: '~1.5.10' }];

it('reuses all versions from one successful SDK lookup', async () => {
  const request = spyOnFetch().mockResolvedValueOnce(Response.json({ data: sampleModules }));
  const result = await nativeModules('49.0.0');
  expect(result).toEqual({ 'expo-modules-core': '~1.5.10' });
  expect(result?.['expo-modules-extra']).toBeUndefined();
  expect(await nativeModules('49.0.0')).toBe(result);
  expect(request).toHaveBeenCalledTimes(1);
});

it('treats an empty versioned SDK response and failed lookups as unavailable and retries them', async () => {
  const request = spyOnFetch()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ data: [] }))
    .mockResolvedValueOnce(Response.json({ data: sampleModules }));
  expect(await nativeModules('199.0.0')).toBeNull();
  expect(await nativeModules('199.0.0')).toBeNull();
  expect(await nativeModules('199.0.0')).toEqual({ 'expo-modules-core': '~1.5.10' });
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(['../49.0.0', '49.0.0-beta', '201.0.0'])(
  'answers no versions for an invalid SDK version %p without asking for them',
  async (sdkVersion) => {
    const request = spyOnFetch();
    expect(await nativeModules(sdkVersion)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  },
);

it('asks for the unversioned SDK by name and allows an empty list', async () => {
  const request = spyOnFetch().mockResolvedValue(Response.json({ data: [] }));
  expect(await nativeModules('UNVERSIONED')).toEqual({});
  expect(request.mock.calls[0][0]).toBe(`${config.api.url}/v2/sdks/UNVERSIONED/native-modules`);
});

it('answers no versions after an HTTP error and asks again next time', async () => {
  const request = spyOnFetch()
    .mockResolvedValueOnce(Response.json({ data: sampleModules }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: sampleModules }));
  expect(await nativeModules('198.0.0')).toBeNull();
  expect(await nativeModules('198.0.0')).toEqual({ 'expo-modules-core': '~1.5.10' });
  expect(request).toHaveBeenCalledTimes(2);
});

it('evicts the oldest SDK after caching 64 newer versions', async () => {
  const request = spyOnFetch().mockImplementation(async () =>
    Response.json({ data: sampleModules }),
  );
  const versions = Array.from({ length: 65 }, (_, i) => `${100 + i}.0.0`);
  for (const sdkVersion of versions) {
    await nativeModules(sdkVersion);
  }
  expect(request).toHaveBeenCalledTimes(65);
  for (const sdkVersion of versions.slice(1)) {
    await nativeModules(sdkVersion);
  }
  expect(request).toHaveBeenCalledTimes(65);
  await nativeModules(versions[0]);
  expect(request).toHaveBeenCalledTimes(66);
});
