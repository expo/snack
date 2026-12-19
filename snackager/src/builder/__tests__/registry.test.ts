import { expect, it, spyOn } from 'bun:test';
import { PassThrough, Readable } from 'node:stream';

import { maxJobBytes, readFrames, type Frame } from '../protocol';
import { serveRegistry } from '../registry';

const request = {
  header: { type: 'tarball', id: 1, name: 'fixture', spec: '1.0.0' },
  body: Buffer.alloc(0),
};
const done = { header: { type: 'done' }, body: Buffer.alloc(0) };

async function exchange(...messages: Frame[]): Promise<Frame[]> {
  const replies = new PassThrough();
  const output = serveRegistry(Readable.from(messages), replies, new AbortController().signal);
  for await (const frame of output) {
    expect(frame).toEqual(done);
  }
  replies.end();
  const result: Frame[] = [];
  for await (const frame of readFrames(replies, maxJobBytes)) {
    result.push(frame);
  }
  return result;
}

it('never fetches a tarball that the supervisor did not resolve', async () => {
  const fetch = spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  const replies = await exchange(request, done);
  expect(replies).toMatchObject([{ header: { id: 1, type: 'error' } }]);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects late registry traffic after a result', async () => {
  await expect(exchange(done, request)).rejects.toThrow(/Invalid registry/);
});

it('answers an invalid package name with an error that fails the build for a day', async () => {
  const replies = await exchange(
    { header: { type: 'pkg', id: 1, name: 'node_modules', spec: '*' }, body: Buffer.alloc(0) },
    done,
  );
  expect(replies).toMatchObject([
    { header: { id: 1, type: 'error', name: 'UnbundleablePackageError', retryable: false } },
  ]);
});
