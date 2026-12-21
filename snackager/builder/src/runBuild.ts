import { type Registry, UnsupportedSpecifierError } from 'smolpm';

import installPackage from './utils/installPackage';
import packageBundle from './utils/packageBundle';
import type { Artifact } from '../../shared/artifacts';
import { UnsupportedVersionPackageError } from '../../shared/errors';
import type { BuildJob } from '../../shared/protocol';

export type { BuildJob };

export async function runBuild(job: BuildJob, registry?: Registry): Promise<Artifact[]> {
  try {
    const installed = await installPackage(job.pkg, { registry });
    try {
      const files = await packageBundle({ ...job, installed });
      return Object.entries(files).flatMap(([platform, entries]) =>
        Object.entries(entries).map(([filePath, body]): Artifact => ({
          platform,
          path: filePath,
          body,
          encoding: 'identity',
        })),
      );
    } finally {
      await installed.view.release();
    }
  } catch (e) {
    throw e instanceof UnsupportedSpecifierError
      ? new UnsupportedVersionPackageError(e.message)
      : e;
  }
}
