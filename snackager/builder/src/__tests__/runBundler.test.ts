import { afterEach, beforeEach, expect, it, jest, mock, spyOn } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

import { PackageTooLargeError } from '../../../shared/errors';
import { MiB } from '../../../shared/protocol';
import type { BuildJob } from '../runBuild';

// Run the stand-in in place of `sandbox do`, and record `sandbox delete` instead of running it
const childProcess: typeof import('node:child_process') = require('node:child_process');
const launcher = path.join(__dirname, 'fixtures', 'launcher.ts');
let scenario = '';
let onSpawn: (child: ChildProcess) => void = () => {};
let onDelete: () => void = () => {};
const spawns: [string, string[]][] = [];
const deletes: [string, string[], object][] = [];
let deleteFailure: Error | null = null;
mock.module('node:child_process', () => ({
  ...childProcess,
  spawn: (file: string, args: string[]): ChildProcess => {
    spawns.push([file, args]);
    const child =
      scenario === 'missing'
        ? childProcess.spawn(path.join(__dirname, 'fixtures', 'missing-launcher'))
        : childProcess.spawn(process.execPath, [launcher, scenario]);
    onSpawn(child);
    return child;
  },
  execFile: (
    file: string,
    args: string[],
    options: object,
    callback: (e: Error | null, stdout: string) => void,
  ): void => {
    deletes.push([file, args, options]);
    onDelete();
    callback(deleteFailure, '');
  },
}));
// Successive reads of /proc/vmstat find these contents, and then no file
const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises');
let vmstat: string[] = [];
mock.module('node:fs/promises', () => ({
  ...fsPromises,
  readFile: async (file: string, encoding: BufferEncoding): Promise<string> => {
    if (file !== '/proc/vmstat') {
      return fsPromises.readFile(file, encoding);
    }
    const contents = vmstat.shift();
    if (contents === undefined) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
        code: 'ENOENT',
      });
    }
    return contents;
  },
}));

const { runBundler }: typeof import('../runBundler') = require('../runBundler');
const sandbox = '/usr/local/gcp/bin/sandbox';

const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  platforms: ['ios'],
  externalDependencies: {},
  base: 'https://example.com/fixture',
  versioned: false,
};
let holder: number | undefined;

beforeEach(() => {
  // The launcher returns the job JSON as bundle.js so the tests can inspect it
  process.env = { ...process.env, SNACKAGER_GZIP: '0' };
});

afterEach(() => {
  jest.useRealTimers();
  if (holder) {
    try {
      process.kill(holder);
    } catch {}
  }
  holder = undefined;
  spawns.length = 0;
  deletes.length = 0;
  vmstat = [];
  deleteFailure = null;
  onSpawn = () => {};
  onDelete = () => {};
});

it('runs the bundler in a sandbox whose flags are literals apart from its name, and returns its files', async () => {
  scenario = 'build';
  const {
    files: [file],
    sdkDependent,
  } = await runBundler(job, new AbortController().signal);
  expect(sdkDependent).toBe(false);
  // The stand-in answers with the job it received as the bundle
  expect(file).toMatchObject({ platform: 'ios', path: 'bundle.js', encoding: 'identity' });
  expect(JSON.parse(file.body.toString())).toEqual({ ...job, noxcturnal: false });
  expect(spawns).toEqual([
    [
      sandbox,
      [
        'do',
        expect.stringMatching(/^--sandbox-name=job-[0-9a-f-]{36}$/),
        '--workdir=/tmp',
        '--env=NODE_ENV=production',
        '--env=SNACKAGER_BUNDLER=1',
        '--env=HOME=/tmp',
        '--env=TMPDIR=/tmp',
        '--env=PATH=/usr/local/bin:/usr/bin:/bin',
        '--',
        path.join(__dirname, '..', 'snackager-bundler'),
      ],
    ],
  ]);
  expect(deletes).toEqual([]);
});

it('finds snackager-bundler next to the compiled snackager-supervisor executable', async () => {
  scenario = 'build';
  const originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  let reloaded: typeof import('../runBundler');
  Object.defineProperty(process, 'execPath', {
    value: '/app/snackager/build/builder/snackager-supervisor',
    configurable: true,
  });
  try {
    delete require.cache[require.resolve('../runBundler')];
    reloaded = require('../runBundler');
  } finally {
    Object.defineProperty(process, 'execPath', originalExecPath);
  }
  await reloaded.runBundler(job, new AbortController().signal);
  expect(spawns[0][1].at(-1)).toBe('/app/snackager/build/builder/snackager-bundler');
});

it.each([
  {
    subject: 'a versioned package when NOXCTURNAL_PACKAGES is unset',
    packages: undefined,
    versioned: true,
    noxcturnal: false,
  },
  {
    subject: 'a versioned package that NOXCTURNAL_PACKAGES lists',
    packages: 'other,fixture',
    versioned: true,
    noxcturnal: true,
  },
  {
    subject: 'an unversioned package that NOXCTURNAL_PACKAGES lists',
    packages: 'other,fixture',
    versioned: false,
    noxcturnal: false,
  },
  {
    subject: 'a versioned package that NOXCTURNAL_PACKAGES leaves out',
    packages: 'other',
    versioned: true,
    noxcturnal: false,
  },
])('sets noxcturnal to $noxcturnal for $subject', async ({ packages, versioned, noxcturnal }) => {
  scenario = 'build';
  process.env = { ...process.env };
  if (packages === undefined) {
    delete process.env.NOXCTURNAL_PACKAGES;
  } else {
    process.env.NOXCTURNAL_PACKAGES = packages;
  }
  // Load the module again, since it reads NOXCTURNAL_PACKAGES as it loads
  delete require.cache[require.resolve('../runBundler')];
  const reloaded: typeof import('../runBundler') = require('../runBundler');
  // The job's own value never counts
  const {
    files: [file],
  } = await reloaded.runBundler(
    { ...job, versioned, noxcturnal: !noxcturnal },
    new AbortController().signal,
  );
  expect(JSON.parse(file.body.toString())).toMatchObject({ noxcturnal });
});

it('refuses a job over 1 MiB without starting a sandbox', async () => {
  const large = { ...job, externalDependencies: { react: 'x'.repeat(1024 * 1024) } };
  await expect(runBundler(large, new AbortController().signal)).rejects.toThrow(
    'Build job exceeds 1 MiB.',
  );
  expect(spawns).toEqual([]);
});

it('starts no sandbox for a build cancelled before it starts', async () => {
  const request = new AbortController();
  request.abort(new Error('The client went away.'));
  await expect(runBundler(job, request.signal)).rejects.toThrow('The client went away.');
  expect(spawns).toEqual([]);
});

it('fails the build when the launcher cannot start', async () => {
  scenario = 'missing';
  await expect(runBundler(job, new AbortController().signal)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expectSandboxDeleted();
});

it.each([
  {
    event: "a limit destroys the launcher's stdin",
    fail: (child: ChildProcess, error: Error) => child.stdin!.destroy(error),
    error: new PackageTooLargeError('Installing this package downloads more than 256 MiB'),
  },
  {
    event: 'the launcher reports an error after it started',
    fail: (child: ChildProcess, error: Error) => child.emit('error', error),
    error: new Error('kill EPERM'),
  },
])('stops the build and deletes its sandbox when $event', async ({ fail, error }) => {
  scenario = 'wait';
  onSpawn = (child) =>
    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('waiting')) {
        fail(child, error);
      }
    });
  await expect(runBundler(job, new AbortController().signal)).rejects.toBe(error);
  expectSandboxDeleted();
});

it('fails a build whose launcher exits with an error after the response, without deleting its sandbox', async () => {
  scenario = 'exit-after-build';
  await expect(runBundler(job, new AbortController().signal)).rejects.toThrow(
    'Build process stopped unexpectedly (exit 2).',
  );
  expect(deletes).toEqual([]);
});

it('fails a build whose launcher is killed after the response, and deletes its sandbox', async () => {
  scenario = 'killed-after-build';
  await expect(runBundler(job, new AbortController().signal)).rejects.toThrow(
    'Build process stopped unexpectedly (exit null).',
  );
  expectSandboxDeleted();
});

it('reports the failure of a build whose sandbox it cannot delete, and logs the sandbox', async () => {
  scenario = 'killed-after-build';
  deleteFailure = new Error('sandbox: command failed');
  const log = spyOn(console, 'error').mockImplementation(() => {});
  await expect(runBundler(job, new AbortController().signal)).rejects.toThrow(
    'Build process stopped unexpectedly (exit null).',
  );
  expect(log).toHaveBeenCalledWith(
    'Could not clean up sandbox',
    sandboxName(),
    'sandbox: command failed',
  );
});

it('logs the chunks of stderr that end within its first MiB', async () => {
  scenario = 'build';
  const first = Buffer.alloc(MiB, 'x');
  onSpawn = (child) => {
    child.once('spawn', () => {
      child.stderr!.emit('data', first);
      child.stderr!.emit('data', Buffer.from('past the limit'));
    });
  };
  const records: { job: string; message: string }[] = [];
  spyOn(console, 'error').mockImplementation((line: string) => records.push(JSON.parse(line)));
  await runBundler(job, new AbortController().signal);
  expect(records).toEqual([{ job: sandboxName(), message: first.toString() }]);
});

it('reports a build during which the kernel killed a process for memory as unbundleable', async () => {
  scenario = 'killed';
  vmstat = ['pgfault 9\noom_kill 3\n', 'pgfault 9\noom_kill 4\n'];
  await expect(runBundler(job, new AbortController().signal)).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Bundling ran out of memory',
    retryable: false,
  });
});

it.each([
  { counts: 'the count is the same', vmstat: ['oom_kill 3\n', 'oom_kill 3\n'] },
  { counts: 'the count is gone', vmstat: ['oom_kill 3\n', 'pgfault 9\n'] },
  { counts: 'the kernel has no count', vmstat: [] },
])('keeps the failure of a build when $counts', async ({ vmstat: contents }) => {
  scenario = 'killed';
  vmstat = [...contents];
  await expect(runBundler(job, new AbortController().signal)).rejects.toThrow(
    'Incomplete build response. No artifacts were published.',
  );
});

it("reports the bundler's failure when a registry reply reaches it after it stopped reading", async () => {
  scenario = 'fail-with-request';
  onSpawn = (child) =>
    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('stopped reading')) {
        // Fail writes as Linux does once the bundler has exited inside a launcher that is still
        // running: with EPIPE, and then on a destroyed stream
        child.stdin?.destroy(
          Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }),
        );
        child.kill('SIGUSR2');
      }
    });
  await expect(runBundler(job, new AbortController().signal)).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Unexpected tar root in entry: fixture v1/',
  });
});

it('stops a cancelled build and deletes its sandbox while the sandbox holds the pipes', async () => {
  scenario = 'hold-pipes';
  const request = new AbortController();
  onSpawn = (child) =>
    child.stderr?.on('data', (chunk: Buffer) => {
      const match = /"holder":(\d+)/.exec(chunk.toString());
      if (match) {
        holder = Number(match[1]);
        request.abort(new Error('The client went away.'));
      }
    });
  // Deleting the sandbox stops every process in it
  onDelete = () => holder && process.kill(holder);
  await expect(runBundler(job, request.signal)).rejects.toThrow('The client went away.');
  expectSandboxDeleted();
});

const deadlineError = {
  name: 'UnbundleablePackageError',
  message: "Bundling took longer than the builder's 280-second limit",
  retryable: true,
};

it('reports a retryable package error if the deadline expires before sandbox launch', async () => {
  scenario = 'build';
  jest.useFakeTimers();
  const result = runBundler(job, new AbortController().signal);
  jest.advanceTimersByTime(280_000);
  await expect(result).rejects.toMatchObject(deadlineError);
  expect(spawns).toEqual([]);
});

it.each([
  { reason: 'the deadline', counts: [], failure: deadlineError },
  {
    reason: 'an out-of-memory kill',
    counts: ['oom_kill 3\n', 'oom_kill 4\n'],
    failure: {
      name: 'UnbundleablePackageError',
      message: 'Bundling ran out of memory',
      retryable: false,
    },
  },
])(
  'reports $reason and deletes the sandbox when the build deadline expires',
  async ({ counts, failure }) => {
    scenario = 'wait';
    vmstat = [...counts];
    jest.useFakeTimers();
    onSpawn = (child) => child.once('spawn', () => jest.advanceTimersByTime(280_000));
    await expect(runBundler(job, new AbortController().signal)).rejects.toMatchObject(failure);
    expectSandboxDeleted();
  },
);

function sandboxName(): string {
  const option = '--sandbox-name=';
  const name = spawns[0][1].find((arg) => arg.startsWith(option))!;
  return name.slice(option.length);
}

function expectSandboxDeleted(): void {
  expect(deletes).toEqual([[sandbox, ['delete', '--force', sandboxName()], { timeout: 5000 }]]);
}
