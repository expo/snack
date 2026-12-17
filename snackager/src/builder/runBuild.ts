import type { Registry } from 'smolpm';

import type { Artifact } from './artifacts';
import type { Package } from '../types';
import installPackage from '../utils/installPackage';
import packageBundle from '../utils/packageBundle';

export type BuildJob = {
  pkg: Package;
  deep?: string | null;
  platforms: string[];
  externalDependencies: Record<string, string | null>;
  base: string;
  nativeModules?: Record<string, string> | null;
  versioned: boolean;
  // Set by the builder from NOXCTURNAL_PACKAGES; the API leaves it out
  noxcturnal?: boolean;
};

export async function runBuild(job: BuildJob, registry?: Registry): Promise<Artifact[]> {
  const installed = await installPackage(job.pkg, { registry });
  try {
    const files = await packageBundle({ ...job, installed });
    return Object.entries(files).flatMap(([platform, entries]) =>
      Object.entries(entries).map(
        ([path, body]): Artifact => ({
          platform,
          path,
          body,
          encoding: 'identity',
        }),
      ),
    );
  } finally {
    await installed.view.release();
  }
}
