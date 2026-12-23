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
// The folder and URL that every platform's assets share
const assets = { path: '/ios/assets', publicPath: 'https://cdn.example/fixture-ios/assets' };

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
  fixture.write(path.join(packageRoot, 'image@1.5x.png'), png(3, 2));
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
  const { image, icon, logo, font } = runBundle(files['bundle.js'], { AssetRegistry }).fixture;
  const [imageFolder, iconFolder, logoFolder, fontFolder] = [image, icon, logo, font].map(
    ({ httpServerLocation }) => httpServerLocation.replace('https://cdn.example/fixture-ios/', ''),
  );
  // Assets in the package are named for their folder in it, and others for their folder in the root
  expect(files).toEqual({
    [`${imageFolder}/_image.png`]: png(2, 1),
    [`${imageFolder}/_image@1.5x.png`]: png(3, 2),
    [`${imageFolder}/_image@2x.png`]: png(4, 2),
    [`${imageFolder}/_image@3x.png`]: png(6, 3),
    [`${iconFolder}/assets_icon.png`]: png(1, 1),
    [`${logoFolder}/node_modules_dependency_logo.png`]: png(3, 3),
    [`${fontFolder}/_font.ttf`]: Buffer.from('fixture font'),
    'bundle.js': expect.any(Buffer),
  });

  const imageHashes = [png(2, 1), png(3, 2), png(4, 2), png(6, 3)].map(md5);
  expect(image).toEqual({
    httpServerLocation: expect.stringMatching(
      /^https:\/\/cdn\.example\/fixture-ios\/assets\/\w{32}$/,
    ),
    name: '_image',
    width: 2,
    height: 1,
    type: 'png',
    hash: imageHashes.join(),
    fileHashes: imageHashes,
    scales: [1, 1.5, 2, 3],
  });
  expect(icon).toMatchObject({ name: 'assets_icon', width: 1, height: 1, scales: [1] });
  expect(logo).toMatchObject({ name: 'node_modules_dependency_logo', width: 3, height: 3 });
  const fontHash = md5(Buffer.from('fixture font'));
  expect(font).toEqual({
    httpServerLocation: `https://cdn.example/fixture-ios/${fontFolder}`,
    name: '_font',
    width: null,
    height: null,
    type: 'ttf',
    hash: fontHash,
    fileHashes: [fontHash],
    scales: [1],
  });
});

it("registers a platform's own files at the size of their smallest scale", async () => {
  fixture.write(path.join(packageRoot, 'image@2x.ios.png'), png(40, 20));
  fixture.write(path.join(packageRoot, 'image@3x.ios.png'), png(60, 30));
  fixture.write(path.join(packageRoot, 'font.ios.ttf'), 'ios font');
  fixture.write(path.join(packageRoot, 'font.web.ttf'), 'web font');
  const ios = await compileFor('ios');
  expect(ios.errors).toEqual([]);
  const { image, font } = runBundle(ios.files['bundle.js'], { AssetRegistry }).fixture;
  expect(image).toMatchObject({ name: '_image', width: 20, height: 10, scales: [2, 3] });
  expect(image.fileHashes).toEqual([md5(png(40, 20)), md5(png(60, 30))]);
  expect(font).toMatchObject({ name: '_font', scales: [1], hash: md5(Buffer.from('ios font')) });

  const web = await compileFor('web');
  const { font: url } = runBundle(web.files['bundle.js'], { AssetRegistry }).fixture;
  const file = url.replace('https://cdn.example/fixture-ios/', '../ios/');
  expect(web.files[file].toString()).toBe('web font');
});

it('loads the native file that an import names, and the file that the browser field names', async () => {
  fixture.writeManifest(
    { browser: { './image.png': './replacement.png' } },
    path.join(packageRoot, 'package.json'),
  );
  fixture.write(
    path.join(packageRoot, 'index.js'),
    'module.exports = { image: require("./image.png"), native: require("./assets/icon.native.png") };',
  );
  fixture.write(path.join(packageRoot, 'replacement.png'), png(5, 5));
  fixture.write(path.join(packageRoot, 'assets/icon.native.png'), png(7, 7));
  fixture.write(path.join(packageRoot, 'assets/icon.ios.png'), png(8, 8));
  const { errors, files } = await compileFor('ios');
  expect(errors).toEqual([]);
  const { image, native } = runBundle(files['bundle.js'], { AssetRegistry }).fixture;
  expect(image).toMatchObject({ name: '_replacement', width: 5 });
  expect(native).toMatchObject({ name: 'assets_icon', width: 7 });
});

it("emits the same files and bundle in whatever order a folder lists an asset's scales", async () => {
  const { files } = await compileFor('ios');
  const reversed = await compileFor('ios', (compiler) => {
    const fileSystem: any = compiler.inputFileSystem;
    compiler.inputFileSystem = Object.assign(Object.create(fileSystem), {
      readdir: (folder: string, callback: (error: Error | null, names?: string[]) => void) =>
        fileSystem.readdir(folder, (error: Error | null, names?: string[]) =>
          callback(error, names?.toSorted().toReversed()),
        ),
    });
  });
  expect(reversed.errors).toEqual([]);
  expect(reversed.files).toEqual(files);
});

it('exports the URL of a font on web', async () => {
  const { errors, files } = await compileFor('web');
  expect(errors).toEqual([]);
  const { image, font } = runBundle(files['bundle.js'], { AssetRegistry }).fixture;
  expect(font).toMatch(/^https:\/\/cdn\.example\/fixture-ios\/assets\/\w{32}\/_font\.ttf$/);
  const file = font.replace('https://cdn.example/fixture-ios/', '../ios/');
  expect(files[file].toString()).toBe('fixture font');
  expect(image).toMatchObject({ name: '_image', scales: [1, 1.5, 2, 3] });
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
    assets,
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
