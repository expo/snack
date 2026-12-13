import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { receiveArtifacts, type Artifact } from './artifacts';
import { maxJobBytes, maxOutputBytes, MiB, readFrames, writeFrame } from './protocol';
import { serveRegistry } from './registry';
import type { BuildJob } from './runBuild';

export async function runWorker(job: BuildJob, signal?: AbortSignal): Promise<Artifact[]> {
  const input = Buffer.from(JSON.stringify(job));
  if (input.length > maxJobBytes) {
    throw new Error('Build job exceeds 1 MiB.');
  }
  const command = workerCommand();
  const name = 'job-' + randomUUID();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'snackager-'));
  const environment = {
    NODE_ENV: 'production',
    SNACKAGER_WORKER: '1',
    HOME: directory,
    TMPDIR: directory,
    PATH: '/usr/local/bin:/usr/bin:/bin',
  };
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(330_000);
  const cancelled = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    cancelled.throwIfAborted();
    const child = spawn(command[0], command.slice(1), { cwd: directory, env: environment });

    const exited = new Promise<number | null>((resolve) => {
      child.once('error', (e) => {
        controller.abort(e);
        if (!child.pid) {
          resolve(null);
        }
      });
      child.once('close', resolve);
    });
    let logged = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      logged += chunk.length;
      if (logged <= MiB) {
        console.error(JSON.stringify({ job: name, message: chunk.toString() }));
      }
    });
    child.stdin.on('error', (e) => controller.abort(e));
    const stop = (): void => {
      child.kill('SIGKILL');
    };
    cancelled.addEventListener('abort', stop, { once: true });
    try {
      await writeFrame(child.stdin, { type: 'job' }, input);
      const frames = readFrames(child.stdout, maxOutputBytes);
      const files = await receiveArtifacts(
        serveRegistry(frames, child.stdin, cancelled),
        job.platforms,
        'sandbox',
      );
      const code = await exited;
      cancelled.throwIfAborted();
      if (code !== 0) {
        throw new Error(`Build process stopped unexpectedly (exit ${code}).`);
      }
      return files;
    } catch (e) {
      controller.abort(e);
      await exited;
      throw cancelled.reason;
    } finally {
      cancelled.removeEventListener('abort', stop);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function workerCommand(): string[] {
  const entry = path.join(__dirname, 'worker.js');
  switch (process.env.SNACKAGER_BUILD_RUNTIME ?? 'bun') {
    case 'node':
      if (!process.versions.bun) {
        return [process.execPath, '--openssl-legacy-provider', entry];
      }
      break;
    case 'bun':
      return [
        process.versions.bun ? process.execPath : '/usr/local/bin/bun',
        '--no-env-file',
        entry,
      ];
    case 'aot':
      return [path.join(__dirname, 'snackager-build')];
  }
  throw new Error('Invalid build runtime for the local worker. Check SNACKAGER_BUILD_RUNTIME.');
}
