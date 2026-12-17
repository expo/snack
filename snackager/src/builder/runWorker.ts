import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { receiveArtifacts, type Artifact } from './artifacts';
import { maxJobBytes, maxOutputBytes, MiB, readFrames, writeFrame } from './protocol';
import { serveRegistry } from './registry';
import type { BuildJob } from './runBuild';

export const sandbox = '/usr/local/gcp/bin/sandbox';
const noxcturnalPackages = new Set(process.env.NOXCTURNAL_PACKAGES?.split(','));

export async function runWorker(
  job: BuildJob,
  location: 'local' | 'sandbox',
  signal?: AbortSignal,
): Promise<Artifact[]> {
  // Overwrite any value from the API, because only the builder's settings choose the transformer
  const noxcturnal = job.versioned && noxcturnalPackages.has(job.pkg.name);
  const input = Buffer.from(JSON.stringify({ ...job, noxcturnal }));
  if (input.length > maxJobBytes) {
    throw new Error('Build job exceeds 1 MiB.');
  }
  const isolated = location === 'sandbox';
  const command = workerCommand(isolated);
  const name = 'job-' + randomUUID();
  const directory = isolated ? '/tmp' : await mkdtemp(path.join(os.tmpdir(), 'snackager-'));
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(330_000);
  const cancelled = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    cancelled.throwIfAborted();
    // Pass per-job settings in the job on stdin and keep every flag but the sandbox name a literal.
    // The launcher reads a bare `--env=KEY` as a copy of the builder's own variable, so no flag may
    // come from job data.
    const child = isolated
      ? spawn(sandbox, [
          'do',
          '--sandbox-name=' + name,
          '--workdir=/tmp',
          '--env=NODE_ENV=production',
          '--env=SNACKAGER_WORKER=1',
          '--env=HOME=/tmp',
          '--env=TMPDIR=/tmp',
          '--env=PATH=/usr/local/bin:/usr/bin:/bin',
          '--',
          ...command,
        ])
      : spawn(command[0], command.slice(1), {
          cwd: directory,
          env: {
            NODE_ENV: 'production',
            SNACKAGER_WORKER: '1',
            HOME: directory,
            TMPDIR: directory,
            PATH: '/usr/local/bin:/usr/bin:/bin',
          },
        });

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
      const running = child.exitCode === null && child.signalCode === null;
      controller.abort(e);
      await exited;
      if (isolated && (running || child.signalCode)) {
        // Request-based Cloud Run instances can lose CPU as soon as the request finishes
        await promisify(execFile)(sandbox, ['delete', '--force', name], { timeout: 5000 }).catch(
          (failure) => {
            console.error('Could not clean up sandbox', name, failure.message);
          },
        );
      }
      throw cancelled.reason;
    } finally {
      cancelled.removeEventListener('abort', stop);
    }
  } finally {
    if (!isolated) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

function workerCommand(isolated: boolean): string[] {
  const entry = path.join(__dirname, 'worker.js');
  switch (process.env.SNACKAGER_BUILD_RUNTIME ?? 'bun') {
    case 'node':
      if (!isolated && !process.versions.bun) {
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
  throw new Error('Invalid build runtime. Choose bun or aot for the builder.');
}
