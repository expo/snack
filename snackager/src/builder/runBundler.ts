import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { receiveArtifacts, type Artifact } from './artifacts';
import { maxJobBytes, maxOutputBytes, MiB, readFrames, writeFrame } from './protocol';
import { serveRegistry } from './registry';
import type { BuildJob } from './runBuild';
import { UnbundleablePackageError } from '../errors';

export const sandbox = '/usr/local/gcp/bin/sandbox';
const noxcturnalPackages = new Set(process.env.NOXCTURNAL_PACKAGES?.split(','));

export async function runBundler(
  job: BuildJob,
  location: 'local' | 'sandbox',
  signal?: AbortSignal,
): Promise<Artifact[]> {
  // Ignore the job's value, so the NOXCTURNAL_PACKAGES of the process starting the bundler decides
  const noxcturnal = job.versioned && noxcturnalPackages.has(job.pkg.name);
  const input = Buffer.from(JSON.stringify({ ...job, noxcturnal }));
  if (input.length > maxJobBytes) {
    throw new Error('Build job exceeds 1 MiB.');
  }
  const isolated = location === 'sandbox';
  const command = bundlerCommand(isolated);
  const name = 'job-' + randomUUID();
  const directory = isolated ? '/tmp' : await mkdtemp(path.join(os.tmpdir(), 'snackager-'));
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(330_000);
  const cancelled = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    // Read the count before the abort check: no await may come between the check and the listener
    const oomKills = isolated ? await countOomKills() : undefined;
    cancelled.throwIfAborted();
    // Pass per-job settings in the job on stdin and keep every flag but the sandbox name a literal.
    // The launcher reads a bare `--env=KEY` as a copy of the supervisor's own variable, so no flag
    // may come from job data.
    const child = isolated
      ? spawn(sandbox, [
          'do',
          '--sandbox-name=' + name,
          '--workdir=/tmp',
          '--env=NODE_ENV=production',
          '--env=SNACKAGER_BUNDLER=1',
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
            SNACKAGER_BUNDLER: '1',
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
        'bundler',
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
      if (oomKills !== undefined && ((await countOomKills()) ?? 0) > oomKills) {
        throw new UnbundleablePackageError('Bundling ran out of memory');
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

// Read how many processes the kernel's out-of-memory killer has killed since boot. A gen2 Cloud Run
// instance is a microVM with its own kernel, and the Snackager builder takes one request per
// instance, so a rise during a build means its sandbox ran out of the instance's memory. See
// https://docs.cloud.google.com/run/docs/configuring/execution-environments
async function countOomKills(): Promise<number | undefined> {
  const vmstat = await readFile('/proc/vmstat', 'utf8').catch(() => '');
  const match = /^oom_kill (\d+)$/m.exec(vmstat);
  return match ? Number(match[1]) : undefined;
}

function bundlerCommand(isolated: boolean): string[] {
  const entry = path.join(__dirname, 'bundler.js');
  // Run the compiled bundler in every sandbox, so it shares the compiled supervisor's Bun build
  switch (isolated ? 'aot' : process.env.SNACKAGER_BUILD_RUNTIME) {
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
      return [path.join(__dirname, 'snackager-bundler')];
  }
  throw new Error(
    'Invalid SNACKAGER_BUILD_RUNTIME. Set it to bun or aot, or to node when the Snackager API runs on Node.',
  );
}
