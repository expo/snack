import { afterEach, expect, it, mock } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

import type { BuildJob } from '../runBuild';

// Run the stand-in in place of `sandbox do`, and record `sandbox delete` instead of running it
const childProcess: typeof import('node:child_process') = require('node:child_process');
const launcher = path.join(__dirname, 'fixtures', 'launcher.ts');
let scenario = '';
let onSpawn: (child: ChildProcess) => void = () => {};
let onDelete: () => void = () => {};
const deletes: string[][] = [];
mock.module('node:child_process', () => ({
  ...childProcess,
  spawn: (): ChildProcess => {
    const child = childProcess.spawn(process.execPath, [launcher, scenario]);
    onSpawn(child);
    return child;
  },
  execFile: (
    _file: string,
    args: string[],
    _options: object,
    callback: (e: Error | null, stdout: string) => void,
  ): void => {
    deletes.push(args);
    onDelete();
    callback(null, '');
  },
}));

const { runBundler }: typeof import('../runBundler') = require('../runBundler');

const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  platforms: ['ios'],
  externalDependencies: {},
  base: 'https://example.com/fixture',
  versioned: false,
};
let holder: number | undefined;

afterEach(() => {
  if (holder) {
    try {
      process.kill(holder);
    } catch {}
  }
  holder = undefined;
  deletes.length = 0;
  onSpawn = () => {};
  onDelete = () => {};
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
  expect(deletes).toEqual([['delete', '--force', expect.stringMatching(/^job-/)]]);
});
