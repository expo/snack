import { expect, it, mock } from 'bun:test';

import { s3 } from '../../external/__mocks__/aws';

mock.module('../../config', () => ({ default: { s3: { bucket: 'bucket' } } }));
const { default: addS3Redirect }: typeof import('../addS3Redirect') = require('../addS3Redirect');

it('stores new s3 website redirect', async () => {
  s3.putObject.mockReturnValue({
    promise: async () => ({
      ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
      VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
    }),
  });
  expect(await addS3Redirect('from', 'to')).toMatchObject({
    ETag: '"6805f2cfc46c0f04559748bb039d69ae"',
    VersionId: 'tpf3zF08nBplQK1XLOefGskR7mGDwcDk',
  });
  expect(s3.putObject).toHaveBeenCalledWith(
    expect.objectContaining({
      ACL: 'public-read',
      Body: '',
      Bucket: 'bucket',
      Key: 'from',
      WebsiteRedirectLocation: '/to',
    }),
  );
});

it('returns undefined on redirect failure', async () => {
  s3.putObject.mockReturnValue({
    promise: async () => {
      throw new Error();
    },
  });
  expect(await addS3Redirect('from', 'to')).toBeUndefined();
});
