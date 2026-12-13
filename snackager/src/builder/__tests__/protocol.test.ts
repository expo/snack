import { expect, it } from 'bun:test';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { receiveArtifacts } from '../artifacts';
import { maxOutputBytes, readFrames, writeFrame } from '../protocol';

const header = { type: 'file', platform: 'ios', path: 'bundle.js', encoding: 'gzip' };
const body = gzipSync('bundle');
const file = { header, body };
const done = { header: { type: 'done' }, body: Buffer.alloc(0) };

it('decodes arbitrary chunk boundaries and preserves the exact gzip bytes', async () => {
  const output = new PassThrough();
  await writeFrame(output, header, body);
  await writeFrame(output, done.header);
  output.end();
  const bytes = await buffer(output);
  const chunks = Readable.from([...bytes].map((byte) => Buffer.from([byte])));
  const files = await receiveArtifacts(readFrames(chunks, maxOutputBytes), ['ios'], 'builder');
  expect(files).toEqual([{ platform: 'ios', path: 'bundle.js', encoding: 'gzip', body }]);
  const truncated = readFrames(Readable.from([bytes.subarray(0, -1)]), maxOutputBytes);
  await expect(receiveArtifacts(truncated, ['ios'], 'builder')).rejects.toThrow(/inside a message/);
});

it.each([
  { reason: 'missing completion', frames: [file] },
  { reason: 'missing bundle', frames: [done] },
  { reason: 'duplicate file', frames: [file, file, done] },
  { reason: 'trailing file', frames: [file, done, file] },
  { reason: 'corrupt gzip', frames: [{ header, body: Buffer.from('invalid') }, done] },
  { reason: 'unknown encoding', frames: [{ header: { ...header, encoding: 'br' }, body }, done] },
  {
    reason: 'unexpected platform',
    frames: [{ header: { ...header, platform: 'android' }, body }, file, done],
  },
  {
    reason: 'unsafe path',
    frames: [{ header: { ...header, path: '../other.js' }, body }, file, done],
  },
  {
    reason: 'completion marker',
    frames: [{ header: { ...header, path: '.done', encoding: 'identity' }, body }, file, done],
  },
])('rejects $reason', async ({ frames }) => {
  await expect(receiveArtifacts(Readable.from(frames), ['ios'], 'builder')).rejects.toThrow();
});

it('rejects oversized frames before allocating the body', async () => {
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(5);
  lengths.writeUInt32BE(maxOutputBytes + 1, 4);
  await expect(readFrames(Readable.from([lengths]), maxOutputBytes).next()).rejects.toThrow(/size/);
});

it('rejects a sandbox trying to choose the encoding', async () => {
  await expect(receiveArtifacts(Readable.from([file, done]), ['ios'], 'sandbox')).rejects.toThrow(
    /Invalid/,
  );
});
