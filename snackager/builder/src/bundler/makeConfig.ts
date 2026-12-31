import type { TransformOptions } from '@babel/core';
import fs from 'fs';
import uniq from 'lodash/uniq';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import snackRequireContext = require('snack-require-context/snackager');
import TerserPlugin from 'terser-webpack-plugin';
import webpack from 'webpack';

import FirebaseModulesPlugin from './FirebaseModulesPlugin';
import MinifyOncePlugin from './MinifyOncePlugin';
import RestrictFilesPlugin from './RestrictFilesPlugin';
import RestrictLoadersPlugin from './RestrictLoadersPlugin';
import RewriteImportsPlugin from './RewriteImportsPlugin';
import StopOnBuildFailurePlugin from './StopOnBuildFailurePlugin';
import { getCoreExternals, getPackageExternals } from '../../../shared/externals';
import type { FirebaseBundle } from '../../../shared/firebase';
import getResolverConfig, { useNativeExports } from './getResolverConfig';

type Options = {
  root: string;
  packageRoot?: string;
  entry: string;
  output: {
    path: string;
    filename: string;
    library: string;
    // TODO: check if other properties are required
    publicPath?: string; // from ./utils/packageBundle
  };
  // Folder for the assets and the URL that serves it, which a build's platforms share
  assets: { path: string; publicPath: string };
  externals: string[];
  firebase?: FirebaseBundle;
  platform: string;
  // The subpath or preferred manifest entry before resolution tries any fallback
  entryRequest?: string;
  reanimatedPlugin?: boolean;
  expoRouterPlugin?: boolean;
  noxcturnal?: boolean;
  // Folder in which a build's platforms and attempts share Babel's output
  babelCacheDirectory?: string;
  // Minified scripts that a build's platforms and attempts share, keyed by the SHA-256 of their code
  // before minification
  minifiedSources?: Map<string, webpack.sources.Source>;
};

export default ({
  root,
  packageRoot,
  entry,
  output,
  assets,
  externals,
  firebase,
  platform,
  entryRequest,
  reanimatedPlugin,
  expoRouterPlugin,
  noxcturnal,
  babelCacheDirectory,
  minifiedSources,
}: Options): webpack.Configuration => {
  root = fs.realpathSync(root);
  const resolvedPackageRoot = packageRoot ? fs.realpathSync(packageRoot) : root;
  // These plugins need the original AST before any other transform runs
  const useNoxcturnal = noxcturnal && !reanimatedPlugin && !expoRouterPlugin;
  const scriptLoader = useNoxcturnal
    ? require.resolve('./transformLoader')
    : require.resolve('babel-loader');
  const assetLoader = require.resolve('./assetLoader');
  // Let webpack publish the file of a `new URL('./file', import.meta.url)` unchanged
  const notByUrl = { not: ['url'] };

  return {
    context: resolvedPackageRoot,
    // Keep platform selection out of the Babel options so fallbacks share a cache entry.
    loader: { snackagerPlatform: platform, snackagerRoot: root },
    mode: 'production',
    entry,
    output: {
      ...output,
      libraryTarget: 'commonjs',
      // Leave out webpack's loader for other chunks. It needs a DOM, and in a bundle that refers to a
      // file by its URL it reads `document` at startup, which stops the bundle on native platforms.
      chunkLoading: false,
    },
    optimization: {
      moduleIds: 'size',
      // Any entry can be the first to load a shared file, so each must retain its complete exports
      ...(firebase && { usedExports: false, concatenateModules: false, mangleExports: false }),
      emitOnErrors: false,
      minimize: true,
      // Explicitly configure the Terser plugin to not generate "bundle.js.LICENSE.txt" files
      // https://stackoverflow.com/questions/64818489/webpack-omit-creation-of-license-txt-files
      minimizer: [
        new TerserPlugin({
          // Leave out scripts that a package refers to by URL, which are published as they are
          include: /bundle\.js$/,
          extractComments: false,
          // The compiled bundler cannot load Terser's worker script from disk
          parallel: process.env.SNACKAGER_BUNDLER !== '1',
        }),
      ],
    },
    plugins: [
      platform === 'web' ? ignoreNodeBuiltins : resolveNativeExports,
      ...(platform !== 'web' && entryRequest ? [new StopOnBuildFailurePlugin(entryRequest)] : []),
      ...(firebase ? [new FirebaseModulesPlugin(firebase.version, firebase.subpath)] : []),
      new RestrictLoadersPlugin([scriptLoader, assetLoader]),
      new RestrictFilesPlugin(root),
      new MinifyOncePlugin(minifiedSources ?? new Map()),
      // Put the code of every import() in bundle.js, where it still runs only when imported
      new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 }),
      new webpack.DefinePlugin({
        'process.env': { NODE_ENV: JSON.stringify('production') },
        __DEV__: JSON.stringify(false),
      }),
    ],
    experiments: { layers: true },
    module: {
      rules: [
        {
          test: /\.[cm]?(jsx?|tsx?)$/,
          dependency: notByUrl,
          type: 'javascript/auto',
          parser: {
            requireEnsure: false,
            fullySpecified: false,
          },
        },
        {
          test: /\.[cm]?(jsx?|tsx?)$/,
          dependency: notByUrl,
          use: {
            loader: scriptLoader,
            options: {
              // Reuse a file's Babel output on later platforms, which transform it the same way
              cacheDirectory: babelCacheDirectory,
              cacheCompression: false,
              babelrc: false,
              configFile: false,
              wrapPluginVisitorMethod: skipExportGetterNames,
              presets: [
                require.resolve('@babel/preset-typescript'),
                [
                  require.resolve('@react-native/babel-preset'),
                  {
                    // Disable the implicit plugin-transform-runtime and add ourselves in the plugins list
                    enableBabelRuntime: false,
                    // Use the newer codegen in the plugins list, which understands `CodegenTypes.Float`
                    disableStaticViewConfigsCodegen: true,
                  },
                ],
              ],
              plugins: [
                RewriteImportsPlugin,
                // Allows parsing newer Flow syntax, which is not understood by the built-in Babel flow parser
                require.resolve('babel-plugin-syntax-hermes-parser'),
                require.resolve('@babel/plugin-transform-class-static-block'),
                require.resolve('@babel/plugin-transform-export-namespace-from'),
                // Keep this below 0.85. Later versions generate code that needs `colorAttribute` from the
                // React Native version that the package asks for, and versions before 0.85 lack it.
                require.resolve('@react-native/babel-plugin-codegen'),
                [
                  require.resolve('@babel/plugin-transform-runtime'),
                  {
                    helpers: true,
                    regenerator: true,
                    version: require('@babel/runtime/package.json').version,
                  },
                ],
                ...(reanimatedPlugin ? [resolveReanimatedPlugin()] : []),
                ...(expoRouterPlugin
                  ? [snackRequireContext.snackRequireContextVirtualModuleBabelPlugin]
                  : []),
              ],
            },
          },
        },
        {
          test: /\.(bmp|gif|jpg|jpeg|png|svg|mp4|ttf|otf)$/,
          dependency: notByUrl,
          use: {
            loader: assetLoader,
            options: {
              platform,
              root,
              packageRoot: resolvedPackageRoot,
              outputPath: path.relative(output.path, assets.path),
              publicPath: assets.publicPath,
            },
          },
        },
        // Without a loader, as with JSON, webpack takes an imported file and the same file referred to
        // by URL for one module. The layer keeps them apart.
        { dependency: 'url', layer: 'url' },
      ],
    },
    externals: [
      ...(firebase ? [firebase.externals] : []),
      ...uniq([...externals, ...getCoreExternals(), ...getPackageExternals()]),
      (data, callback) => {
        const request = data.request ?? '';
        // Mark the Expo Router entry point as external
        if (expoRouterPlugin && request.startsWith('module://app')) {
          return callback(undefined, 'commonjs ' + request);
        }

        // Mark imports such as react-native-gesture-handler/DrawerLayout to be external
        // Otherwise it will pull in the whole library
        if (/^react-native-gesture-handler\/[^/]+$/.test(request)) {
          return callback(undefined, 'commonjs ' + request);
        }

        // Mark both the `react-native-vector-icons` _and_ `@expo/vector-icons` as external, including any nested require
        // This allows us to mark `react-native-vector-icons/MaterialCommunityIcons` as external
        // Both these libraries have special hardcoded handling in the Snack runtime (in modules)
        if (/react-native-vector-icons(\/.*)?/.test(request)) {
          return callback(undefined, 'commonjs ' + request);
        }
        if (/@expo\/vector-icons(\/.*)?/.test(request)) {
          return callback(undefined, 'commonjs ' + request);
        }

        callback();
      },
    ],
    resolve: getResolverConfig(platform),
  };
};

// Naming the arrow in `{ x: () => x }` would shadow x. Babel renames the outer binding
// across its entire scope for each such getter, making generated export tables quadratic.
const skipExportGetterNames: NonNullable<TransformOptions['wrapPluginVisitorMethod']> = (
  plugin,
  _phase,
  visit,
) => {
  if (plugin !== 'transform-function-name') {
    return visit;
  }
  return (path, state): void => {
    const { node } = path;
    if (
      node.type === 'ObjectProperty' &&
      !node.computed &&
      node.key.type === 'Identifier' &&
      node.value.type === 'ArrowFunctionExpression' &&
      node.value.params.length === 0 &&
      node.value.body.type === 'Identifier' &&
      node.key.name === node.value.body.name
    ) {
      return;
    }
    visit(path, state);
  };
};

function resolveNativeExports(compiler: webpack.Compiler): void {
  compiler.hooks.normalModuleFactory.tap('resolveNativeExports', (factory) => {
    factory.hooks.beforeResolve.tap('resolveNativeExports', (data) => {
      if (useNativeExports(data.request)) {
        // Keep webpack's defaults for dependencies that offer only browser and Node builds
        data.resolveOptions = { ...data.resolveOptions, conditionNames: ['react-native', '...'] };
      }
    });
  });
}

// Exclude Bun's extra modules and built-ins that require the node: prefix
export const bareNodeBuiltins = new Set(
  builtinModules.filter((name) => !name.includes(':') && !['bun', 'undici', 'ws'].includes(name)),
);

// Bun 1.5 lists only node:sqlite among the prefix-only built-ins
const nodeBuiltins = new Set([
  ...Array.from(bareNodeBuiltins, (name) => `node:${name}`),
  'node:sea',
  'node:sqlite',
  'node:test',
  'node:test/reporters',
]);

// Tap resolve after webpack checks externals. Requests with a scheme skip resolve.alias,
// so return the module webpack would create for an alias to false.
function ignoreNodeBuiltins(compiler: webpack.Compiler): void {
  compiler.hooks.normalModuleFactory.tap('ignoreNodeBuiltins', (factory) => {
    factory.hooks.resolve.tap('ignoreNodeBuiltins', ({ request, dependencies, context }) => {
      const dependency = dependencies[0];
      if (nodeBuiltins.has(request) && !['url', 'worker'].includes(dependency.category)) {
        return dependency.createIgnoredModule(context);
      }
      return undefined;
    });
  });
}

function resolveReanimatedPlugin() {
  try {
    return require.resolve('react-native-worklets/plugin');
  } catch {
    return require.resolve('react-native-reanimated/plugin');
  }
}
