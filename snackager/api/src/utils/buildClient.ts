import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

import { receiveArtifacts, type BuildArtifacts } from '../../../shared/artifacts';
import logger from '../../../shared/logger';
import { type BuildJob, maxOutputBytes, readFrames } from '../../../shared/protocol';

// Send a build at most three times: each repeat adds load while the builder is short of instances
const retryDelaysMs = [1_000, 2_000];

export async function buildPackage(job: BuildJob): Promise<BuildArtifacts> {
  const url = process.env.BUILDER_URL;
  if (url) {
    return remoteBuild(url, job);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'BUILDER_URL is not set, so this Snackager API has no Snackager builder, and a deployed Snackager API never builds packages itself. Deploy with .github/workflows/snackager.yml, which sets BUILDER_URL from the Snackager builder service.',
    );
  }

  // A static import would load webpack at startup even when every build runs remotely
  const { runBuild } = (await import(localBuilderModule)) as {
    runBuild: (job: BuildJob) => Promise<BuildArtifacts>;
  };
  return runBuild(job);
}

const localBuilderModule = path.resolve(import.meta.dirname, '../../../builder/src/runBuild.ts');

async function remoteBuild(url: string, job: BuildJob): Promise<BuildArtifacts> {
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
    // Cancel the body to release the connection
    await response.body?.cancel();
    // Cloud Run answers 429 or 500 when no instance is available in time, and says so in its log but
    // not in its response. The supervisor sends neither status. An instance that dies mid-build can
    // also answer 500, and the deadline that all attempts share bounds the cost of repeating that
    // build.
    // See https://docs.cloud.google.com/run/docs/troubleshooting#abort-request
    const retryable = response.status === 429 || response.status === 500;
    const delayMs = retryDelaysMs[attempt];
    if (!retryable || delayMs === undefined) {
      throw new Error(
        `The Snackager builder returned HTTP ${response.status}. Check Cloud Run access and logs.`,
      );
    }
    logger.warn(
      { pkg: job.pkg, status: response.status, delayMs },
      `Retrying the build request after Cloud Run answered HTTP ${response.status}`,
    );
    await sleep(delayMs, undefined, { signal: init.signal });
  }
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
