import fs from 'fs';
import os from 'os';
import path from 'path';
import { createResources, UnsupportedSpecifierError } from 'smolpm';

import { BABEL_RUNTIME_VERSION, removeReadOnlyDir, serveRegistry } from './helpers/mockRegistry';
import config from '../../config';
import installPackage, { defaultUnpackFilter, SMOLPM_UNPACK_DISK_VERSION } from '../installPackage';

let storeDir: string;

beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-installpkg-'));
});

afterEach(async () => {
  await removeReadOnlyDir(storeDir);
});

it('installs the target package directly, skips externals and devDependencies, adds @babel/runtime, and defaults to the shared store', async () => {
  const registry = await serveRegistry({
    'test-pkg': {
      dependencies: { expo: 'latest', mobx: '^6.0.0' },
      devDependencies: { 'expo-cli': 'latest' },
      files: { 'index.js': 'module.exports = require("mobx");' },
    },
    mobx: {
      version: '6.0.0',
      files: { 'index.js': 'module.exports = { mobx: true };' },
    },
  });

  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed = await installPackage(
      { name: 'test-pkg', version: '1.0.0', dependencies: { expo: 'latest', mobx: '^6.0.0' } },
      { registryUrl: registry.url },
    );

    expect(installed.storeDir).toBe(path.join(config.tmpdir, '.smolpm-store'));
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
    for (const skipped of ['expo', 'expo-cli']) {
      expect(() =>
        fs.readFileSync(
          path.join(installed!.mountRoot, 'node_modules', skipped, 'package.json'),
          'utf8',
        ),
      ).toThrow(/ENOENT/);
    }

    await installed.view.release();
    expect(() => fs.readFileSync(path.join(installed!.cwd, 'index.js'), 'utf8')).toThrow(/ENOENT/);
  } finally {
    await installed?.view.release();
    await registry.close();
  }
});

it('filters prebuilds, native bundles, native files, tarballs, docs, and maps on target and dependency packages', async () => {
  expect(SMOLPM_UNPACK_DISK_VERSION).toBe('snackager-filter-v3');

  const dropped: Record<string, string> = {
    'README.md': '# doc',
    'dist/index.js.map': '{"version":3}',
    'tsconfig.tsbuildinfo': '{}',
    'prebuilds/linux-x64/native.node': 'elf',
    'prebuilds/linux-x64/meta.json': '{}',
    'local-maven-repo/pkg.jar': 'jar',
    'ios/Frameworks/Lib.xcframework/Info.plist': '<plist/>',
    'ios/Frameworks/Lib.xcframework/ios-arm64/Lib': 'macho',
    'Foo.framework/Foo': 'macho',
    'Foo.dSYM/Contents/Info.plist': '<plist/>',
    'ios/App.xcodeproj/project.pbxproj': 'pbx',
    'artifacts/prebuilt.tgz': 'tgz',
    'artifacts/prebuilt.tar.gz': 'targz',
    'artifacts/prebuilt.zip': 'zip',
    'ios/NativeModule.swift': 'swift',
    'ios/Mod.podspec': 'Pod::Spec.new',
    'android/build.gradle': 'plugins {}',
    'android/src/main/java/Mod.java': 'class Mod {}',
    'android/libs/native.aar': 'aar',
    'cpp/native.cpp': 'int main() {}',
    'lib/foo.so': 'elf',
  };
  const kept: Record<string, string> = {
    'src/runtime.ts': 'export const x: number = 1;',
    'dist/index.d.ts': 'export const ok: boolean;',
    'lib/core.wasm': 'wasm',
    'assets/icon@2x.png': 'png',
    'ios/bridge.js': 'export const iosBridge = true;',
    'android/config.json': '{}',
    'esm/history.js': 'export const createHistory = () => {};',
    'test/helper.js': 'export const helper = true;',
    'examples/preset.js': 'export const preset = {};',
    'src/foo.spec.ts': 'export const specHelper = 1;',
    'assets/shader.glsl': 'void main() {}',
  };

  for (const relPath of Object.keys(dropped)) expect(defaultUnpackFilter(relPath)).toBe(false);
  for (const relPath of Object.keys(kept)) expect(defaultUnpackFilter(relPath)).toBe(true);

  const files = { ...dropped, ...kept };
  const registry = await serveRegistry({
    'test-pkg': { dependencies: { mobx: '6.0.0' }, files },
    mobx: { version: '6.0.0', files },
  });

  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed = await installPackage(
      { name: 'test-pkg', version: '1.0.0', dependencies: { mobx: '6.0.0' } },
      { registryUrl: registry.url, storeDir },
    );
    for (const pkgDir of [installed.cwd, path.join(installed.mountRoot, 'node_modules/mobx')]) {
      for (const [relPath, contents] of Object.entries(kept)) {
        expect(fs.readFileSync(path.join(pkgDir, relPath), 'utf8')).toBe(contents);
      }
      for (const relPath of Object.keys(dropped)) {
        expect(() => fs.readFileSync(path.join(pkgDir, relPath), 'utf8')).toThrow(/ENOENT/);
      }
    }
  } finally {
    await installed?.view.release();
    await registry.close();
  }
});

it('rejects hostile transitive git/file/workspace specifiers via smolpm', async () => {
  const registry = await serveRegistry({
    helper: { dependencies: { evil: 'git+https://example.com/x.git' } },
  });
  try {
    await expect(
      installPackage({ name: 'helper', version: '1.0.0' }, { registryUrl: registry.url, storeDir }),
    ).rejects.toThrow(UnsupportedSpecifierError);
  } finally {
    await registry.close();
  }
});

it('installs external target packages directly while skipping their external dependencies', async () => {
  const registry = await serveRegistry({
    'react-native-web': {
      version: '0.19.0',
      dependencies: { react: '^18.0.0' },
      files: { 'index.js': 'module.exports = "rnw";' },
    },
  });

  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed = await installPackage(
      { name: 'react-native-web', version: '0.19.0', dependencies: { react: '^18.0.0' } },
      { registryUrl: registry.url, storeDir },
    );
    expect(fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toBe(
      'module.exports = "rnw";',
    );
    expect(() =>
      fs.readFileSync(path.join(installed!.mountRoot, 'node_modules/react/package.json'), 'utf8'),
    ).toThrow(/ENOENT/);
  } finally {
    await installed?.view.release();
    await registry.close();
  }
});

it('spills across views into a shared store while keeping both mounts readable', async () => {
  const registry = await serveRegistry({
    'pkg-one': { files: { 'index.js': '1' } },
    'pkg-two': { files: { 'index.js': 'x'.repeat(60) } },
  });
  const resources = createResources({ maxBytes: 100 });
  let installed1: Awaited<ReturnType<typeof installPackage>> | undefined;
  let installed2: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed1 = await installPackage(
      { name: 'pkg-one', version: '1.0.0' },
      { registryUrl: registry.url, resources, storeDir },
    );
    installed2 = await installPackage(
      { name: 'pkg-two', version: '1.0.0' },
      { registryUrl: registry.url, resources, storeDir },
    );

    expect(fs.readdirSync(storeDir).length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(installed1.cwd, 'index.js'), 'utf8')).toBe('1');
    expect(fs.readFileSync(path.join(installed2.cwd, 'index.js'), 'utf8')).toBe('x'.repeat(60));
  } finally {
    await installed1?.view.release();
    await installed2?.view.release();
    await registry.close();
  }
});

it('never executes .yarnrc plugins or lifecycle scripts during installPackage', async () => {
  const pkgStoreDir = path.join(storeDir, 'store');
  const marker = path.join(storeDir, 'executed');
  const writeMarker = (source: string) =>
    `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(source)})"`;
  const registry = await serveRegistry({
    fixture: {
      scripts: {
        preinstall: writeMarker('script'),
        postinstall: writeMarker('script'),
        prepare: writeMarker('script'),
      },
      files: {
        '.yarnrc': 'yarn-path "./package-manager.js"\n',
        'package-manager.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yarnrc');`,
      },
    },
  });

  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed = await installPackage(
      { name: 'fixture', version: '1.0.0' },
      { registryUrl: registry.url, storeDir: pkgStoreDir },
    );

    expect(JSON.parse(fs.readFileSync(path.join(installed.cwd, 'package.json'), 'utf8')).name).toBe(
      'fixture',
    );
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    await installed?.view.release();
    await registry.close();
  }
});
