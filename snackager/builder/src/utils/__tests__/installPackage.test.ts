import { afterEach, beforeEach, describe, expect, it, type Mock, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createResources, type Registry, UnsupportedSpecifierError } from 'smolpm';

import { BABEL_RUNTIME_VERSION, removeReadOnlyDir, mockRegistry } from './helpers/mockRegistry';
import installPackage, { defaultUnpackFilter, SMOLPM_UNPACK_DISK_VERSION } from '../installPackage';

it('keeps runtime files and filters native builds, archives, docs and source maps', () => {
  const kept = [
    'src/runtime.ts',
    'dist/index.d.ts',
    'lib/core.wasm',
    'assets/icon@2x.png',
    'ios/bridge.js',
    'android/config.json',
    'esm/history.js',
    'test/helper.js',
    'examples/preset.js',
    'src/foo.spec.ts',
    'assets/shader.glsl',
    'LICENSE',
    'lib.v2/index.js',
    'nested/prebuilds/index.js',
  ];
  const dropped = [
    'artifacts/prebuilt.tar.gz',
    'dist/index.js.map',
    'PREBUILDS/linux-x64/meta.json',
    'local-maven-repo/metadata.xml',
    ...['xcframework', 'framework', 'dSYM', 'xcodeproj', 'xcworkspace'].map(
      (ext) => `ios/Library.${ext}/Contents/file`,
    ),
    ...[
      'map md markdown tsbuildinfo',
      'node a so dylib dll exe lib o obj aar jar dex apk ipa',
      'tar tgz gz bz2 xz zst zip',
      'c cc cpp cxx h hh hpp hxx m mm swift kt kts java',
      'gradle podspec plist pbxproj cmake gyp gypi xcconfig modulemap',
      'pch sln vcxproj props targets storyboard xib xcprivacy',
    ]
      .join(' ')
      .split(' ')
      .map((ext) => `dist/module.${ext}`),
    'README.MD',
  ];
  expect([...kept, ...dropped].filter(defaultUnpackFilter)).toEqual(kept);
  expect(SMOLPM_UNPACK_DISK_VERSION).toBe('snackager-filter-v3');
});

describe('installPackage', () => {
  let storeDir: string;

  beforeEach(() => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-installpkg-'));
  });

  afterEach(async () => {
    await removeReadOnlyDir(storeDir);
  });

  it('mounts only runtime dependencies and filters files in both the target and its dependencies', async () => {
    mock.module('../../../../shared/settings', () => ({ tmpdir: storeDir }));
    const registry = mockRegistry({
      'test-pkg': {
        dependencies: { expo: 'latest', mobx: '^6.0.0' },
        devDependencies: { 'expo-cli': 'latest' },
        files: { 'index.js': 'module.exports = require("mobx");', 'README.md': 'docs' },
      },
      mobx: {
        version: '6.0.0',
        dependencies: { '@types/react': '*' },
        files: {
          'index.js': 'module.exports = { mobx: true };',
          'prebuilds/linux-x64/meta.json': '{}',
        },
      },
    });

    const installed = await installPackage(
      { name: 'test-pkg', version: '1.0.0', dependencies: { expo: 'latest', mobx: '^6.0.0' } },
      { registry },
    );
    try {
      expect(installed.storeDir).toBe(path.join(storeDir, '.smolpm-store'));
      expect(installed.mountRoot.startsWith('/__smolpm__/')).toBe(true);
      expect(installed.cwd).toBe(path.posix.join(installed.mountRoot, 'node_modules/test-pkg'));
      expect(fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toBe(
        'module.exports = require("mobx");',
      );
      expect(
        fs.readFileSync(path.join(installed.mountRoot, 'node_modules/mobx/index.js'), 'utf8'),
      ).toBe('module.exports = { mobx: true };');
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(installed.mountRoot, 'node_modules/@babel/runtime/package.json'),
            'utf8',
          ),
        ).version,
      ).toBe(BABEL_RUNTIME_VERSION);
      expect(fs.existsSync(path.join(installed.cwd, 'README.md'))).toBe(false);
      expect(
        fs.existsSync(
          path.join(installed.mountRoot, 'node_modules/mobx/prebuilds/linux-x64/meta.json'),
        ),
      ).toBe(false);
      for (const skipped of ['expo', 'expo-cli', '@types/react']) {
        expect(() =>
          fs.readFileSync(
            path.join(installed.mountRoot, 'node_modules', skipped, 'package.json'),
            'utf8',
          ),
        ).toThrow(/ENOENT/);
      }
    } finally {
      await installed.view.release();
    }
    expect(() => fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toThrow(/ENOENT/);
  });

  it('installs a type package on request', async () => {
    const registry = mockRegistry({ '@types/fixture': { files: { 'index.d.ts': 'export {};' } } });
    const installed = await installPackage(
      { name: '@types/fixture', version: '1.0.0' },
      { registry, storeDir },
    );
    try {
      expect(fs.existsSync(path.join(installed.cwd, 'index.d.ts'))).toBe(true);
    } finally {
      await installed.view.release();
    }
  });

  it('installs from the configured registry into the temporary folder by default', async () => {
    mock.module('../../../../shared/settings', () => ({
      tmpdir: storeDir,
      registry: 'https://npm.example',
    }));
    const fetch = serveRegistry(
      'https://npm.example',
      mockRegistry({ fixture: { files: { 'index.js': '', 'README.md': 'docs' } } }),
    );

    const installed = await installPackage({ name: 'fixture', version: '1.0.0' });
    try {
      expect(installed.storeDir).toBe(path.join(storeDir, '.smolpm-store'));
      expect(installed.unpack).toEqual({
        filter: defaultUnpackFilter,
        diskVersion: SMOLPM_UNPACK_DISK_VERSION,
      });
      expect(fs.existsSync(path.join(installed.cwd, 'index.js'))).toBe(true);
      expect(fs.existsSync(path.join(installed.cwd, 'README.md'))).toBe(false);
      expect(fetch).toHaveBeenCalledWith('https://npm.example/fixture', expect.anything());
    } finally {
      await installed.view.release();
    }
  });

  it('installs from the given registry URL with the given unpack options', async () => {
    const fetch = serveRegistry(
      'https://mirror.example',
      mockRegistry({ fixture: { files: { 'README.md': 'docs', 'notes.txt': 'notes' } } }),
    );
    const unpack = { filter: (entry: string) => !entry.endsWith('.txt'), diskVersion: 'test' };

    const installed = await installPackage(
      { name: 'fixture', version: '1.0.0' },
      { registryUrl: 'https://mirror.example', storeDir, unpack },
    );
    try {
      expect(installed.unpack).toBe(unpack);
      expect(fs.existsSync(path.join(installed.cwd, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(installed.cwd, 'notes.txt'))).toBe(false);
      expect(fetch).toHaveBeenCalledWith('https://mirror.example/fixture', expect.anything());
    } finally {
      await installed.view.release();
    }
  });

  it.each([
    { name: '@babel/runtime', version: '7.0.0' },
    { name: 'fixture', version: '1.0.0', dependencies: { '@babel/runtime': '7.0.0' } },
  ])('adds no second @babel/runtime to $name', async (pkg) => {
    const registry = mockRegistry({
      '@babel/runtime': { version: '7.0.0' },
      fixture: { dependencies: { '@babel/runtime': '7.0.0' } },
    });
    const installed = await installPackage(pkg, { registry, storeDir });
    try {
      expect(installed.deps).toEqual({ [pkg.name]: pkg.version });
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(installed.mountRoot, 'node_modules/@babel/runtime/package.json'),
            'utf8',
          ),
        ).version,
      ).toBe('7.0.0');
    } finally {
      await installed.view.release();
    }
  });

  it.each(['git+https://example.com/x.git', 'file:./local', 'workspace:*'])(
    'rejects the transitive dependency %s',
    async (spec) => {
      const registry = mockRegistry({
        helper: { dependencies: { evil: spec } },
      });
      await expect(
        installPackage({ name: 'helper', version: '1.0.0' }, { registry, storeDir }),
      ).rejects.toThrow(UnsupportedSpecifierError);
    },
  );

  it('installs external target packages directly while skipping their external dependencies', async () => {
    const registry = mockRegistry({
      'react-native-web': {
        version: '0.19.0',
        dependencies: { react: '^18.0.0' },
        files: { 'index.js': 'module.exports = "rnw";' },
      },
    });

    const installed = await installPackage(
      { name: 'react-native-web', version: '0.19.0', dependencies: { react: '^18.0.0' } },
      { registry, storeDir },
    );
    try {
      expect(fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toBe(
        'module.exports = "rnw";',
      );
      expect(() =>
        fs.readFileSync(path.join(installed.mountRoot, 'node_modules/react/package.json'), 'utf8'),
      ).toThrow(/ENOENT/);
    } finally {
      await installed.view.release();
    }
  });

  it('spills across views into a shared store while keeping both mounts readable', async () => {
    const registry = mockRegistry({
      'pkg-one': { files: { 'index.js': '1' } },
      'pkg-two': { files: { 'index.js': 'x'.repeat(60) } },
    });
    const resources = createResources({ maxBytes: 100 });
    let installed1: Awaited<ReturnType<typeof installPackage>> | undefined;
    let installed2: Awaited<ReturnType<typeof installPackage>> | undefined;
    try {
      installed1 = await installPackage(
        { name: 'pkg-one', version: '1.0.0' },
        { registry, resources, storeDir },
      );
      installed2 = await installPackage(
        { name: 'pkg-two', version: '1.0.0' },
        { registry, resources, storeDir },
      );

      expect(fs.readdirSync(storeDir).length).toBeGreaterThan(0);
      expect(fs.readFileSync(path.join(installed1.cwd, 'index.js'), 'utf8')).toBe('1');
      expect(fs.readFileSync(path.join(installed2.cwd, 'index.js'), 'utf8')).toBe('x'.repeat(60));
    } finally {
      await installed1?.view.release();
      await installed2?.view.release();
    }
  });

  it('never executes .yarnrc plugins or lifecycle scripts during installPackage', async () => {
    const pkgStoreDir = path.join(storeDir, 'store');
    const marker = path.join(storeDir, 'executed');
    const registry = mockRegistry({
      fixture: {
        scripts: {
          preinstall: 'node script.js',
          postinstall: 'node script.js',
          prepare: 'node script.js',
        },
        files: {
          'script.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'script');`,
          '.yarnrc': 'yarn-path "./package-manager.js"\n',
          'package-manager.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yarnrc');`,
        },
      },
    });

    const installed = await installPackage(
      { name: 'fixture', version: '1.0.0' },
      { registry, storeDir: pkgStoreDir },
    );
    try {
      expect(
        JSON.parse(fs.readFileSync(path.join(installed.cwd, 'package.json'), 'utf8')).name,
      ).toBe('fixture');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await installed.view.release();
    }
  });
});

// smolpm sends metadata and tarball requests through fetch-nodeshim
function serveRegistry(
  url: string,
  registry: Registry,
): Mock<(input: string) => Promise<Response>> {
  const fetch = mock(async (input: string) => {
    if (input.startsWith('https://registry.example/') && input.endsWith('.tgz')) {
      const name = input.slice('https://registry.example/'.length, -'.tgz'.length);
      return new Response(await registry.tarball(await registry.pkg(name, '*')));
    }
    if (!input.startsWith(url + '/')) {
      throw new Error(`Unexpected fetch of ${input}: serve the registry this test expects.`);
    }
    const name = decodeURIComponent(input.slice(url.length + 1));
    const { version, deps, dist } = await registry.pkg(name, '*');
    return Response.json({
      name,
      'dist-tags': { latest: version },
      versions: { [version]: { version, dependencies: deps, dist } },
    });
  });
  mock.module('fetch-nodeshim', () => ({ fetch, default: fetch }));
  return fetch;
}
