import { expect, it } from 'bun:test';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import {
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../errors';
import { receiveArtifacts } from '../artifacts';
import {
  buildError,
  describeFailure,
  maxOutputBytes,
  readFrames,
  writeFrame,
  type Header,
} from '../protocol';

const header = { type: 'file', platform: 'ios', path: 'bundle.js', encoding: 'gzip' };
const body = gzipSync('bundle');

it('decodes arbitrary chunk boundaries and preserves the exact gzip bytes', async () => {
  const output = new PassThrough();
  await writeFrame(output, header, body);
  await writeFrame(output, { type: 'done', sdkDependent: false });
  output.end();
  const bytes = await buffer(output);
  const chunks = Readable.from([...bytes].map((byte) => Buffer.from([byte])));
  const result = await receiveArtifacts(readFrames(chunks, maxOutputBytes), ['ios'], 'builder');
  expect(result).toEqual({
    files: [{ platform: 'ios', path: 'bundle.js', encoding: 'gzip', body }],
    sdkDependent: false,
  });
  const truncated = readFrames(Readable.from([bytes.subarray(0, -1)]), maxOutputBytes);
  await expect(receiveArtifacts(truncated, ['ios'], 'builder')).rejects.toThrow(/inside a message/);
});

it('writes and reads headers of up to 64 KiB, and refuses to write a larger one', async () => {
  const largest = { type: 'file', padding: '' };
  largest.padding = 'x'.repeat(64 * 1024 - JSON.stringify(largest).length);
  const output = new PassThrough();
  // Read while writing, since the pipe holds a write that fills its buffer until it is read
  const frames = Array.fromAsync(readFrames(output, 0));
  await writeFrame(output, largest);
  output.end();
  expect(await frames).toEqual([{ header: largest, body: Buffer.alloc(0) }]);
  expect(() =>
    writeFrame(new PassThrough(), { ...largest, padding: largest.padding + 'x' }),
  ).toThrow('Build message header exceeds 64 KiB.');
});

it.each([
  { reason: 'an empty header', headerSize: 0, bodySize: 0 },
  { reason: 'a header over 64 KiB', headerSize: 64 * 1024 + 1, bodySize: 0 },
  { reason: 'a body over the limit', headerSize: 5, bodySize: maxOutputBytes + 1 },
])('rejects $reason before reading it', async ({ headerSize, bodySize }) => {
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(headerSize);
  lengths.writeUInt32BE(bodySize, 4);
  await expect(readFrames(Readable.from([lengths]), maxOutputBytes).next()).rejects.toThrow(
    'Build message exceeds the allowed size.',
  );
});

it.each(['null', '{}', '{"type":1}'])('rejects a header without a type: %s', async (json) => {
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(json.length);
  const message = Buffer.concat([lengths, Buffer.from(json)]);
  await expect(readFrames(Readable.from([message]), 0).next()).rejects.toThrow(
    'Missing build message type.',
  );
});

it('reads from a source whose iterator cannot be closed early', async () => {
  const output = new PassThrough();
  await writeFrame(output, { type: 'done' });
  output.end();
  const bytes = [await buffer(output)];
  // An async iterator without the optional `return` method
  const source = {
    [Symbol.asyncIterator]: () => ({
      next: async () =>
        bytes.length
          ? { done: false, value: bytes.shift()! }
          : { done: true as const, value: undefined },
    }),
  };
  expect(await Array.fromAsync(readFrames(source, 0))).toEqual([
    { header: { type: 'done' }, body: Buffer.alloc(0) },
  ]);
});

it.each([
  {
    thrown: 'a package error',
    error: new UnbundleablePackageError('Unsafe tar entry'),
    described: { name: 'UnbundleablePackageError', message: 'Unsafe tar entry', retryable: false },
  },
  {
    thrown: 'a retryable package error',
    error: new UnbundleablePackageError('Registry timed out', { retryable: true }),
    described: { name: 'UnbundleablePackageError', message: 'Registry timed out', retryable: true },
  },
  {
    thrown: 'an error with a message over 8 KiB',
    error: new Error('x'.repeat(8193)),
    described: { name: 'Error', message: 'x'.repeat(8192), retryable: false },
  },
  {
    thrown: 'a value that is not an error',
    error: 'Thrown text',
    described: { name: 'Error', message: 'Thrown text', retryable: false },
  },
])('describes $thrown', ({ error, described }) => {
  expect(describeFailure(error)).toEqual({ type: 'error', ...described });
});

it.each([
  {
    message: 'a package error that is not retryable',
    header: { name: 'UnbundleablePackageError', message: 'Unsafe tar entry', retryable: false },
    type: UnbundleablePackageError,
    built: { message: 'Unsafe tar entry', retryable: false },
  },
  {
    message: 'a package error without a retryable flag',
    header: { name: 'UnbundleablePackageError', message: 'Registry timed out' },
    type: UnbundleablePackageError,
    built: { message: 'Registry timed out', retryable: true },
  },
  {
    message: 'an unsupported version',
    header: { name: 'UnsupportedVersionPackageError', message: 'Unsupported specifier' },
    type: UnsupportedVersionPackageError,
    built: { message: 'Unsupported specifier' },
  },
  {
    message: 'a package that is too large',
    header: { name: 'PackageTooLargeError', message: 'Import single fonts' },
    type: PackageTooLargeError,
    built: { message: 'Import single fonts' },
  },
  {
    message: 'another error with a message over 8 KiB',
    header: { name: 'TypeError', message: 'x'.repeat(8193) },
    type: Error,
    built: { name: 'Error', message: 'x'.repeat(8192) },
  },
  {
    message: 'an error without a message',
    header: { name: 'Error', message: 404 },
    type: Error,
    built: { message: 'Build failed.' },
  },
])('rebuilds the error from $message', ({ header: fields, type, built }) => {
  const error = buildError({ type: 'error', ...fields } as Header);
  expect(error).toBeInstanceOf(type);
  expect(error).toMatchObject(built);
});
