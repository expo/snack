import { expect, it, mock } from 'bun:test';

class S3 {
  constructor(readonly options?: object) {}
}

const update = mock();
mock.module('aws-sdk', () => ({ default: { S3, config: { update } } }));
mock.module('../../config', () => ({
  default: {
    s3: { region: 'eu-west-1' },
    aws: { access_key: 'access_key', secret_key: 'secret_key' },
  },
}));

it('configures AWS once and creates separate S3 clients with their own options', () => {
  const { createS3Client, s3 }: typeof import('../aws') = require('../aws');
  const options = { region: 'us-east-1' };
  const client = createS3Client(options);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({
    accessKeyId: 'access_key',
    secretAccessKey: 'secret_key',
    region: 'eu-west-1',
  });
  expect(s3).toBeInstanceOf(S3);
  expect(client).toBeInstanceOf(S3);
  expect(client).not.toBe(s3);
  expect(client).toMatchObject({ options });
});
