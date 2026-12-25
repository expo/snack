import { expect, it, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as smolpm from 'smolpm';
import {
  InvalidPackageNameError,
  PackageNotFoundError,
  RegistryError,
  TarLimitError,
  UnsafeTarEntryError,
  VersionNotFoundError,
  type Registry,
} from 'smolpm';

import { runBundle } from './helpers/fixturePackage';
import { BABEL_RUNTIME_VERSION, mockRegistry } from './helpers/mockRegistry';
import { UnbundleablePackageError } from '../../../../shared/errors';
import installDependencies from '../installDependencies';
import installPackage from '../installPackage';
import packageBundle from '../packageBundle';

it('installs newly discovered peer or subpath dependencies into the smolpm view', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    const registry = mockRegistry({
      fixture: { files: { 'index.js': 'module.exports = "fixture";' } },
      '@scope/peer': { files: { 'index.js': 'module.exports = "peer";' } },
      unversioned: { version: '2.0.0', files: { 'index.js': 'module.exports = "unversioned";' } },
    });

    installed = await installPackage({ name: 'fixture', version: '1.0.0' }, { registry, storeDir });
    const prevMountRoot = installed.mountRoot;

    const view = await installDependencies({ name: 'fixture', version: '1.0.0' }, installed, {
      '@scope/peer': '1.0.0',
      unversioned: null,
    });

    expect(view).toBe(installed.view);
    expect(installed.deps).toMatchObject({ '@scope/peer': '1.0.0', unversioned: '*' });
    expect(installed.mountRoot.startsWith('/__smolpm__/')).toBe(true);
    expect(installed.mountRoot).not.toBe(prevMountRoot);
    expect(installed.cwd).toBe(path.posix.join(installed.mountRoot, 'node_modules/fixture'));
    expect(() =>
      fs.readFileSync(path.join(prevMountRoot, 'node_modules/fixture/package.json'), 'utf8'),
    ).toThrow(/ENOENT/);
    expect(fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toBe(
      'module.exports = "fixture";',
    );
    expect(
      fs.readFileSync(path.join(installed.mountRoot, 'node_modules/@scope/peer/index.js'), 'utf8'),
    ).toBe('module.exports = "peer";');
    expect(
      fs.readFileSync(path.join(installed.mountRoot, 'node_modules/unversioned/index.js'), 'utf8'),
    ).toBe('module.exports = "unversioned";');
  } finally {
    await installed?.view.release();
    await fs.promises.rm(storeDir, { recursive: true, force: true });
  }
});

it.each([
  { helper: 'slicedToArrayLoose', injected: true },
  { helper: 'esm/iterableToArrayLimitLoose', injected: true },
  { helper: 'AsyncGenerator', injected: true },
  { helper: 'AsyncGenerator', injected: false },
])(
  'only retries a missing $helper for an injected Babel runtime (injected: $injected)',
  async ({ helper, injected }) => {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
    const pkg = {
      name: 'fixture',
      version: '1.0.0',
      dependencies: injected ? undefined : { '@babel/runtime': BABEL_RUNTIME_VERSION },
    };
    const current = mockRegistry({
      fixture: {
        dependencies: pkg.dependencies,
        files: {
          'index.js': `module.exports = require('@babel/runtime/helpers/${helper}');`,
        },
      },
      '@babel/runtime': {
        version: BABEL_RUNTIME_VERSION,
        files: {
          'package.json': JSON.stringify({
            name: '@babel/runtime',
            version: BABEL_RUNTIME_VERSION,
            exports: { './package.json': './package.json' },
          }),
        },
      },
    });
    const legacy = mockRegistry({
      '@babel/runtime': {
        version: '7.24.6',
        files: {
          [`helpers/${helper.replace(/^esm\//, '')}.js`]: 'module.exports = 42;',
        },
      },
    });
    const registry: Registry = {
      pkg: (name, spec) => (spec === '7.24.6' ? legacy : current).pkg(name, spec),
      tarball: (entry) => (entry.version === '7.24.6' ? legacy : current).tarball(entry),
    };
    let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
    try {
      installed = await installPackage(pkg, { registry, storeDir });
      const result = packageBundle({
        pkg,
        installed,
        noxcturnal: true,
        platforms: ['ios', 'web'],
        base: 'https://example.com/fixture',
        externalDependencies: {},
      });
      if (!injected) {
        await expect(result).rejects.toThrow('is not exported');
        expect(installed.deps).not.toHaveProperty('@babel/runtime');
        return;
      }
      const files = await result;
      expect(installed.deps['@babel/runtime']).toBe('7.24.6');
      for (const platform of ['ios', 'web']) {
        expect(runBundle(files[platform]['bundle.js']).fixture).toBe(42);
      }
    } finally {
      await installed?.view.release();
      await fs.promises.rm(storeDir, { recursive: true, force: true });
    }
  },
);

it('needs an install session to add dependencies', async () => {
  await expect(
    installDependencies({ name: 'fixture', version: '1.0.0' }, undefined, { peer: '1.0.0' }),
  ).rejects.toThrow('Cannot install dependencies for "fixture@1.0.0" without a session.');
});

it('releases the installed files when mounting the view fails', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
  const resources = smolpm.createResources();
  const registry = mockRegistry({ fixture: { files: { 'index.js': 'module.exports = 42;' } } });
  const error = new Error('Cannot mount the test view');
  spyOn(smolpm, 'mountView').mockImplementationOnce(() => {
    expect(resources.bytes).toBeGreaterThan(0);
    throw error;
  });
  try {
    await expect(
      installPackage({ name: 'fixture', version: '1.0.0' }, { resources, registry, storeDir }),
    ).rejects.toBe(error);
    expect(resources.bytes).toBe(0);
  } finally {
    await fs.promises.rm(storeDir, { recursive: true, force: true });
  }
});

it.each([undefined, '.'])('recovers the native entry (subpath %p)', async (deep) => {
  const pkg = { name: 'fixture', version: '1.0.0' };
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
  const registry = mockRegistry({
    fixture: {
      files: {
        'package.json': JSON.stringify({ ...pkg, 'react-native': '../peer/native.js' }),
        'index.ios.js': 'module.exports = ;',
        'index.android.js': 'module.exports = require("peer");',
      },
    },
    peer: { files: { 'native.js': 'module.exports = "installed native entry";' } },
  });
  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    installed = await installPackage(pkg, { registry, storeDir });
    const files = await packageBundle({
      pkg,
      deep,
      installed,
      base: 'https://example.com/fixture',
      platforms: ['ios', 'android'],
      externalDependencies: {},
    });
    for (const platform of ['ios', 'android']) {
      expect(files[platform]['bundle.js'].toString()).toContain('installed native entry');
    }
  } finally {
    await installed?.view.release();
    await fs.promises.rm(storeDir, { recursive: true, force: true });
  }
});

it.each([
  {
    failure: 'an unsafe tar entry',
    registry: () => mockRegistry({ fixture: { files: { '../escape.js': '' } } }),
    cause: UnsafeTarEntryError,
  },
  {
    failure: 'a tarball over a limit',
    registry: () => failingRegistry(new TarLimitError('Tar entry count exceeds limit of 100000')),
    cause: TarLimitError,
  },
  {
    failure: 'an invalid package name',
    registry: () => failingRegistry(new InvalidPackageNameError('Fixture')),
    cause: InvalidPackageNameError,
  },
])('fails the build for a day on $failure', async ({ registry, cause }) => {
  const failure = await install(registry()).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UnbundleablePackageError);
  expect((failure as UnbundleablePackageError).retryable).toBe(false);
  expect((failure as Error).cause).toBeInstanceOf(cause);
  expect((failure as Error).message).toBe(((failure as Error).cause as Error).message);
});

it.each([
  new PackageNotFoundError('worker_threads'),
  new VersionNotFoundError('fixture', '^2.0.0'),
  new RegistryError('HTTP 503 fetching https://registry.example/fixture', 503),
  new Error('Unexpected tar root in entry: node v24.19/'),
])('leaves %p to be retried', async (error) => {
  await expect(install(failingRegistry(error))).rejects.toBe(error);
});

function failingRegistry(error: Error): Registry {
  const registry = mockRegistry({ fixture: {} });
  return {
    ...registry,
    async pkg(name, spec) {
      if (name === 'fixture') {
        throw error;
      }
      return registry.pkg(name, spec);
    },
  };
}

async function install(registry: Registry): Promise<void> {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
  try {
    const installed = await installPackage(
      { name: 'fixture', version: '1.0.0' },
      { registry, storeDir },
    );
    await installed.view.release();
  } finally {
    await fs.promises.rm(storeDir, { recursive: true, force: true });
  }
}
