import fs from 'fs';
import os from 'os';
import path from 'path';

import logger, { setLogFormat } from './shared/logger';
import fetchMetadata, { fetchManifest } from './api/src/utils/fetchMetadata';
import findVersion from './api/src/utils/findVersion';
import getBundleInfo from './builder/src/utils/getBundleInfo';
import installPackage from './builder/src/utils/installPackage';
import packageBundle from './builder/src/utils/packageBundle';
import parseRequest from './api/src/utils/parseRequest';
import resolveDependencies from './api/src/utils/resolveDependencies';

export async function main(): Promise<void> {
  // always leave files in place for this
  process.env.DEBUG_LOCAL_FILES = '1';

  const packageSpec = process.argv[2];
  if (!packageSpec) {
    throw new Error('failed to provide package spec');
  }

  logger.info(`working on ${packageSpec}`);

  let platformArgs = process.argv[3];
  if (platformArgs) {
    platformArgs = `?platforms=${platformArgs}`;
  } else {
    platformArgs = '';
  }

  const { qualified, scope, id, tag, deep, platforms } = parseRequest(
    `/${packageSpec}${platformArgs}`,
  );

  const workdir = path.join(fs.realpathSync(os.tmpdir()), qualified);

  logger.info(`output will be written to ${workdir}`);

  try {
    await fs.promises.rm(workdir, { recursive: true, force: true });
  } catch {}

  fs.mkdirSync(workdir, { recursive: true });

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
      base: 'nonsense', // TODO find out if this is actually a problem?
      deep,
      externalDependencies: dependencies,
      installed,
    });
  } finally {
    await installed.view.release();
  }

  logger.info({ pkg }, 'writing files');
  Object.keys(files).forEach((platform) => {
    Object.keys(files[platform]).forEach((file) => {
      const filePath = path.join(workdir, `${platform}-${file}`);
      const buffer = files[platform][file];
      if (!fs.existsSync(path.dirname(filePath))) {
        fs.mkdirSync(path.dirname(filePath));
      }
      fs.writeFileSync(filePath, buffer as unknown as Uint8Array);
      const info = getBundleInfo(filePath, buffer);
      logger.info({ file: filePath, ...info }, `wrote file to ${path.basename(filePath)}`);
    });
  });
}

// Both Bun's TypeScript entry and the compiled CommonJS entry support this check
if (require.main === module) {
  // Write records that `yarn bundle ... | bunyan` can format
  setLogFormat('bunyan');

  main()
    .then(() => console.log('ok!'))
    .catch((e) => console.error(e));
}
