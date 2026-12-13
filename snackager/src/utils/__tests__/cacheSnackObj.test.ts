import { describe, expect, it, mock } from 'bun:test';

import { s3 } from '../../external/__mocks__/aws';
import { GitSnackObj } from '../../types';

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
    s3.upload.mockReturnValue({
      promise: async () => ({
        Body: JSON.stringify(testSnackObject),
      }),
    });
    expect(await cacheObj(testSnackObject, 'my-file')).toBeUndefined();
    expect(s3.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        CacheControl: 'private, no-store',
        Body: expect.any(String),
        Bucket: 'imports',
        Key: 'my-file',
      }),
    );
    expect(s3.upload.mock.calls[0][0]).not.toHaveProperty('ACL');
  });

  it('throws on error', async () => {
    s3.upload.mockReturnValue({
      promise: async () => {
        throw new Error('test');
      },
    });
    await expect(cacheObj(testSnackObject, 'my-file')).rejects.toThrow('CacheObj failure: test');
  });
});

describe('getCachedObj', () => {
  it('retrieves cached file from s3', async () => {
    s3.getObject.mockReturnValue({
      promise: async () => ({
        Body: JSON.stringify({ file: { name: 'cached' } }),
      }),
    });
    expect(await getCachedObj('my-file')).toHaveProperty('file.name', 'cached');
    expect(s3.getObject).toHaveBeenCalledWith({
      Bucket: 'imports',
      Key: 'my-file',
    });
  });

  it('doesnt throw on error', async () => {
    s3.getObject.mockReturnValue({
      promise: async () => {
        throw new Error();
      },
    });
    expect(await getCachedObj('my-file')).toBeUndefined();
  });
});

describe('removeFromCache', () => {
  it('removes cached file from s3', async () => {
    s3.deleteObject.mockReturnValue({
      promise: async () => '',
    });
    expect(await removeFromCache('my-file')).toBeUndefined();
    expect(s3.deleteObject).toHaveBeenCalledWith(
      expect.objectContaining({
        Bucket: 'imports',
        Key: 'my-file',
      }),
    );
  });

  it('doesnt throw on error', async () => {
    s3.deleteObject.mockReturnValue({
      promise: async () => {
        throw new Error();
      },
    });
    expect(await removeFromCache('my-file')).toBeUndefined();
  });
});
