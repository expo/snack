import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'fs';
import MemoryFS from 'memory-fs';
import os from 'os';
import path from 'path';
import webpack from 'webpack';

import makeConfig from '../makeConfig';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-minify-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('minifies the same code once across platforms', async () => {
  fs.writeFileSync(
    path.join(root, 'index.js'),
    'module.exports = function add(left, right) { return left + right; };',
  );
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const ios = await compile('ios', minifiedSources);
  const android = await compile('android', minifiedSources);

  expect(ios.errors).toBe('');
  expect(ios.bundle).not.toContain('left + right');
  expect(android.bundle).toBe(ios.bundle);
  // Terser creates a new source each time it runs
  expect(android.minified['bundle.js']).toBe(ios.minified['bundle.js']);
});

it('drops the assets of a failed compilation before they reach Terser', async () => {
  fs.writeFileSync(path.join(root, 'index.js'), 'module.exports = require("missing-dependency");');
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const web = await compile('web', minifiedSources);

  expect(web.errors).toContain("Can't resolve 'missing-dependency'");
  expect(web.minified).toEqual({});
  expect(minifiedSources.size).toBe(0);
});

// Compile the fixture for a platform. Returns its errors, its bundle, and the assets as Terser
// left them, before webpack emits them and drops their sources.
async function compile(
  platform: string,
  minifiedSources: Map<string, webpack.sources.Source>,
): Promise<{ errors: string; bundle?: string; minified: Record<string, webpack.sources.Source> }> {
  const config = makeConfig({
    root,
    entry: './index.js',
    platform,
    externals: [],
    output: { path: `/${platform}`, filename: 'bundle.js', library: 'fixture' },
    minifiedSources,
  });
  const minified: Record<string, webpack.sources.Source> = {};
  config.plugins!.push({
    apply(compiler: webpack.Compiler) {
      compiler.hooks.compilation.tap('CaptureMinified', (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: 'CaptureMinified',
            stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1,
          },
          (assets) => {
            for (const [name, source] of Object.entries(assets)) {
              minified[name] = source;
            }
          },
        );
      });
    },
  });
  const compiler = webpack(config);
  const output = new MemoryFS();
  compiler.outputFileSystem = output as any;
  try {
    const stats = await new Promise<webpack.Stats>((resolve, reject) => {
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats!)));
    });
    const errors = stats.compilation.errors.map((error) => error.message).join('\n');
    return {
      errors,
      bundle: errors ? undefined : output.readFileSync(`/${platform}/bundle.js`, 'utf8'),
      minified,
    };
  } finally {
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
}
