import { beforeEach, expect, it, mock } from 'bun:test';
import { gunzipSync } from 'node:zlib';

import { encodeArtifact } from '../../builder/artifacts';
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

it.each(['bundle.js', '1.bundle.js', 'bundle.js.map'])(
  'stores %s as gzip at the original key when compression saves space',
  async (file) => {
    const key = `snackager-1/fixture@1.0.0-ios/${file}`;
    const source = Buffer.from('const label = "café ☕";\n'.repeat(4));
    const { body, encoding } = await encodeArtifact(
      { platform: 'ios', path: file, body: source, encoding: 'identity' },
      true,
    );
    await uploadFile(key, body, encoding);

    const [upload] = s3.upload.mock.calls[0];
    expect(upload).toMatchObject({
      Bucket: 'bucket',
      Key: key,
      ContentEncoding: 'gzip',
      ACL: 'public-read',
      CacheControl: 'public, max-age=31536000',
    });
    expect(upload.Body.length).toBeLessThan(source.length);
    expect(upload.Body).toBe(body);
    expect(gunzipSync(upload.Body).equals(source)).toBe(true);
  },
);

it.each([
  ['a smaller raw bundle', 'bundle.js', Buffer.from('42')],
  ['an empty bundle', 'bundle.js', Buffer.alloc(0)],
  ['a completion marker', '.done', Buffer.alloc(0)],
  ['a media asset', 'assets/icon.png', Buffer.alloc(2048)],
] as const)('leaves %s unencoded', async (_description, file, body) => {
  const result = await encodeArtifact(
    { platform: 'web', path: file, body, encoding: 'identity' },
    true,
  );
  await uploadFile(`fixture@1.0.0-web/${file}`, result.body, result.encoding);
  const [upload] = s3.upload.mock.calls[0];
  expect(upload.Body).toBe(body);
  expect(upload).not.toHaveProperty('ContentEncoding');
});

it('propagates an upload failure', async () => {
  s3.upload.mockReturnValue({
    promise: async () => {
      throw new Error();
    },
  });
  await expect(uploadFile('my-file', testBody)).rejects.toThrow();
});
