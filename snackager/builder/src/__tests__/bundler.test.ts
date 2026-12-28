import { afterEach, expect, it, mock } from 'bun:test';
import process from 'node:process';
import { PassThrough, Writable } from 'node:stream';
import {
  InvalidPackageNameError,
  PackageNotFoundError,
  UnsupportedSpecifierError,
  type Pkg,
  type Registry,
} from 'smolpm';

import { startProgram } from './program';
import { UnbundleablePackageError } from '../../../shared/errors';
import type { BuildArtifacts } from '../../../shared/artifacts';
import {
  maxOutputBytes,
  readFrames,
  writeFrame,
  type Frame,
  type Header,
} from '../../../shared/protocol';
import type { BuildJob } from '../runBuild';

const runBuild = mock<(job: BuildJob, registry: Registry) => Promise<BuildArtifacts>>();
mock.module('../runBuild', () => ({ runBuild }));
const { run }: typeof import('../bundler') = require('../bundler');

const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  platforms: ['ios'],
  externalDependencies: {},
  base: 'https://example.com/fixture',
  versioned: false,
  noxcturnal: false,
};
// A package as the supervisor sends it, with its optional dependencies as an array
const pkg = {
  name: 'fixture',
  version: '1.0.0',
  deps: { dep: '^2.0.0' },
  optional: ['dep'],
  peers: {},
  dist: { tarball: 'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz' },
};
const resolved: Pkg = { ...pkg, optional: new Set(pkg.optional) };
const done = { header: { type: 'done', sdkDependent: false }, body: Buffer.alloc(0) };

const stdio = {
  stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!,
  stdout: Object.getOwnPropertyDescriptor(process, 'stdout')!,
};
const { log, info } = console;
let stdin = new PassThrough();

afterEach(() => {
  // End the bundler's wait for registry replies
  stdin.end();
  Object.defineProperty(process, 'stdin', stdio.stdin);
  Object.defineProperty(process, 'stdout', stdio.stdout);
  console.log = log;
  console.info = info;
});

it.each([
  { input: 'no message', messages: [] },
  { input: 'a message other than a job', messages: [{ type: 'pkg', id: 1, name: 'x', spec: '1' }] },
])('reports $input on stdin as a failed build', async ({ messages }) => {
  const bundler = start();
  for (const header of messages) {
    await bundler.send(header);
  }
  stdin.end();
  expect(await bundler.finish()).toEqual({
    code: 0,
    frames: [failure('Error', 'Expected one build job on stdin.')],
  });
  expect(runBuild).not.toHaveBeenCalled();
});

it('builds the job with the packages and tarballs the supervisor sends, then writes the files', async () => {
  let lookup: Pkg | undefined;
  let stdoutKept = false;
  runBuild.mockImplementation(async (_job, registry) => {
    stdoutKept = console.log === console.error && console.info === console.error;
    lookup = await registry.pkg('fixture', '^1.0.0');
    const tarball = await new Response(await registry.tarball(lookup)).arrayBuffer();
    return {
      files: [
        { platform: 'ios', path: 'bundle.js', body: Buffer.from(tarball), encoding: 'identity' },
        {
          platform: 'ios',
          path: 'assets/icon.png',
          body: Buffer.from('icon'),
          encoding: 'identity',
        },
      ],
      sdkDependent: true,
    };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '^1.0.0', id: 1 });
  // A reply to no request in flight changes nothing
  await bundler.send({ type: 'chunk', id: 9 }, Buffer.from('stray'));
  const metadata = Buffer.from(JSON.stringify(pkg));
  await bundler.send({ type: 'chunk', id: 1 }, metadata.subarray(0, 10));
  await bundler.send({ type: 'chunk', id: 1 }, metadata.subarray(10));
  await bundler.send({ type: 'end', id: 1 });
  expect(await bundler.next()).toEqual({ type: 'tarball', name: 'fixture', spec: '1.0.0', id: 2 });
  await bundler.send({ type: 'chunk', id: 2 }, Buffer.from('tar'));
  await bundler.send({ type: 'chunk', id: 2 }, Buffer.from('ball'));
  await bundler.send({ type: 'end', id: 2 });
  expect(await bundler.finish()).toEqual({
    code: 0,
    frames: [
      {
        header: { type: 'file', platform: 'ios', path: 'bundle.js' },
        body: Buffer.from('tarball'),
      },
      {
        header: { type: 'file', platform: 'ios', path: 'assets/icon.png' },
        body: Buffer.from('icon'),
      },
      { header: { type: 'done', sdkDependent: true }, body: Buffer.alloc(0) },
    ],
  });
  expect(runBuild).toHaveBeenCalledWith(job, expect.anything());
  expect(lookup).toEqual(resolved);
  // Keep stdout for the protocol
  expect(stdoutKept).toBe(true);
});

it('asks once per range and keeps one package object per version', async () => {
  let shared = false;
  runBuild.mockImplementation(async (_job, registry) => {
    const [first, again] = await Promise.all([
      registry.pkg('fixture', '^1.0.0'),
      registry.pkg('fixture', '^1.0.0'),
    ]);
    const exact = await registry.pkg('fixture', '1.0.0');
    shared = first === again && first === exact;
    return { files: [], sdkDependent: false };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '^1.0.0', id: 1 });
  await bundler.reply(1, pkg);
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '1.0.0', id: 2 });
  await bundler.reply(2, pkg);
  expect(await bundler.finish()).toEqual({ code: 0, frames: [done] });
  expect(shared).toBe(true);
});

it('rejects names that smolpm rejects without asking the supervisor', async () => {
  let outcomes: PromiseSettledResult<Pkg>[] = [];
  runBuild.mockImplementation(async (_job, registry) => {
    outcomes = await Promise.allSettled(
      ['', 'x'.repeat(215), 'x'.repeat(214)].map((name) => registry.pkg(name, '*')),
    );
    return { files: [], sdkDependent: false };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'x'.repeat(214), spec: '*', id: 1 });
  await bundler.send({ type: 'error', id: 1, name: 'Error', message: 'Not found' });
  expect(await bundler.finish()).toEqual({ code: 0, frames: [done] });
  expect(outcomes).toMatchObject([
    { status: 'rejected', reason: expect.any(InvalidPackageNameError) },
    { status: 'rejected', reason: expect.any(InvalidPackageNameError) },
    { status: 'rejected', reason: new Error('Not found') },
  ]);
});

it('preserves the missing package name from a registry lookup', async () => {
  let failure: unknown;
  runBuild.mockImplementation(async (_job, registry) => {
    failure = await registry.pkg('worker_threads', '*').catch((e) => e);
    return { files: [], sdkDependent: false };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  const { id } = await bundler.next();
  await bundler.send({
    type: 'error',
    id,
    name: 'PackageNotFoundError',
    packageName: 'worker_threads',
  });
  await bundler.finish();
  expect(failure).toBeInstanceOf(PackageNotFoundError);
  expect(failure).toMatchObject({ packageName: 'worker_threads' });
});

it('passes a failed lookup to the build and asks again for the same range', async () => {
  let failure: unknown;
  let retry: Pkg | undefined;
  runBuild.mockImplementation(async (_job, registry) => {
    failure = await registry.pkg('fixture', '1.0.0').catch((e) => e);
    retry = await registry.pkg('fixture', '1.0.0');
    return { files: [], sdkDependent: false };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '1.0.0', id: 1 });
  await bundler.send({
    type: 'error',
    id: 1,
    name: 'UnbundleablePackageError',
    message: 'Unexpected tar root in entry: fixture v1/',
    retryable: false,
  });
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '1.0.0', id: 2 });
  await bundler.reply(2, pkg);
  expect(await bundler.finish()).toEqual({ code: 0, frames: [done] });
  expect(failure).toBeInstanceOf(UnbundleablePackageError);
  expect(failure).toMatchObject({
    message: 'Unexpected tar root in entry: fixture v1/',
    retryable: false,
  });
  expect(retry).toEqual(resolved);
});

it('drops replies to a download that the build cancelled', async () => {
  runBuild.mockImplementation(async (_job, registry) => {
    const reader = (await registry.tarball(resolved)).getReader();
    const { value } = await reader.read();
    await reader.cancel();
    // Wait for a reply that the supervisor sends after the late ones
    await registry.pkg('fixture', '1.0.0');
    return {
      files: [
        { platform: 'ios', path: 'bundle.js', body: Buffer.from(value!), encoding: 'identity' },
      ],
      sdkDependent: false,
    };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'tarball', name: 'fixture', spec: '1.0.0', id: 1 });
  await bundler.send({ type: 'chunk', id: 1 }, Buffer.from('first'));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '1.0.0', id: 2 });
  await bundler.send({ type: 'chunk', id: 1 }, Buffer.from('late'));
  await bundler.send({ type: 'end', id: 1 });
  await bundler.reply(2, pkg);
  expect(await bundler.finish()).toEqual({
    code: 0,
    frames: [
      { header: { type: 'file', platform: 'ios', path: 'bundle.js' }, body: Buffer.from('first') },
      done,
    ],
  });
});

it('fails the build when stdin closes while a lookup is in flight', async () => {
  runBuild.mockImplementation(async (_job, registry) => {
    await registry.pkg('fixture', '1.0.0');
    return { files: [], sdkDependent: false };
  });
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.next()).toEqual({ type: 'pkg', name: 'fixture', spec: '1.0.0', id: 1 });
  stdin.end();
  expect(await bundler.finish()).toEqual({
    code: 0,
    frames: [failure('Error', 'The registry connection closed before the build finished.')],
  });
});

it.each([
  {
    failure: 'an unsupported dependency specifier as an unsupported version',
    thrown: new UnsupportedSpecifierError('fixture', 'dep', 'github:example/dep'),
    reported: failure(
      'UnsupportedVersionPackageError',
      'Unsupported dependency specifier for dep in fixture: github:example/dep',
    ),
  },
  {
    failure: 'any other failure as it is',
    thrown: new UnbundleablePackageError('Bundling timed out', { retryable: true }),
    reported: failure('UnbundleablePackageError', 'Bundling timed out', true),
  },
])('reports $failure', async ({ thrown, reported }) => {
  runBuild.mockRejectedValue(thrown);
  const bundler = start();
  await bundler.send({ type: 'job' }, Buffer.from(JSON.stringify(job)));
  expect(await bundler.finish()).toEqual({ code: 0, frames: [reported] });
});

it('exits 1 when it cannot write its failure', async () => {
  const stdout = new Writable({
    write: (_chunk, _encoding, callback) => callback(new Error('EPIPE: broken pipe, write')),
  });
  stdout.on('error', () => {});
  replaceStdio(stdout);
  stdin.end();
  expect(await run()).toBe(1);
});

it('answers stdin on stdout and exits 0 when started as a program', async () => {
  const bundler = startProgram('bundler');
  bundler.stdin.end();
  expect(await Array.fromAsync(readFrames(bundler.stdout, maxOutputBytes))).toEqual([
    failure('Error', 'Expected one build job on stdin.'),
  ]);
  expect(await bundler.exited).toBe(0);
});

it('exits 1 when started as a program whose stdout is closed', async () => {
  const bundler = startProgram('bundler');
  await bundler.stdout.cancel();
  bundler.stdin.end();
  expect(await bundler.exited).toBe(1);
});

// Run the bundler with pipes of the test's own as stdin and stdout, playing the supervisor
function start(): {
  send: (header: Header, body?: Buffer) => Promise<void>;
  reply: (id: number, data: object) => Promise<void>;
  next: () => Promise<Header>;
  finish: () => Promise<{ code: number; frames: Frame[] }>;
} {
  const stdout = new PassThrough();
  replaceStdio(stdout);
  const exit = run();
  const frames = readFrames(stdout, maxOutputBytes);
  const send = (header: Header, body?: Buffer): Promise<void> => writeFrame(stdin, header, body);
  return {
    send,
    async reply(id, data) {
      await send({ type: 'chunk', id }, Buffer.from(JSON.stringify(data)));
      await send({ type: 'end', id });
    },
    // The header of the next message the bundler writes
    async next() {
      const { value } = await frames.next();
      return value!.header;
    },
    // The exit code, and the messages written after those already read
    async finish() {
      const code = await exit;
      stdout.end();
      return { code, frames: await Array.fromAsync(frames) };
    },
  };
}

function replaceStdio(stdout: Writable): void {
  stdin = new PassThrough();
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true, writable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true, writable: true });
}

function failure(name: string, message: string, retryable = false): Frame {
  return { header: { type: 'error', name, message, retryable }, body: Buffer.alloc(0) };
}
