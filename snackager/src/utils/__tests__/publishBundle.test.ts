import { expect, it } from 'bun:test';

import { s3 } from '../../external/__mocks__/aws';

const { publishBundle }: typeof import('../publishBundle') = require('../publishBundle');
const files = ['bundle.js', 'chunk.js'].map((path) => ({
  platform: 'ios',
  path,
  encoding: 'identity' as const,
  body: Buffer.from(path),
}));

it('waits for outstanding uploads without publishing redirects or markers on failure', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const order: string[] = [];
  s3.upload
    .mockReturnValueOnce({
      promise: async () => {
        throw new Error('upload failed');
      },
    })
    .mockReturnValueOnce({
      promise: async () => {
        await pending;
        order.push('finished');
      },
    });
  const result = publishBundle(files, 'fixture', 'latest').catch((e) => order.push(e.message));
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await result;
  expect(order).toEqual(['finished', 'upload failed']);
  expect(s3.upload).toHaveBeenCalledTimes(2);
  expect(s3.putObject).not.toHaveBeenCalled();
});

it('writes all data before redirects and marks the version complete last', async () => {
  const keys: string[] = [];
  const write = ({ Key }: { Key: string }): { promise: () => Promise<void> } => ({
    promise: async () => {
      keys.push(Key);
    },
  });
  s3.upload.mockImplementation(write);
  s3.putObject.mockImplementation(write);
  await publishBundle(files, 'fixture', 'latest');
  expect(keys).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
    'latest-ios/bundle.js',
    'latest-ios/.done',
    'fixture-ios/.done',
  ]);
});
