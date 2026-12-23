import path from 'path';
import {
  install,
  mountView,
  type Registry,
  type Resources,
  type UnpackOptions,
  type View,
} from 'smolpm';

import { classifyInstallFailure } from '../installFailure';
import { isExternal } from '../../../shared/externals';
import logger from '../../../shared/logger';
import { Package } from '../../../shared/types';

export interface InstalledPackage {
  view: View;
  mountRoot: string;
  cwd: string;
  storeDir: string;
  registry: Registry;
  deps: Record<string, string>;
  extraDeps: Set<string>;
  packageName: string;
  resources: Resources;
  unpack?: UnpackOptions;
}

export async function installAndMount(
  deps: Record<string, string>,
  options: Pick<
    InstalledPackage,
    'registry' | 'storeDir' | 'resources' | 'unpack' | 'extraDeps' | 'packageName'
  >,
): Promise<{ view: View; mountRoot: string; cwd: string }> {
  const result = await install(deps, {
    registry: options.registry,
    mode: 'mixed',
    store: options.storeDir,
    resources: options.resources,
    unpack: options.unpack,
    // Leave out type packages, which hold no code to bundle
    skip: (name) =>
      (isExternal(name) || name.startsWith('@types/')) && !options.extraDeps.has(name),
  }).catch((e: unknown) => {
    throw classifyInstallFailure(e);
  });

  // smolpm returns a view in mixed mode
  const view = result.view!;

  try {
    const mountRoot = mountView(view);
    return {
      view,
      mountRoot,
      cwd: path.posix.join(mountRoot, 'node_modules', options.packageName),
    };
  } catch (err) {
    await view.release();
    throw err;
  }
}

export default async function installDependencies(
  pkg: Package,
  installed: InstalledPackage | undefined,
  dependencies: { [key: string]: string | null },
): Promise<View> {
  if (!installed) {
    throw new Error(
      `Cannot install dependencies for "${pkg.name}@${pkg.version}" without a session.`,
    );
  }

  for (const [name, spec] of Object.entries(dependencies)) {
    installed.deps[name] = spec || '*';
    installed.extraDeps.add(name);
  }

  logger.info(
    { pkg: { name: pkg.name, version: pkg.version }, dependencies },
    `installing dependencies with smolpm: ${Object.keys(dependencies).join(', ')}`,
  );

  const next = await installAndMount(installed.deps, installed);
  const prevView = installed.view;
  installed.view = next.view;
  installed.mountRoot = next.mountRoot;
  installed.cwd = next.cwd;
  await prevView.release();
  return next.view;
}
