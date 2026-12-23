import fs from 'fs';
import path from 'path';
import type { RawLoaderDefinitionFunction } from 'webpack';

import AssetResolver from './AssetResolver';
import resolvePackageFile from './resolvePackageFile';

// TODO upgrade dependencies to include typescript definitions
const hasha = require('hasha');
const size = require('image-size');

type Config = {
  platform: string;
  root: string;
  packageRoot: string;
  // Folder for the assets, relative to webpack's output folder, and the URL that serves it
  outputPath: string;
  publicPath: string;
};

type ImageSize = {
  width: number;
  height: number;
  type: string;
};

type AssetPair = {
  name: string;
  content: Buffer;
};

const assetLoader: RawLoaderDefinitionFunction = async function (this) {
  this.cacheable();

  const config: Config = this.getOptions() as any;
  const filepath = resolvePackageFile(config.root, this.resourcePath);

  const dirname = path.dirname(filepath);
  const { packageRoot } = config;
  const url =
    dirname === packageRoot || dirname.startsWith(`${packageRoot}${path.sep}`)
      ? path.relative(packageRoot, dirname)
      : path.relative(config.root, dirname);
  const { asset, suffix } = AssetResolver.parse(path.basename(filepath), config.platform);
  const extension = path.extname(asset);
  const type = extension.slice(1);
  const filename = path.basename(asset, extension);
  const longname = `${`${url.replace(/\//g, '_')}_${filename}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')}`;

  const result = await new Promise<string[]>((resolve, reject) =>
    (this.fs as typeof fs).readdir(dirname, (err, res) => {
      if (err) {
        reject(err);
      } else {
        resolve(res);
      }
    }),
  );

  // Keep the scales in order: the name of the asset's published folder depends on it, and expo-asset
  // finds a scale's hash by its index
  const files = AssetResolver.collect(result, asset, config.platform, suffix);
  const scales = files.map(({ scale }) => scale);

  const pairs = await Promise.all(
    files.map<Promise<AssetPair>>(({ name, scale }) => {
      const filename = resolvePackageFile(config.root, path.join(dirname, name));
      this.addDependency(filename);

      return new Promise((resolve, reject) =>
        (this.fs as typeof fs).readFile(filename, (err, res) => {
          if (err) {
            reject(err);
          } else {
            resolve({
              name: `${longname}${scale === 1 ? '' : `@${scale}x`}.${type}`,
              content: res,
            });
          }
        }),
      );
    }),
  );

  let info: ImageSize | null = null;

  try {
    info = size(pairs[0].content);
  } catch {
    // Asset is not an image
  }

  const hashes: string[] = pairs.map((item) => hasha(item.content, { algorithm: 'md5' }));

  // Platforms share the assets folder but can resolve one asset to different files, such as
  // icon.ios.png and icon.android.png, so give each set of files a folder named for a hash of their
  // names and contents. An asset's scales stay together because the registry takes one location for
  // all of them.
  const folder: string = hasha(JSON.stringify(pairs.map(({ name }, i) => [name, hashes[i]])), {
    algorithm: 'md5',
  });
  pairs.forEach((item) => {
    this.emitFile(path.join(config.outputPath, folder, item.name), item.content, undefined);
  });
  const location = `${config.publicPath}/${folder}`;

  // Special case for fonts on web, which cannot be a registered
  // as an asset, but need to be a direct URL to the resource.
  const isFont = /(ttf|otf)$/i.test(type);
  if (isFont && config.platform === 'web') {
    return `
      module.exports = ${JSON.stringify(`${location}/${pairs[0].name}`)};
    `;
  }

  return `
    var AssetRegistry = require('AssetRegistry');
    module.exports = AssetRegistry.registerAsset({
      httpServerLocation: ${JSON.stringify(location)},
      name: ${JSON.stringify(longname)},
      width: ${info ? info.width / scales[0] : JSON.stringify(null)},
      height: ${info ? info.height / scales[0] : JSON.stringify(null)},
      type: ${JSON.stringify(type)},
      hash: ${JSON.stringify(hashes.join())},
      fileHashes: ${JSON.stringify(hashes)},
      scales: ${JSON.stringify(scales)},
    });
  `;
};

export default assetLoader;
export const raw = true;
