import { expect, it, mock, spyOn } from 'bun:test';

mock.module('../../config', () => ({
  default: {
    s3: { region: 'eu-west-1' },
    aws: { access_key: 'access_key', secret_key: 'secret_key' },
  },
}));

it('keeps API requests in the configured region', () => {
  const constructor = spyOn(require('@aws-sdk/client-s3'), 'S3Client');
  const { s3 }: typeof import('../aws') = require('../aws');
  expect(constructor).toHaveBeenCalledWith(
    expect.objectContaining({
      region: 'eu-west-1',
      credentials: { accessKeyId: 'access_key', secretAccessKey: 'secret_key' },
      expectContinueHeader: false,
      requestHandler: { socketTimeout: 120_000 },
    }),
  );
  expect(s3.config.followRegionRedirects).toBe(false);
});
