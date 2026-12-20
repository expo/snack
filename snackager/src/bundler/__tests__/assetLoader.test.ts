import { afterEach, beforeEach, expect, it } from 'bun:test';
import { createHash } from 'crypto';
import process from 'node:process';
import path from 'path';
import type webpack from 'webpack';

import { compile, FixturePackage, runBundle } from '../../utils/__tests__/helpers/fixturePackage';
import makeConfig from '../makeConfig';

let fixture: FixturePackage;
const packageRoot = 'node_modules/fixture';
// Stands in for the Snack runtime's registry, returning what the bundle registers
const AssetRegistry = { registerAsset: (asset: object) => asset };

beforeEach(() => {
  // Use the bundler's in-process minifier for these single-file bundles
  process.env = { ...process.env, SNACKAGER_BUNDLER: '1' };
  fixture = new FixturePackage();
  fixture.writeManifest({}, path.join(packageRoot, 'package.json'));
  fixture.write(
    path.join(packageRoot, 'index.js'),
    `module.exports = {
      image: require("./image.png"),
      icon: require("./assets/icon.png"),
      logo: require("dependency/logo.png"),
      font: require("./font.ttf"),
    };`,
  );
  fixture.write(path.join(packageRoot, 'image.png'), png(2, 1));
  fixture.write(path.join(packageRoot, 'image@2x.png'), png(4, 2));
  fixture.write(path.join(packageRoot, 'image@3x.png'), png(6, 3));
  fixture.write(path.join(packageRoot, 'assets/icon.png'), png(1, 1));
  fixture.write(path.join(packageRoot, 'font.ttf'), 'fixture font');
  fixture.writeManifest({ name: 'dependency' }, 'node_modules/dependency/package.json');
  fixture.write('node_modules/dependency/logo.png', png(3, 3));
});

afterEach(() => {
  fixture.remove();
});

it('emits every scale of an asset and registers it with the files it found', async () => {
  const { errors, files } = await compileFor('ios');
  expect(errors).toEqual([]);
  // Assets in the package are named for their folder in it, and others for their folder in the root
  expect(Object.keys(files).sort()).toEqual([
    'assets/_font.ttf',
    'assets/_image.png',
    'assets/_image@2x.png',
    'assets/_image@3x.png',
    'assets/assets_icon.png',
    'assets/node_modules_dependency_logo.png',
    'bundle.js',
  ]);
  expect(files['assets/_image.png']).toEqual(png(2, 1));
  expect(files['assets/_image@2x.png']).toEqual(png(4, 2));
  expect(files['assets/_image@3x.png']).toEqual(png(6, 3));

  const { image, icon, logo, font } = runBundle(files['bundle.js'], { AssetRegistry }).fixture;
  const imageHashes = ['image.png', 'image@2x.png', 'image@3x.png'].map((name) =>
    md5(files[`assets/_${name}`]),
  );
  expect({ ...image, fileHashes: image.fileHashes.toSorted() }).toEqual({
    httpServerLocation: 'https://cdn.example/fixture-ios/assets',
    name: '_image',
    width: 2,
    height: 1,
    type: 'png',
    hash: image.fileHashes.join(),
    fileHashes: imageHashes.toSorted(),
    scales: [1, 2, 3],
  });
  expect(icon).toMatchObject({ name: 'assets_icon', width: 1, height: 1, scales: [1] });
  expect(logo).toMatchObject({ name: 'node_modules_dependency_logo', width: 3, height: 3 });
  expect(font).toEqual({
    httpServerLocation: 'https://cdn.example/fixture-ios/assets',
    name: '_font',
    width: null,
    height: null,
    type: 'ttf',
    hash: md5(files['assets/_font.ttf']),
    fileHashes: [md5(files['assets/_font.ttf'])],
    scales: [1],
  });
});

it('exports the URL of a font on web', async () => {
  const { errors, files } = await compileFor('web');
  expect(errors).toEqual([]);
  const { image, font } = runBundle(files['bundle.js'], { AssetRegistry }).fixture;
  expect(font).toBe('https://cdn.example/fixture-web/assets/_font.ttf');
  expect(image).toMatchObject({ name: '_image', scales: [1, 2, 3] });
});

it.each([
  ['list the folder of', 'readdir', 'assets/icon.png'],
  ['read a variant of', 'readFile', 'image@2x.png'],
])('fails the module when it cannot %s an asset', async (_, method, name) => {
  const filename = path.join(fixture.root, packageRoot, name);
  const target = method === 'readdir' ? path.dirname(filename) : filename;
  const { errors } = await compileFor('ios', (compiler) => {
    compiler.inputFileSystem = failOn(compiler.inputFileSystem, method, target);
  });
  expect(errors).toHaveLength(1);
  expect(errors[0].message).toStartWith('Module build failed');
  expect(errors[0].message).toContain(`EACCES: ${method} ${target}`);
});

function compileFor(
  platform: string,
  prepare?: (compiler: webpack.Compiler) => void,
): ReturnType<typeof compile> {
  const config = makeConfig({
    root: fixture.root,
    packageRoot: path.join(fixture.root, packageRoot),
    entry: './index.js',
    platform,
    externals: [],
    output: {
      path: `/${platform}`,
      filename: 'bundle.js',
      library: 'fixture',
      publicPath: `https://cdn.example/fixture-${platform}`,
    },
  });
  return compile(config, prepare);
}

// Wraps a webpack input file system so that one method fails with EACCES for one path
function failOn(fileSystem: any, method: string, target: string): any {
  return new Proxy(fileSystem, {
    get(object, key) {
      const value = Reflect.get(object, key);
      if (key !== method) {
        return typeof value === 'function' ? value.bind(object) : value;
      }
      return (filename: string, ...args: any[]) => {
        if (filename !== target) {
          return value.call(object, filename, ...args);
        }
        const error = Object.assign(new Error(`EACCES: ${method} ${target}`), { code: 'EACCES' });
        args.at(-1)(error);
      };
    },
  });
}

// The header of a PNG image of the given size, which is all that image-size reads
function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function md5(content: Buffer): string {
  return createHash('md5').update(content).digest('hex');
}
