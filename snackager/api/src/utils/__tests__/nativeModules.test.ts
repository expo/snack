import { expect, it } from 'bun:test';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import config from '../../config';
import { nativeModules } from '../nativeModules';

it('reuses all versions from one successful SDK lookup', async () => {
  const request = spyOnFetch().mockResolvedValueOnce(
    Response.json({
      data: [{ npmPackage: 'expo-modules-core', versionRange: '~1.5.10' }],
    }),
  );
  const result = await nativeModules('49.0.0');
  expect(result).toEqual({ 'expo-modules-core': '~1.5.10' });
  expect(result?.['expo-modules-extra']).toBeUndefined();
  expect(await nativeModules('49.0.0')).toBe(result);
  expect(request).toHaveBeenCalledTimes(1);
});

it('distinguishes a failed lookup from an empty SDK and retries the failure', async () => {
  spyOnFetch()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ data: [] }));
  expect(await nativeModules('999.999.999')).toBeNull();
  expect(await nativeModules('999.999.999')).toEqual({});
});

it.each(['49', '49.0.0-beta', '../49.0.0'])(
  'answers no versions for the SDK version %p without asking for them',
  async (sdkVersion) => {
    const request = spyOnFetch();
    expect(await nativeModules(sdkVersion)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  },
);

it('asks for the unversioned SDK by name', async () => {
  const request = spyOnFetch().mockResolvedValue(Response.json({ data: [] }));
  expect(await nativeModules('UNVERSIONED')).toEqual({});
  expect(request.mock.calls[0][0]).toBe(`${config.api.url}/v2/sdks/UNVERSIONED/native-modules`);
});

it('answers no versions after an HTTP error and asks again next time', async () => {
  const request = spyOnFetch()
    .mockResolvedValueOnce(
      Response.json({ data: [{ npmPackage: 'expo', versionRange: '~998.0.0' }] }, { status: 503 }),
    )
    .mockResolvedValueOnce(Response.json({ data: [] }));
  expect(await nativeModules('998.0.0')).toBeNull();
  expect(await nativeModules('998.0.0')).toEqual({});
  expect(request).toHaveBeenCalledTimes(2);
});

it('evicts the oldest SDK after caching 64 newer versions', async () => {
  const request = spyOnFetch().mockImplementation(async () => Response.json({ data: [] }));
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
