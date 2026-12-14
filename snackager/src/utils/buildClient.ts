import process from 'node:process';

import { encodeArtifact, type Artifact } from '../builder/artifacts';
import { runBuild, type BuildJob } from '../builder/runBuild';
import { runWorker } from '../builder/runWorker';

export async function buildPackage(job: BuildJob): Promise<Artifact[]> {
  if (process.env.SNACKAGER_BUILD_RUNTIME) {
    return runWorker(job);
  }

  const files = await runBuild(job);
  const gzip = process.env.SNACKAGER_GZIP === '1' && !process.env.DEBUG_LOCAL_FILES;
  return Promise.all(files.map((file) => encodeArtifact(file, gzip)));
}
