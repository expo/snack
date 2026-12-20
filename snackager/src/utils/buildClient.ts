import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

import { receiveArtifacts, type Artifact } from '../builder/artifacts';
import { maxOutputBytes, readFrames } from '../builder/protocol';
import { runBuild, type BuildJob } from '../builder/runBuild';
import logger from '../logger';

// Wait this long before each retry of a build that Cloud Run turned away. A new builder instance
// starts in about 3 seconds.
const retryDelaysMs = [1_000, 2_000, 4_000, 8_000];

export async function buildPackage(job: BuildJob): Promise<Artifact[]> {
  const url = process.env.BUILDER_URL;
  if (url) {
    return remoteBuild(url, job);
  }
  // Build in this process only in local development and tests, never in a deployed Snackager API
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'BUILDER_URL is not set, so this Snackager API has no Snackager builder, and a deployed Snackager API never builds packages itself. Deploy with .github/workflows/snackager.yml, which sets BUILDER_URL from the Snackager builder service.',
    );
  }
  return runBuild(job);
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
  const init = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await fetchIdToken(url)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(job),
    redirect: 'error' as const,
    signal: AbortSignal.timeout(360_000),
  };
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url + '/build', init);
    if (response.ok && response.body) {
      return receiveArtifacts(readFrames(response.body, maxOutputBytes), job.platforms, 'builder');
    }
    const delayMs = retryDelaysMs[attempt];
    if (!(await noInstanceWasAvailable(response)) || delayMs === undefined) {
      throw new Error(
        `The Snackager builder returned HTTP ${response.status}. Check Cloud Run access and logs.`,
      );
    }
    logger.warn(
      { pkg: job.pkg, status: response.status, delayMs },
      'Retrying after Cloud Run turned away the build request',
    );
    await sleep(delayMs, undefined, { signal: init.signal });
  }
}

// Answer whether Cloud Run turned the request away before an instance ran it: with HTTP 429, or with
// HTTP 500 and one of its messages for a request that waited too long for an instance. Cloud Run
// also answers HTTP 500 after an instance runs out of memory mid-build, and the supervisor sends
// neither status. Reading or canceling the body frees the connection. See
// https://docs.cloud.google.com/run/docs/troubleshooting#abort-request
async function noInstanceWasAvailable(response: Response): Promise<boolean> {
  if (response.status === 500) {
    const message = await response.text();
    return (
      message.includes('The request was aborted because there was no available instance') ||
      message.includes('The request was aborted after waiting too long for an available instance')
    );
  }
  await response.body?.cancel();
  return response.status === 429;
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
