import { type Registry, UnsupportedSpecifierError } from 'smolpm';

import checkOutputSize from './utils/checkOutputSize';
import installPackage from './utils/installPackage';
import { packageBundleWithScope } from './utils/packageBundle';
import type { Artifact, BuildArtifacts } from '../../shared/artifacts';
import { UnsupportedVersionPackageError } from '../../shared/errors';
import type { BuildJob } from '../../shared/protocol';

export type { BuildJob };

export async function runBuild(job: BuildJob, registry?: Registry): Promise<BuildArtifacts> {
  try {
    const installed = await installPackage(job.pkg, { registry });
    try {
      const { files: bundles, sdkDependent } = await packageBundleWithScope({ ...job, installed });
      const files = Object.entries(bundles).flatMap(([platform, entries]) =>
        Object.entries(entries).map(([filePath, body]): Artifact => ({
          platform,
          path: filePath,
          body,
          encoding: 'identity',
        })),
      );
      await checkOutputSize(job, installed.cwd, files);
      return { files, sdkDependent };
    } finally {
      await installed.view.release();
    }
  } catch (e) {
    throw e instanceof UnsupportedSpecifierError
      ? new UnsupportedVersionPackageError(e.message)
      : e;
  }
}
