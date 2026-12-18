import process from 'node:process';

import { encodeArtifact, receiveArtifacts, type Artifact } from '../builder/artifacts';
import { maxOutputBytes, readFrames } from '../builder/protocol';
import { runBuild, type BuildJob } from '../builder/runBuild';
import { runBundler } from '../builder/runBundler';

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
    return runBundler(job, 'local');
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
  const response = await fetch(url + '/build', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await fetchIdToken(url)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(job),
    redirect: 'error',
    signal: AbortSignal.timeout(360_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(
      `The Snackager builder returned HTTP ${response.status}. Check Cloud Run access and logs.`,
    );
  }
  return receiveArtifacts(readFrames(response.body, maxOutputBytes), job.platforms, 'builder');
}

// Fetch an ID token for the Snackager API's Google service account from the GKE metadata server,
// which Cloud Run checks against the Snackager builder's invokers. See
// https://cloud.google.com/run/docs/authenticating/service-to-service#use_the_metadata_server
async function fetchIdToken(audience: string): Promise<string> {
  const response = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=' +
      encodeURIComponent(audience),
    { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `The metadata server returned HTTP ${response.status} for an ID token. Run the Snackager API as the snackager Kubernetes service account, which Workload Identity links to a Google service account.`,
    );
  }
  return response.text();
}
