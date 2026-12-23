import { type Registry, UnsupportedSpecifierError } from 'smolpm';

import checkFontPackageSize from './utils/checkFontPackageSize';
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
      const bundles = await packageBundle({ ...job, installed });
      const files = Object.entries(bundles).flatMap(([platform, entries]) =>
        Object.entries(entries).map(([filePath, body]): Artifact => ({
          platform,
          path: filePath,
          body,
          encoding: 'identity',
        })),
      );
      await checkFontPackageSize(job, installed.cwd, files);
      return files;
    } finally {
      await installed.view.release();
    }
  } catch (e) {
    throw e instanceof UnsupportedSpecifierError
      ? new UnsupportedVersionPackageError(e.message)
      : e;
  }
}
