import { expect, it, spyOn } from 'bun:test';
import { PassThrough, Readable, Writable } from 'node:stream';

import { maxJobBytes, readFrames, type Frame } from '../protocol';
import { maxRequests, serveRegistry } from '../registry';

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
  await expect(exchange(done, request)).rejects.toThrow(
    'The bundler sent a registry request after its build output.',
  );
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

it('serves on when a reply cannot be written because the bundler stopped reading', async () => {
  const stdin = new Writable({
    write: (_chunk, _encoding, callback) =>
      callback(Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' })),
  });
  stdin.on('error', () => {});
  const output = serveRegistry(
    Readable.from([
      { header: { type: 'pkg', id: 1, name: 'node_modules', spec: '*' }, body: Buffer.alloc(0) },
      done,
    ]),
    stdin,
    new AbortController().signal,
  );
  const frames: Frame[] = [];
  for await (const frame of output) {
    frames.push(frame);
  }
  expect(frames).toEqual([done]);
});

it('names the limit when a build makes too many registry requests', async () => {
  const requests = Array.from({ length: maxRequests + 1 }, (_, i) => ({
    header: { type: 'tarball', id: i + 1, name: 'fixture', spec: '1.0.0' },
    body: Buffer.alloc(0),
  }));
  // Discard the replies, which would fill a buffer that nothing reads
  const stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  const output = serveRegistry(
    Readable.from([...requests, done]),
    stdin,
    new AbortController().signal,
  );
  await expect(Array.fromAsync(output)).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: `Installing this package takes more than ${maxRequests.toLocaleString(
      'en-US',
    )} package downloads, the limit for one build.`,
    retryable: false,
  });
});
