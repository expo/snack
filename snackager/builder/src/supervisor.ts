import { accessSync, constants } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import process from 'node:process';
import { valid } from 'semver';
import validatePackageName from 'validate-npm-package-name';

import { describeFailure, maxJobBytes, writeFrame } from '../../shared/protocol';
import type { BuildJob } from './runBuild';
import { runBundler, sandbox } from './runBundler';

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/build') {
    response.writeHead(404).end();
    return;
  }
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  let job: BuildJob;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxJobBytes) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!validJob(job)) {
      throw new Error('Invalid job.');
    }
  } catch {
    response.writeHead(400).end('Invalid build request.');
    return;
  }

  response.setHeader('Content-Type', 'application/octet-stream');
  try {
    const { files, sdkDependent } = await runBundler(job, controller.signal);
    for (const { platform, path, encoding, body } of files) {
      await writeFrame(response, { type: 'file', platform, path, encoding }, body);
    }
    await writeFrame(response, { type: 'done', sdkDependent });
  } catch (e) {
    if (!response.destroyed) {
      await writeFrame(response, describeFailure(e));
    }
  }
  response.end();
}

function validJob(job: BuildJob): boolean {
  return (
    validatePackageName(job.pkg.name).validForOldPackages &&
    valid(job.pkg.version) !== null &&
    typeof job.base === 'string' &&
    (job.scopedBase === undefined || typeof job.scopedBase === 'string') &&
    (job.deep == null ||
      (typeof job.deep === 'string' &&
        !job.deep.includes('\\') &&
        !job.deep.split('/').some((part) => !part || part === '.' || part === '..'))) &&
    Array.isArray(job.platforms) &&
    job.platforms.length > 0 &&
    job.platforms.length <= 3 &&
    job.platforms.every((platform) => ['ios', 'android', 'web'].includes(platform)) &&
    new Set(job.platforms).size === job.platforms.length &&
    typeof job.versioned === 'boolean' &&
    job.externalDependencies != null &&
    typeof job.externalDependencies === 'object'
  );
}

// Cloud Run authenticates the caller. Never run a job directly if the launcher is missing.
export function serve(): Server {
  try {
    accessSync(sandbox, constants.X_OK);
  } catch (e) {
    throw new Error(
      'The Cloud Run sandbox launcher is missing or not executable. Enable sandbox_launcher on this container.',
      { cause: e },
    );
  }
  return createServer((request, response) => {
    handle(request, response).catch((e) => response.destroy(e));
  }).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}

// Serve only when run as a program, so that tests can import this module
if (require.main === module) {
  serve();
}
