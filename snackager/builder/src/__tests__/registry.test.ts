import { beforeEach, expect, it, mock } from 'bun:test';
import { PassThrough, Readable, Writable } from 'node:stream';
import { InvalidPackageNameError, PackageNotFoundError, type Registry } from 'smolpm';

import { mockRegistry } from '../utils/__tests__/helpers/mockRegistry';
import { spyOnFetch } from '../../../shared/__tests__/helpers/spyOnFetch';
import { maxJobBytes, MiB, readFrames, type Frame, type Header } from '../../../shared/protocol';

const smolpm: typeof import('smolpm') = require('smolpm');

let lookUp: Registry['pkg'];
const createRegistry = mock((_options: { url: string }): Registry => ({
  pkg: (name, spec) => lookUp(name, spec),
  tarball: () => Promise.reject(new Error('The supervisor downloads tarballs itself.')),
}));
mock.module('smolpm', () => ({ ...smolpm, createRegistry }));
const { serveRegistry }: typeof import('../registry') = require('../registry');

const done = { header: { type: 'done' }, body: Buffer.alloc(0) };
const tarball = 'https://registry.yarnpkg.com/fixture/-/fixture-1.0.0.tgz';

beforeEach(() => {
  lookUp = fixtures({});
});

it('answers lookups with package metadata from the Yarn registry', async () => {
  lookUp = fixtures({ fixture: { dependencies: { dep: '^2.0.0' }, optional: ['dep'], tarball } });
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'fixture', spec: '^1.0.0' });
  const reply = await bundler.next();
  expect(reply.header).toEqual({ type: 'chunk', id: 1 });
  expect(JSON.parse(reply.body.toString())).toEqual({
    name: 'fixture',
    version: '1.0.0',
    deps: { dep: '^2.0.0' },
    optional: ['dep'],
    peers: {},
    dist: { tarball },
  });
  expect((await bundler.next()).header).toEqual({ type: 'end', id: 1 });
  expect(await bundler.end()).toEqual({ output: [], replies: [] });
  expect(createRegistry).toHaveBeenCalledWith({ url: 'https://registry.yarnpkg.com' });
});

it('refuses package metadata over 1 MiB', async () => {
  lookUp = fixtures({ fixture: { dependencies: { dep: 'x'.repeat(MiB) } } });
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(1, 'Error', 'Package metadata exceeds 1 MiB.')],
  });
});

it('identifies the package that the registry could not find', async () => {
  lookUp = async (name) => {
    throw new PackageNotFoundError(name);
  };
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'worker_threads', spec: '*' });
  expect((await bundler.next()).header).toMatchObject({
    name: 'PackageNotFoundError',
    packageName: 'worker_threads',
  });
  await bundler.end();
});

it('marks an invalid package name as a non-retryable package error', async () => {
  lookUp = async (name) => {
    throw new InvalidPackageNameError(name);
  };
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'node_modules', spec: '*' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(1, 'UnbundleablePackageError', 'Invalid package name: node_modules')],
  });
});

it.each(['https://registry.yarnpkg.com', 'https://registry.npmjs.org'])(
  'streams a resolved tarball from %s in chunks of up to 1 MiB',
  async (origin) => {
    const url = origin + '/fixture/-/fixture-1.0.0.tgz';
    lookUp = fixtures({ fixture: { tarball: url } });
    const data = Buffer.alloc(2 * MiB + 4, 'tarball');
    const fetch = spyOnFetch().mockResolvedValue(
      new Response(stream(data.subarray(0, 2 * MiB + 1), data.subarray(2 * MiB + 1))),
    );
    const bundler = await resolved();
    bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
    const { output, replies } = await bundler.end();
    expect(output).toEqual([]);
    expect(replies.pop()).toEqual({ header: { type: 'end', id: 2 }, body: Buffer.alloc(0) });
    for (const { header, body } of replies) {
      expect(header).toEqual({ type: 'chunk', id: 2 });
      expect(body.length).toBeLessThanOrEqual(MiB);
    }
    expect(Buffer.concat(replies.map(({ body }) => body))).toEqual(data);
    expect(fetch).toHaveBeenCalledWith(
      new URL(url),
      expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
    );
  },
);

it('never fetches a tarball that the supervisor did not resolve', async () => {
  const fetch = spyOnFetch();
  const bundler = connect();
  bundler.send({ type: 'tarball', id: 1, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(1, 'Error', 'Requested a tarball before resolving its package.')],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('never fetches a tarball outside the npm and Yarn registries', async () => {
  lookUp = fixtures({ fixture: { tarball: 'https://registry.example/fixture.tgz' } });
  const fetch = spyOnFetch();
  const bundler = await resolved();
  bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(2, 'Error', 'Package tarball is outside the npm registry.')],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('fails a download that returns an error status, and releases its body', async () => {
  lookUp = fixtures({ fixture: { tarball } });
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  spyOnFetch().mockResolvedValue(new Response(body, { status: 404 }));
  const bundler = await resolved();
  bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(2, 'Error', 'Tarball download returned HTTP 404.')],
  });
  expect(cancelled).toBe(true);
});

it('fails a download without a body', async () => {
  lookUp = fixtures({ fixture: { tarball } });
  spyOnFetch().mockResolvedValue(new Response(null));
  const bundler = await resolved();
  bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.end()).toEqual({
    output: [],
    replies: [failure(2, 'Error', 'Tarball download returned HTTP 200.')],
  });
});

it('aborts the job once its tarball downloads exceed 256 MiB in all', async () => {
  lookUp = fixtures({ fixture: { tarball } });
  // The second download alone is under the limit
  const sizes = [MiB, 255 * MiB + 1];
  spyOnFetch().mockImplementation(async () => new Response(stream(new Uint8Array(sizes.shift()!))));
  const bundler = await resolved();
  bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
  expect(await bundler.next()).toEqual({
    header: { type: 'chunk', id: 2 },
    body: Buffer.alloc(MiB),
  });
  expect((await bundler.next()).header).toEqual({ type: 'end', id: 2 });
  bundler.send({ type: 'tarball', id: 3, name: 'fixture', spec: '1.0.0' });
  await expect(bundler.next()).rejects.toMatchObject({
    name: 'PackageTooLargeError',
    message:
      'Installing this package downloads more than 256 MiB of npm packages, the limit for one build. Try a smaller package. An older version may also fit.',
  });
});

it('stops a download without replying when the job is cancelled', async () => {
  lookUp = fixtures({ fixture: { tarball } });
  const job = new AbortController();
  const bundler = await resolved(job.signal);
  const download = await startDownload(bundler);
  const stopped = new Promise((resolve) => download.addEventListener('abort', resolve));
  job.abort(new Error('The client went away.'));
  // The download stops before the bundler's output ends
  await stopped;
  expect(await bundler.end()).toEqual({ output: [], replies: [] });
});

it("stops a download without replying when the bundler's output ends", async () => {
  lookUp = fixtures({ fixture: { tarball } });
  const bundler = await resolved();
  const download = await startDownload(bundler);
  bundler.send(done.header);
  expect(await bundler.end()).toEqual({ output: [done], replies: [] });
  expect(download.aborted).toBe(true);
});

it('runs up to 16 registry requests at once', async () => {
  lookUp = fixtures({ fixture: { tarball } });
  const held: (() => void)[] = [];
  const seventeenth = Promise.withResolvers<void>();
  const fetch = spyOnFetch().mockImplementation(() => {
    if (held.length === 16) {
      seventeenth.resolve();
    }
    return new Promise((resolve) => held.push(() => resolve(new Response('x'))));
  });
  const bundler = await resolved();
  for (let id = 2; id <= 18; id++) {
    bundler.send({ type: 'tarball', id, name: 'fixture', spec: '1.0.0' });
  }
  // Let serveRegistry take every request it will take before one finishes
  await new Promise((resolve) => setImmediate(resolve));
  expect(fetch).toHaveBeenCalledTimes(16);
  held[0]();
  await seventeenth.promise;
  for (const release of held.slice(1)) {
    release();
  }
  const { replies } = await bundler.end();
  expect(replies.filter(({ header }) => header.type === 'end')).toHaveLength(17);
  expect(fetch).toHaveBeenCalledTimes(17);
});

it.each([
  {
    problem: 'a body',
    header: { type: 'pkg', id: 1, name: 'fixture', spec: '1' },
    body: Buffer.from('x'),
  },
  { problem: 'a name that is not a string', header: { type: 'pkg', id: 1, name: 1, spec: '1' } },
  { problem: 'an empty name', header: { type: 'pkg', id: 1, name: '', spec: '1' } },
  {
    problem: 'a name over 214 characters',
    header: { type: 'pkg', id: 1, name: 'x'.repeat(215), spec: '1' },
  },
  { problem: 'a spec that is not a string', header: { type: 'pkg', id: 1, name: 'fixture' } },
  {
    problem: 'a spec over 512 characters',
    header: { type: 'pkg', id: 1, name: 'fixture', spec: 'x'.repeat(513) },
  },
  {
    problem: 'an ID that is not a number',
    header: { type: 'tarball', id: '1', name: 'fixture', spec: '1' },
  },
  { problem: 'a fractional ID', header: { type: 'tarball', id: 1.5, name: 'fixture', spec: '1' } },
  { problem: 'an unsafe ID', header: { type: 'tarball', id: 2 ** 53, name: 'fixture', spec: '1' } },
  { problem: 'a zero ID', header: { type: 'tarball', id: 0, name: 'fixture', spec: '1' } },
])('fails the job when the bundler sends a request with $problem', async ({ header, body }) => {
  await expect(
    Array.fromAsync(
      serveRegistry(
        Readable.from([{ header, body: body ?? Buffer.alloc(0) }]),
        new PassThrough(),
        new AbortController().signal,
      ),
    ),
  ).rejects.toThrow('The bundler sent an invalid registry request.');
});

it('accepts names of up to 214 characters and specs of up to 512', async () => {
  lookUp = fixtures({});
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'x'.repeat(214), spec: 'x'.repeat(512) });
  const { replies } = await bundler.end();
  expect(replies).toMatchObject([{ header: { type: 'error', id: 1 } }]);
});

it('rejects late registry traffic after a result', async () => {
  const bundler = connect();
  bundler.send(done.header);
  bundler.send({ type: 'pkg', id: 1, name: 'fixture', spec: '1.0.0' });
  await expect(bundler.end()).rejects.toThrow(
    'The bundler sent a registry request after its build output.',
  );
});

it('serves on when a reply cannot be written because the bundler stopped reading', async () => {
  lookUp = async (name) => {
    throw new InvalidPackageNameError(name);
  };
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
  expect(await Array.fromAsync(output)).toEqual([done]);
});

it('aborts the job when a reply cannot be framed', async () => {
  const unframable = new Error('Lookup failed');
  unframable.name = 'x'.repeat(64 * 1024);
  lookUp = async () => {
    throw unframable;
  };
  const bundler = connect();
  bundler.send({ type: 'pkg', id: 1, name: 'fixture', spec: '1.0.0' });
  await expect(bundler.next()).rejects.toThrow('Build message header exceeds 64 KiB.');
});

it.each([
  { type: 'pkg', requests: 'package lookups' },
  { type: 'tarball', requests: 'package downloads' },
])('names the limit when a build makes too many $requests', async ({ type, requests }) => {
  const header = { name: 'fixture', spec: '1.0.0' };
  const body = Buffer.alloc(0);
  let count = 0;
  async function* messages(): AsyncGenerator<Frame> {
    // Lookups and downloads have separate allowances
    yield { header: { ...header, type: type === 'pkg' ? 'tarball' : 'pkg', id: 1 }, body };
    for (count = 1; count <= 4001; count++) {
      yield { header: { ...header, type, id: count + 1 }, body };
    }
  }
  // Discard the replies, which would fill a buffer that nothing reads
  const stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  const output = serveRegistry(messages(), stdin, new AbortController().signal);
  await expect(Array.fromAsync(output)).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: `Installing this package takes more than 4,000 ${requests}, the limit for one build.`,
    retryable: false,
  });
  expect(count).toBe(4001);
});

// Play the bundler: send registry requests and build output to serveRegistry, and read its replies
function connect(signal = new AbortController().signal): {
  send: (header: Header, body?: Buffer) => void;
  next: () => Promise<Frame>;
  end: () => Promise<{ output: Frame[]; replies: Frame[] }>;
} {
  const messages = new PassThrough({ objectMode: true });
  // Hold every reply until the test reads it
  const stdin = new PassThrough({ highWaterMark: 64 * MiB });
  const replies = readFrames(stdin, maxJobBytes);
  const output = Array.fromAsync(serveRegistry(messages, stdin, signal));
  return {
    send(header, body = Buffer.alloc(0)) {
      messages.write({ header, body });
    },
    async next() {
      return (await replies.next()).value!;
    },
    // The build output that serveRegistry passed on, and the replies not read yet
    async end() {
      messages.end();
      const passed = await output;
      stdin.end();
      return { output: passed, replies: await Array.fromAsync(replies) };
    },
  };
}

// Connect, and resolve fixture@1.0.0 with request 1
async function resolved(signal?: AbortSignal): Promise<ReturnType<typeof connect>> {
  const bundler = connect(signal);
  bundler.send({ type: 'pkg', id: 1, name: 'fixture', spec: '1.0.0' });
  expect((await bundler.next()).header).toEqual({ type: 'chunk', id: 1 });
  expect((await bundler.next()).header).toEqual({ type: 'end', id: 1 });
  return bundler;
}

// Request the tarball of fixture@1.0.0 with request 2 from a download that runs until it is
// aborted, and return its signal once it starts
async function startDownload(bundler: ReturnType<typeof connect>): Promise<AbortSignal> {
  const started = Promise.withResolvers<AbortSignal>();
  spyOnFetch().mockImplementation((_url, init) => {
    const signal = init!.signal!;
    started.resolve(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  bundler.send({ type: 'tarball', id: 2, name: 'fixture', spec: '1.0.0' });
  return started.promise;
}

// Look packages up in fixtures, with their optional dependencies and tarball URLs
function fixtures(
  packages: Record<
    string,
    { dependencies?: Record<string, string>; optional?: string[]; tarball?: string }
  >,
): Registry['pkg'] {
  const registry = mockRegistry(packages);
  return async (name, spec) => {
    const pkg = await registry.pkg(name, spec);
    const { optional = [], tarball = pkg.dist.tarball } = packages[name];
    return { ...pkg, optional: new Set(optional), dist: { tarball } };
  };
}

// A body that yields these chunks as they are
function stream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function failure(id: number, name: string, message: string): Frame {
  return { header: { type: 'error', name, message, retryable: false, id }, body: Buffer.alloc(0) };
}
