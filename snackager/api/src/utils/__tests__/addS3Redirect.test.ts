import { expect, it, mock } from 'bun:test';

import { s3, sent } from '../../external/__mocks__/aws';

mock.module('../../config', () => ({ default: { s3: { bucket: 'bucket' } } }));
const { default: addS3Redirect }: typeof import('../addS3Redirect') = require('../addS3Redirect');

it('stores new s3 website redirect', async () => {
  s3.send.mockResolvedValue({
    ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
    VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
  });
  expect(await addS3Redirect('from', 'to')).toMatchObject({
    ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
    VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
  });
  expect(sent()).toEqual([
    {
      command: 'PutObjectCommand',
      input: expect.objectContaining({
        ACL: 'public-read',
        Body: Buffer.alloc(0),
        Bucket: 'bucket',
        CacheControl: 'no-cache',
        Key: 'from',
        WebsiteRedirectLocation: '/to',
      }),
    },
  ]);
});

it('propagates a redirect failure', async () => {
  s3.send.mockRejectedValue(new Error());
  await expect(addS3Redirect('from', 'to')).rejects.toThrow();
});
