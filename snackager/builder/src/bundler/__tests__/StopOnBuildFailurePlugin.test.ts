import { afterEach, beforeEach, expect, it } from 'bun:test';
import path from 'path';
import { NormalModule } from 'webpack';

import { compile, FixturePackage } from '../../utils/__tests__/helpers/fixturePackage';
import { ModuleCompileError } from '../StopOnBuildFailurePlugin';
import makeConfig from '../makeConfig';

let fixture: FixturePackage;

beforeEach(() => {
  fixture = new FixturePackage();
});

afterEach(() => {
  fixture.remove();
});

it.each([
  {
    reach: 'in another installed package',
    packageRoot: 'node_modules/fixture',
    files: (): Record<string, string> => ({
      'node_modules/fixture/index.js': 'module.exports = require("dependency");',
      'node_modules/dependency/index.js': 'module.exports = ;',
    }),
  },
  {
    reach: 'through an absolute import',
    files: (root: string): Record<string, string> => ({
      'index.js': `module.exports = require(${JSON.stringify(path.join(root, 'broken'))});`,
      'broken.ios.js': 'module.exports = ;',
    }),
  },
  {
    reach: 'through require.context',
    files: (): Record<string, string> => ({
      'index.js': 'module.exports = require.context("./context", false, /\\.js$/);',
      'context/broken.js': 'module.exports = ;',
    }),
  },
])('keeps building after a module $reach fails', async ({ packageRoot = '', files }) => {
  fixture.writeManifest({}, path.join(packageRoot, 'package.json'));
  for (const [name, contents] of Object.entries(files(fixture.root))) {
    fixture.write(name, contents);
  }
  const { errors } = await compileForIos(path.join(fixture.root, packageRoot));
  expect(errors.map((error) => error.message)).toEqual([
    expect.stringContaining('Module build failed'),
  ]);
});

it('stops after the entry fails in a package whose manifest is null', async () => {
  fixture.write('package.json', 'null');
  fixture.write('index.js', 'module.exports = ;');
  const result = compileForIos(fixture.root);
  await expect(result).rejects.toBeInstanceOf(ModuleCompileError);
  await expect(result).rejects.toThrow('index.js');
});

it.each(['issuer context', 'resolve data'])(
  'keeps the module error available for retries without %s',
  async (field) => {
    fixture.writeManifest();
    fixture.write('index.js', 'module.exports = require("./broken");');
    fixture.write('broken.js', 'module.exports = ;');
    const { errors } = await compileForIos(fixture.root, (compiler) => {
      compiler.hooks.done.tap(
        { name: 'OmitModuleMetadata', before: 'StopOnBuildFailurePlugin' },
        ({ compilation }) => {
          const module = compilation.errors[0].module;
          if (!(module instanceof NormalModule)) {
            throw new Error('Expected a webpack module build error for broken.js.');
          }
          if (field === 'issuer context') {
            compilation.moduleGraph.getIssuer(module)!.context = null;
          } else {
            delete module.resourceResolveData;
          }
        },
      );
    });
    expect(errors.map((error) => error.moduleName)).toEqual(['./broken.js']);
  },
);

function compileForIos(
  packageRoot: string,
  prepare?: Parameters<typeof compile>[1],
): ReturnType<typeof compile> {
  return compile(
    makeConfig({
      root: fixture.root,
      packageRoot,
      entry: './index.js',
      entryRequest: 'index',
      platform: 'ios',
      externals: [],
      output: { path: '/ios', filename: 'bundle.js', library: 'fixture' },
      assets: { path: '/ios/assets', publicPath: '/assets' },
    }),
    prepare,
  );
}
