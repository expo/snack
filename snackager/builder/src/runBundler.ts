import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { receiveArtifacts, type BuildArtifacts } from '../../shared/artifacts';
import { maxJobBytes, maxOutputBytes, MiB, readFrames, writeFrame } from '../../shared/protocol';
import { serveRegistry } from './registry';
import type { BuildJob } from './runBuild';
import { UnbundleablePackageError } from '../../shared/errors';

export const sandbox = '/usr/local/gcp/bin/sandbox';
// The compiled bundler, which shares the compiled supervisor's Bun build. Find it next to the
// executable when running as the compiled supervisor, and next to this module in tests.
const bundler = path.join(
  path.basename(process.execPath) === 'snackager-supervisor'
    ? path.dirname(process.execPath)
    : __dirname,
  'snackager-bundler',
);
const noxcturnalPackages = new Set(process.env.NOXCTURNAL_PACKAGES?.split(','));

// Leave time for cleanup before the API's 300-second idle timeout
const buildLimitSeconds = 280;

export async function runBundler(job: BuildJob, signal: AbortSignal): Promise<BuildArtifacts> {
  const deadline = AbortSignal.timeout(buildLimitSeconds * 1000);
  try {
    return await runSandbox(job, AbortSignal.any([signal, deadline]));
  } catch (e) {
    if (deadline.aborted && e === deadline.reason) {
      throw new UnbundleablePackageError(
        `Bundling took longer than the builder's ${buildLimitSeconds}-second limit`,
        { retryable: true },
      );
    }
    throw e;
  }
}

async function runSandbox(job: BuildJob, signal: AbortSignal): Promise<BuildArtifacts> {
  // Ignore the job's value, so only the supervisor's NOXCTURNAL_PACKAGES chooses the transformer
  const noxcturnal = job.versioned && noxcturnalPackages.has(job.pkg.name);
  const input = Buffer.from(JSON.stringify({ ...job, noxcturnal }));
  if (input.length > maxJobBytes) {
    throw new Error('Build job exceeds 1 MiB.');
  }
  const name = 'job-' + randomUUID();
  const controller = new AbortController();
  const cancelled = AbortSignal.any([controller.signal, signal]);
  // Read the count before the abort check: no await may come between the check and the listener
  const oomKills = await countOomKills();
  cancelled.throwIfAborted();
  // Pass per-job settings in the job on stdin and keep every flag but the sandbox name a literal.
  // The launcher reads a bare `--env=KEY` as a copy of the supervisor's own variable, so no flag
  // may come from job data.
  const child = spawn(sandbox, [
    'do',
    '--sandbox-name=' + name,
    '--workdir=/tmp',
    '--env=NODE_ENV=production',
    '--env=SNACKAGER_BUNDLER=1',
    '--env=HOME=/tmp',
    '--env=TMPDIR=/tmp',
    '--env=PATH=/usr/local/bin:/usr/bin:/bin',
    '--',
    bundler,
  ]);

  // Wait for the launcher to exit rather than for its pipes to close, which after a kill can take
  // until the sandbox is deleted
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (e) => {
      controller.abort(e);
      if (!child.pid) {
        resolve(null);
      }
    });
    child.once('exit', resolve);
  });
  let logged = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    logged += chunk.length;
    if (logged <= MiB) {
      console.error(JSON.stringify({ job: name, message: chunk.toString() }));
    }
  });
  // A write fails with EPIPE once the bundler stops reading, which it does when it has finished or
  // failed, so leave the result to its final message or to the end of its output. Abort on any
  // other error, such as a limit that serveRegistry enforces by destroying stdin.
  child.stdin.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') {
      controller.abort(e);
    }
  });
  const stop = (): void => {
    child.kill('SIGKILL');
    // Stop reading too, since the sandboxed process can hold the launcher's pipes open until the
    // sandbox is deleted
    child.stdout.destroy();
    child.stdin.destroy();
  };
  cancelled.addEventListener('abort', stop, { once: true });
  try {
    await writeFrame(child.stdin, { type: 'job' }, input);
    const frames = readFrames(child.stdout, maxOutputBytes);
    const result = await receiveArtifacts(
      serveRegistry(frames, child.stdin, cancelled),
      job.platforms,
      'bundler',
    );
    const code = await exited;
    cancelled.throwIfAborted();
    if (code !== 0) {
      throw new Error(`Build process stopped unexpectedly (exit ${code}).`);
    }
    return result;
  } catch (e) {
    const running = child.exitCode === null && child.signalCode === null;
    controller.abort(e);
    await exited;
    if (running || child.signalCode) {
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
