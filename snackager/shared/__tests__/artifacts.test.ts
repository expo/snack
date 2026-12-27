import { expect, it } from 'bun:test';
import process from 'node:process';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';

import { UnbundleablePackageError } from '../errors';
import { encodeArtifact, receiveArtifacts, type Artifact, type BuildArtifacts } from '../artifacts';
import { maxOutputBytes, type Frame } from '../protocol';

const header = { type: 'file', platform: 'ios', path: 'bundle.js', encoding: 'gzip' };
const body = gzipSync('bundle');
const file = { header, body };
const done = { header: { type: 'done', sdkDependent: false }, body: Buffer.alloc(0) };
const invalid = 'Invalid or duplicate build artifact.';
const missingSdkDependent =
  'The builder did not report whether the build depends on the SDK version. Send traffic to a Snackager builder that reports sdkDependent, then retry.';
const incomplete = 'Incomplete build response. No artifacts were published.';
const tooLarge = 'Build output exceeds 2,000 files or 64 MiB.';

it('accepts identity files, and gzip JavaScript and maps, exactly as the builder sent them', async () => {
  const files: Artifact[] = [
    { platform: 'ios', path: 'bundle.js', body, encoding: 'gzip' },
    { platform: 'ios', path: 'bundle.js.map', body: gzipSync('map'), encoding: 'gzip' },
    {
      platform: 'ios',
      path: 'assets/@scope~icon+2_x-1.png',
      body: Buffer.from('icon'),
      encoding: 'identity',
    },
    // The longest path allowed
    {
      platform: 'android',
      path: 'x'.repeat(897) + '.js',
      body: Buffer.alloc(0),
      encoding: 'identity',
    },
    { platform: 'android', path: 'bundle.js', body: Buffer.from('bundle'), encoding: 'identity' },
  ];
  expect(await receive([...files.map(message), done], ['ios', 'android'])).toEqual({
    files,
    sdkDependent: false,
  });
  expect(
    await receive(
      [
        ...files.map(message),
        { header: { type: 'done', sdkDependent: true }, body: Buffer.alloc(0) },
      ],
      ['ios', 'android'],
    ),
  ).toEqual({
    files,
    sdkDependent: true,
  });
});

it.each<{ reason: string; frames: Frame[]; platforms?: string[]; error: string | RegExp }>([
  { reason: 'missing completion', frames: [file], error: incomplete },
  { reason: 'missing bundle', frames: [done], error: incomplete },
  {
    reason: 'missing bundle for one platform',
    frames: [file, { header: { ...header, path: 'other.js' }, body }, done],
    platforms: ['ios', 'web'],
    error: incomplete,
  },
  { reason: 'duplicate file', frames: [file, file, done], error: invalid },
  {
    reason: 'trailing file',
    frames: [file, done, file],
    error: 'Unexpected data after the final build message.',
  },
  {
    reason: 'unknown message',
    frames: [{ header: { ...header, type: 'chunk' }, body }, done],
    error: invalid,
  },
  {
    reason: 'completion with a body',
    frames: [file, { header: { type: 'done' }, body }],
    error: invalid,
  },
  {
    reason: 'completion without sdkDependent flag',
    frames: [file, { header: { type: 'done' }, body: Buffer.alloc(0) }],
    error: missingSdkDependent,
  },
  {
    reason: 'completion with a non-boolean sdkDependent flag',
    frames: [file, { header: { type: 'done', sdkDependent: 'yes' }, body: Buffer.alloc(0) }],
    error: missingSdkDependent,
  },
  {
    reason: 'corrupt gzip',
    frames: [{ header, body: Buffer.from('invalid') }, done],
    error: /header/,
  },
  {
    reason: 'unknown encoding',
    frames: [{ header: { ...header, encoding: 'br' }, body }, done],
    error: invalid,
  },
  {
    reason: 'gzip outside JavaScript and maps',
    frames: [{ header: { ...header, path: 'icon.png' }, body }, file, done],
    error: invalid,
  },
  {
    reason: 'missing platform',
    frames: [{ header: { ...header, platform: undefined }, body }, done],
    error: invalid,
  },
  {
    reason: 'unexpected platform',
    frames: [{ header: { ...header, platform: 'android' }, body }, file, done],
    error: invalid,
  },
  {
    reason: 'missing path',
    frames: [{ header: { ...header, path: 1 }, body }, done],
    error: invalid,
  },
  {
    reason: 'parent directory',
    frames: [{ header: { ...header, path: '../other.js' }, body }, done],
    error: invalid,
  },
  {
    reason: 'current directory',
    frames: [{ header: { ...header, path: './bundle.js' }, body }, done],
    error: invalid,
  },
  {
    reason: 'empty segment',
    frames: [{ header: { ...header, path: 'a//bundle.js' }, body }, done],
    error: invalid,
  },
  {
    reason: 'unsafe character',
    frames: [{ header: { ...header, path: 'a b.js' }, body }, done],
    error: invalid,
  },
  {
    reason: 'path over 900 bytes',
    frames: [{ header: { ...header, path: 'x'.repeat(898) + '.js' }, body }, file, done],
    error: invalid,
  },
  {
    reason: 'completion marker',
    frames: [{ header: { ...header, path: '.done', encoding: 'identity' }, body }, file, done],
    error: invalid,
  },
])('rejects $reason', async ({ frames, platforms, error }) => {
  await expect(receive(frames, platforms)).rejects.toThrow(error);
});

it('rejects a bundler trying to choose the encoding', async () => {
  await expect(receive([file, done], ['ios'], 'bundler')).rejects.toThrow(invalid);
});

it('throws the failure that the sender reports', async () => {
  const failure = {
    header: {
      type: 'error',
      name: 'UnbundleablePackageError',
      message: 'Too big',
      retryable: false,
    },
    body: Buffer.alloc(0),
  };
  const result = receive([file, failure]);
  await expect(result).rejects.toBeInstanceOf(UnbundleablePackageError);
  await expect(result).rejects.toMatchObject({ message: 'Too big', retryable: false });
});

it('accepts up to 2,000 files and rejects more', async () => {
  const assets = Array.from({ length: 1999 }, (_, i) =>
    message({
      platform: 'ios',
      path: `assets/${i}.png`,
      body: Buffer.alloc(0),
      encoding: 'identity',
    }),
  );
  const extra = { ...assets[0], header: { ...assets[0].header, path: 'assets/extra.png' } };
  expect((await receive([file, ...assets, done])).files).toHaveLength(2000);
  await expect(receive([file, ...assets, extra, done])).rejects.toThrow(tooLarge);
});

it('accepts up to 64 MiB as sent and rejects more', async () => {
  const half = Buffer.alloc(maxOutputBytes / 2);
  const frames = [
    { header: { ...header, encoding: 'identity' }, body: half },
    { header: { ...header, path: 'assets/a.png', encoding: 'identity' }, body: half },
  ];
  const extra = {
    header: { ...header, path: 'assets/b.png', encoding: 'identity' },
    body: Buffer.alloc(1),
  };
  expect((await receive([...frames, done])).files).toHaveLength(2);
  await expect(receive([...frames, extra, done])).rejects.toThrow(tooLarge);
});

it('accepts up to 64 MiB when decoded and rejects more', async () => {
  const text = Buffer.alloc(1024);
  const frames = [
    { header, body: gzipSync(text) },
    {
      header: { ...header, path: 'asset.bin', encoding: 'identity' },
      body: Buffer.alloc(maxOutputBytes - text.length),
    },
  ];
  const extra = { header: { ...header, path: 'other.js' }, body: gzipSync(Buffer.alloc(1)) };
  expect((await receive([...frames, done])).files).toHaveLength(2);
  await expect(receive([...frames, extra, done])).rejects.toThrow(
    'Decoded build output exceeds 64 MiB.',
  );
});

it('gzips JavaScript and maps from the bundler only with SNACKAGER_GZIP=1', async () => {
  const text = Buffer.from('const bundle = 1;\n'.repeat(100));
  const frames = ['bundle.js', 'bundle.js.map', 'assets/data.json'].map((path) => ({
    header: { type: 'file', platform: 'ios', path },
    body: text,
  }));
  const identity = frames.map(({ header: { platform, path }, body }) => ({
    platform,
    path,
    body,
    encoding: 'identity' as const,
  }));
  process.env = { ...process.env, SNACKAGER_GZIP: '0' };
  expect(await receive([...frames, done], ['ios'], 'bundler')).toEqual({
    files: identity,
    sdkDependent: false,
  });
  process.env.SNACKAGER_GZIP = '1';
  const { files: gzipped } = await receive([...frames, done], ['ios'], 'bundler');
  expect(gzipped.map(({ encoding }) => encoding)).toEqual(['gzip', 'gzip', 'identity']);
  expect(gzipped.map(({ body }, i) => (i < 2 ? gunzipSync(body) : body))).toEqual(
    identity.map(({ body }) => body),
  );
});

it.each([
  { reason: 'compression is off', compress: false, path: 'bundle.js', text: 'x'.repeat(100) },
  {
    reason: 'it is neither JavaScript nor a map',
    compress: true,
    path: 'data.json',
    text: 'x'.repeat(100),
  },
  { reason: 'gzip would make it larger', compress: true, path: 'bundle.js', text: 'x' },
])('keeps a file as it is when $reason', async ({ compress, path, text }) => {
  const original: Artifact = {
    platform: 'ios',
    path,
    body: Buffer.from(text),
    encoding: 'identity',
  };
  expect(await encodeArtifact(original, compress)).toBe(original);
});

it('gzips JavaScript and maps at level 6 when that makes them smaller', async () => {
  const text = Buffer.from('const bundle = 1;\n'.repeat(100));
  for (const path of ['bundle.js', 'bundle.js.map']) {
    expect(
      await encodeArtifact({ platform: 'ios', path, body: text, encoding: 'identity' }, true),
    ).toEqual({
      platform: 'ios',
      path,
      body: gzipSync(text, { level: 6 }),
      encoding: 'gzip',
    });
  }
});

function receive(
  frames: Frame[],
  platforms = ['ios'],
  source: 'bundler' | 'builder' = 'builder',
): Promise<BuildArtifacts> {
  return receiveArtifacts(Readable.from(frames), platforms, source);
}

function message({ body, ...rest }: Artifact): Frame {
  return { header: { type: 'file', ...rest }, body };
}
