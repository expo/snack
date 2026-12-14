import process from 'node:process';

import type { Artifact } from '../builder/artifacts';
import { runBuild, type BuildJob } from '../builder/runBuild';
import { runWorker } from '../builder/runWorker';

export async function buildPackage(job: BuildJob): Promise<Artifact[]> {
  if (process.env.SNACKAGER_BUILD_RUNTIME === 'node') {
    return runWorker(job);
  }
  return runBuild(job);
}
