import { expect, it, spyOn } from 'bun:test';

import { nativeModules } from '../nativeModules';

it('reuses all versions from one successful SDK lookup', async () => {
  const request = spyOn(global, 'fetch').mockResolvedValueOnce(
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
  spyOn(global, 'fetch')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ data: [] }));
  expect(await nativeModules('999.999.999')).toBeNull();
  expect(await nativeModules('999.999.999')).toEqual({});
});
