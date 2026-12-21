import fs from 'fs';
import MemoryFS from 'memory-fs';
import vm from 'node:vm';
import os from 'os';
import path from 'path';
import webpack from 'webpack';

import type packageBundle from '../../packageBundle';

type BundleOptions = Parameters<typeof packageBundle>[0];

// A package directory on disk that a test fills and bundles. The root has its symlinks resolved, as
// webpack reports resolved paths and macOS keeps temporary folders behind a symlink.
export class FixturePackage {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-fixture-')));

  write(name: string, contents: string | Buffer): void {
    const filename = path.join(this.root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, contents);
  }

  writeManifest(values: Record<string, unknown> = {}, name = 'package.json'): void {
    this.write(
      name,
      JSON.stringify({ name: 'fixture', version: '1.0.0', main: 'index.js', ...values }),
    );
  }

  bundleOptions(options: Partial<BundleOptions> = {}): BundleOptions {
    return {
      pkg: { name: 'fixture', version: '1.0.0' },
      cwd: this.root,
      base: 'https://cdn.example/fixture',
      externalDependencies: {},
      platforms: ['web'],
      ...options,
    };
  }

  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

type CompileResult = {
  errors: webpack.StatsError[];
  files: Record<string, Buffer>;
};

export async function compile(
  config: webpack.Configuration,
  prepare?: (compiler: webpack.Compiler) => void,
): Promise<CompileResult> {
  const compiler = webpack(config);
  compiler.outputFileSystem = new MemoryFS() as any;
  const files: Record<string, Buffer> = {};
  compiler.hooks.assetEmitted.tap('FixturePackage', (name, { content }) => {
    files[name] = content;
  });
  try {
    prepare?.(compiler);
    const stats = await new Promise<webpack.Stats>((resolve, reject) => {
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats!)));
    });
    return { errors: stats.toJson({ all: false, errors: true }).errors!, files };
  } finally {
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
}

// Runs a bundle as the Snack runtime does, with CommonJS module and exports objects, and returns its
// exports. `modules` answers the bundle's external requires.
export function runBundle(
  code: Buffer | string,
  modules: Record<string, unknown> = {},
): Record<string, any> {
  const module = { exports: {} };
  const require = (name: string): unknown => {
    if (!Object.hasOwn(modules, name)) {
      throw new Error(`The bundle required "${name}", which the test does not provide.`);
    }
    return modules[name];
  };
  vm.runInThisContext('(function (module, exports, require) {' + code.toString() + '\n})')(
    module,
    module.exports,
    require,
  );
  return module.exports;
}
