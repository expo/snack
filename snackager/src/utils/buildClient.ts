import { GoogleAuth } from 'google-auth-library';
import process from 'node:process';

import { encodeArtifact, receiveArtifacts, type Artifact } from '../builder/artifacts';
import { maxOutputBytes, readFrames } from '../builder/protocol';
import { runBuild, type BuildJob } from '../builder/runBuild';
import { runWorker } from '../builder/runWorker';

const auth = new GoogleAuth();

export async function buildPackage(job: BuildJob): Promise<Artifact[]> {
  const url = process.env.BUILDER_URL;
  const packages = process.env.BUILDER_PACKAGES?.split(',');
  if (packages?.includes('*') || packages?.includes(job.pkg.name)) {
    if (!url) {
      throw new Error('Set BUILDER_URL before routing packages to Cloud Run.');
    }
    return remoteBuild(url, job);
  }
  if (process.env.SNACKAGER_BUILD_RUNTIME) {
    return runWorker(job, 'local');
  }

  const files = await runBuild(job);
  const gzip = process.env.SNACKAGER_GZIP === '1' && !process.env.DEBUG_LOCAL_FILES;
  return Promise.all(files.map((file) => encodeArtifact(file, gzip)));
}

async function remoteBuild(url: string, job: BuildJob): Promise<Artifact[]> {
  const origin = new URL(url);
  if (
    origin.protocol !== 'https:' ||
    !origin.hostname.endsWith('.run.app') ||
    url !== origin.origin
  ) {
    throw new Error('Set BUILDER_URL to the Cloud Run service URI without a path.');
  }
  const client = await auth.getIdTokenClient(url);
  const headers = await client.getRequestHeaders();
  const response = await fetch(url + '/build', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(job),
    redirect: 'error',
    signal: AbortSignal.timeout(360_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Builder returned HTTP ${response.status}. Check Cloud Run access and logs.`);
  }
  return receiveArtifacts(readFrames(response.body, maxOutputBytes), job.platforms, 'builder');
}
