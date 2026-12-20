import { expect, it } from 'bun:test';

import { s3, sent } from '../../external/__mocks__/aws';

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
  s3.send.mockRejectedValueOnce(new Error('upload failed')).mockImplementationOnce(async () => {
    await pending;
    order.push('finished');
  });
  const result = publishBundle(files, 'fixture', 'latest').catch((e) => order.push(e.message));
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await result;
  expect(order).toEqual(['finished', 'upload failed']);
  expect(sent().map(({ input }) => input.Key)).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
  ]);
});

it('writes all data before redirects and marks the version complete last', async () => {
  s3.send.mockResolvedValue({});
  await publishBundle(files, 'fixture', 'latest');
  expect(sent().map(({ input }) => input.Key)).toEqual([
    'fixture-ios/bundle.js',
    'fixture-ios/chunk.js',
    'latest-ios/bundle.js',
    'latest-ios/.done',
    'fixture-ios/.done',
  ]);
});
