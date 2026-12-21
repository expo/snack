import { describe, expect, it, mock } from 'bun:test';

import { s3, sent } from '../../external/__mocks__/aws';
import { GitSnackObj } from '../../../../shared/types';

mock.module('../../config', () => ({ default: { s3: { imports_bucket: 'imports' } } }));
const {
  getCachedObj,
  cacheObj,
  removeFromCache,
}: typeof import('../cacheSnackObj') = require('../cacheSnackObj');

const testSnackObject: GitSnackObj = {
  date: new Date().toISOString(),
  sdkVersion: '39.0.0',
  dependencies: {},
  files: {},
};

describe('cacheObj', () => {
  it('stores imports privately without browser caching', async () => {
    s3.send.mockResolvedValue({});
    expect(await cacheObj(testSnackObject, 'my-file')).toBeUndefined();
    expect(sent()).toEqual([
      {
        command: 'PutObjectCommand',
        input: {
          CacheControl: 'private, no-store',
          Body: expect.any(String),
          Bucket: 'imports',
          Key: 'my-file',
        },
      },
    ]);
  });

  it('throws on error', async () => {
    s3.send.mockRejectedValue(new Error('test'));
    await expect(cacheObj(testSnackObject, 'my-file')).rejects.toThrow('CacheObj failure: test');
  });
});

describe('getCachedObj', () => {
  it('retrieves cached file from s3', async () => {
    s3.send.mockResolvedValue({
      Body: { transformToString: async () => JSON.stringify({ file: { name: 'cached' } }) },
    });
    expect(await getCachedObj('my-file')).toHaveProperty('file.name', 'cached');
    expect(sent()).toEqual([
      { command: 'GetObjectCommand', input: { Bucket: 'imports', Key: 'my-file' } },
    ]);
  });

  it('doesnt throw on error', async () => {
    s3.send.mockRejectedValue(new Error());
    expect(await getCachedObj('my-file')).toBeUndefined();
  });

  it('answers nothing for an object without a body', async () => {
    s3.send.mockResolvedValue({});
    expect(await getCachedObj('my-file')).toBeUndefined();
  });
});

describe('removeFromCache', () => {
  it('removes cached file from s3', async () => {
    s3.send.mockResolvedValue({});
    expect(await removeFromCache('my-file')).toBeUndefined();
    expect(sent()).toEqual([
      { command: 'DeleteObjectCommand', input: { Bucket: 'imports', Key: 'my-file' } },
    ]);
  });

  it('doesnt throw on error', async () => {
    s3.send.mockRejectedValue(new Error());
    expect(await removeFromCache('my-file')).toBeUndefined();
  });
});
