import { afterEach, beforeEach, expect, it } from 'bun:test';
import webpack from 'webpack';

import { compile, FixturePackage, runBundle } from '../../utils/__tests__/helpers/fixturePackage';
import makeConfig from '../makeConfig';

let fixture: FixturePackage;

beforeEach(() => {
  fixture = new FixturePackage();
});

afterEach(() => {
  fixture.remove();
});

it('minifies the same code once across platforms', async () => {
  fixture.write('index.js', 'module.exports = function add(left, right) { return left + right; };');
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const ios = await compileFor('ios', minifiedSources);
  const android = await compileFor('android', minifiedSources);

  expect(ios.errors).toBe('');
  expect(ios.bundle).not.toContain('left + right');
  expect(android.bundle).toBe(ios.bundle);
  // Terser creates a new source each time it runs
  expect(android.minified['bundle.js']).toBe(ios.minified['bundle.js']);
});

it('drops the assets of a failed compilation before they reach Terser', async () => {
  fixture.write('index.js', 'module.exports = require("missing-dependency");');
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const web = await compileFor('web', minifiedSources);

  expect(web.errors).toContain("Can't resolve 'missing-dependency'");
  expect(web.minified).toEqual({});
  expect(minifiedSources.size).toBe(0);
});

it('records only scripts that Terser minified', async () => {
  fixture.write('index.js', 'module.exports = 42;');
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const ios = await compileFor('ios', minifiedSources, (config) => {
    config.optimization!.minimize = false;
  });

  expect(ios.errors).toBe('');
  expect(runBundle(ios.bundle!).fixture).toBe(42);
  expect(minifiedSources.size).toBe(0);
});

it('skips a script that a later step removed before Terser finished', async () => {
  fixture.write('index.js', 'module.exports = 42;');
  const minifiedSources = new Map<string, webpack.sources.Source>();
  const ios = await compileFor('ios', minifiedSources, (config) => {
    config.plugins!.push({
      apply(compiler: webpack.Compiler): void {
        compiler.hooks.compilation.tap('RemoveBundle', (compilation) => {
          compilation.hooks.processAssets.tap(
            { name: 'RemoveBundle', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE },
            () => compilation.deleteAsset('bundle.js'),
          );
        });
      },
    });
  });

  expect(ios.errors).toBe('');
  expect(ios.bundle).toBeUndefined();
  expect(minifiedSources.size).toBe(0);
});

async function compileFor(
  platform: string,
  minifiedSources: Map<string, webpack.sources.Source>,
  configure?: (config: webpack.Configuration) => void,
): Promise<{ errors: string; bundle?: string; minified: Record<string, webpack.sources.Source> }> {
  const config = makeConfig({
    root: fixture.root,
    entry: './index.js',
    platform,
    externals: [],
    output: { path: `/${platform}`, filename: 'bundle.js', library: 'fixture' },
    assets: { path: '/ios/assets', publicPath: '/assets' },
    minifiedSources,
  });
  // Capture sources before webpack replaces them with size-only placeholders after emission
  const minified: Record<string, webpack.sources.Source> = {};
  config.plugins!.push({
    apply(compiler: webpack.Compiler): void {
      compiler.hooks.compilation.tap('CaptureMinified', (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: 'CaptureMinified',
            stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1,
          },
          (assets) => {
            Object.assign(minified, assets);
          },
        );
      });
    },
  });
  configure?.(config);
  const { errors, files } = await compile(config);
  return {
    errors: errors.map((error) => error.message).join('\n'),
    bundle: files['bundle.js']?.toString(),
    minified,
  };
}
