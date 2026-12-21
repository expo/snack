import mapValues from 'lodash/mapValues';

import { getCoreExternals } from '../shared/externals';
import fetchMetadata, { fetchManifest } from '../api/src/utils/fetchMetadata';
import findVersion from '../api/src/utils/findVersion';
import getBundleInfo, { BundleInfo } from '../builder/src/utils/getBundleInfo';
import installPackage from '../builder/src/utils/installPackage';
import packageBundle from '../builder/src/utils/packageBundle';
import parseRequest from '../api/src/utils/parseRequest';
import resolveDependencies from '../api/src/utils/resolveDependencies';

const DEFAULT_PLATFORMS = ['ios', 'android', 'web'];

type BundledPackage = {
  name: string;
  version: string;
  // TODO: fix possible null dependency and replace with `Package['peerDependencies']`
  peerDependencies: { [dependency: string]: string | null };
  files: { [platform: string]: { [file: string]: BundleInfo } };
};

export async function bundleAsync(
  packageSpec: string,
  bundlePlatforms: string[] = DEFAULT_PLATFORMS,
  includeCode?: boolean,
  nativeModules?: Record<string, string>,
): Promise<BundledPackage> {
  const { qualified, id, tag, scope, deep, platforms } = parseRequest(
    `/${packageSpec}?platforms=${bundlePlatforms.join(',')}`,
  );

  const meta = await fetchMetadata(qualified, { scope, id });
  const { version, isLatest } = findVersion(qualified, meta, tag);
  const manifest = await fetchManifest(qualified, version, { scope, id });
  const { pkg, dependencies } = resolveDependencies(manifest, isLatest, deep);

  const installed = await installPackage(pkg);

  let files: Awaited<ReturnType<typeof packageBundle>>;
  try {
    files = await packageBundle({
      pkg,
      platforms,
      base: 'nonsense',
      deep,
      externalDependencies: dependencies,
      installed,
      nativeModules,
    });
  } finally {
    await installed.view.release();
  }

  return {
    name: qualified,
    version,
    files: mapValues(files, (file, platform) =>
      mapValues(file, (buffer, filename) => {
        const metadata = getBundleInfo(filename, buffer, includeCode);
        (metadata.externals ?? []).forEach((external) => {
          if (!getCoreExternals().includes(external) && !dependencies[external]) {
            console.warn(
              `Bundle "${qualified}@${version}/${platform}-${filename}" contains external "${external}" which is not listed as a peer dependency in package.json`,
            );
          }
        });
        return metadata;
      }),
    ),
    peerDependencies: dependencies,
  };
}

export function normalizeBundleSize(bundle: Awaited<ReturnType<typeof bundleAsync>>) {
  // The bundle size is not stable from platforms, so we have to normalize it for around 3kb bias
  // const BIAS = 3000;

  // for (const platform of Object.keys(bundle.files)) {
  //   for (const file of Object.keys(bundle.files[platform])) {
  //     bundle.files[platform][file].size =
  //       Math.floor(bundle.files[platform][file].size / BIAS) * BIAS;
  //   }
  // }
  // return bundle;

  // Disable bundle size verification due to not-having lockfiles per test anymore.
  // This causes the bundle size to drift when any of the (nested) dependencies are updated.
  for (const platform of Object.keys(bundle.files)) {
    for (const file of Object.keys(bundle.files[platform])) {
      bundle.files[platform][file].size = 0;
    }
  }

  return bundle;
}
