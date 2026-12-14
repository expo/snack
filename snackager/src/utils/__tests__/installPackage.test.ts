import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createResources, UnsupportedSpecifierError } from 'smolpm';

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
  ];
  const dropped = [
    'README.md',
    'dist/index.js.map',
    'tsconfig.tsbuildinfo',
    'prebuilds/linux-x64/native.node',
    'prebuilds/linux-x64/meta.json',
    'local-maven-repo/pkg.jar',
    'ios/Frameworks/Lib.xcframework/Info.plist',
    'ios/Frameworks/Lib.xcframework/ios-arm64/Lib',
    'Foo.framework/Foo',
    'Foo.dSYM/Contents/Info.plist',
    'ios/App.xcodeproj/project.pbxproj',
    'artifacts/prebuilt.tgz',
    'artifacts/prebuilt.tar.gz',
    'artifacts/prebuilt.zip',
    'ios/NativeModule.swift',
    'ios/Mod.podspec',
    'android/build.gradle',
    'android/src/main/java/Mod.java',
    'android/libs/native.aar',
    'cpp/native.cpp',
    'lib/foo.so',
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
    mock.module('../../builder/settings', () => ({ tmpdir: storeDir }));
    const registry = mockRegistry({
      'test-pkg': {
        dependencies: { expo: 'latest', mobx: '^6.0.0' },
        devDependencies: { 'expo-cli': 'latest' },
        files: { 'index.js': 'module.exports = require("mobx");', 'README.md': 'docs' },
      },
      mobx: {
        version: '6.0.0',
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
      for (const skipped of ['expo', 'expo-cli']) {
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
