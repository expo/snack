import { beforeEach, expect, it, mock } from 'bun:test';

import { s3 } from '../../external/__mocks__/aws';

mock.module('../../config', () => ({ default: { s3: { bucket: 'bucket' } } }));
const { default: uploadFile }: typeof import('../uploadFile') = require('../uploadFile');

const testBody = Buffer.from('content');

beforeEach(() => {
  s3.upload.mockReturnValue({ promise: mock().mockResolvedValue({}) });
});

it('uploads new file to s3', async () => {
  s3.upload.mockReturnValue({
    promise: async () => ({
      ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
      VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
    }),
  });
  expect(await uploadFile('my-file', testBody)).toMatchObject({
    ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
    VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
  });
  expect(s3.upload).toHaveBeenCalledWith(
    expect.objectContaining({
      ACL: 'public-read',
      Body: testBody,
      Bucket: 'bucket',
      Key: 'my-file',
    }),
  );
});

it('logs an upload failure without throwing', async () => {
  s3.upload.mockReturnValue({
    promise: async () => {
      throw new Error();
    },
  });
  expect(await uploadFile('my-file', testBody)).toBeUndefined();
});
