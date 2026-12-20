import fs from 'fs';
import uniq from 'lodash/uniq';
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
import { getCoreExternals, getPackageExternals } from './externals';
import type { FirebaseBundle } from './firebase';
import getResolverConfig from './getResolverConfig';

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
  const scriptLoader =
    noxcturnal && !reanimatedPlugin && !expoRouterPlugin
      ? require.resolve('./transformLoader')
      : require.resolve('babel-loader');
  const assetLoader = require.resolve('./assetLoader');

  return {
    context: resolvedPackageRoot,
    mode: 'production',
    entry,
    output: {
      ...output,
      libraryTarget: 'commonjs',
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
          extractComments: false,
          // The compiled bundler cannot load Terser's worker script from disk
          parallel: process.env.SNACKAGER_BUNDLER !== '1',
        }),
      ],
    },
    plugins: [
      ...(platform !== 'web' ? [resolveNativeExports] : []),
      ...(platform !== 'web' && entryRequest ? [new StopOnBuildFailurePlugin(entryRequest)] : []),
      ...(firebase ? [new FirebaseModulesPlugin(firebase.version, firebase.subpath)] : []),
      new RestrictLoadersPlugin([scriptLoader, assetLoader]),
      new RestrictFilesPlugin(root),
      new MinifyOncePlugin(minifiedSources ?? new Map()),
      new webpack.DefinePlugin({
        'process.env': { NODE_ENV: JSON.stringify('production') },
        __DEV__: JSON.stringify(false),
      }),
    ],
    module: {
      rules: [
        {
          test: /\.[cm]?(js|tsx?)$/,
          type: 'javascript/auto',
          parser: {
            requireEnsure: false,
            fullySpecified: false,
          },
        },
        {
          test: /\.[cm]?(js|tsx?)$/,
          use: {
            loader: scriptLoader,
            options: {
              // Reuse a file's Babel output on later platforms, which transform it the same way
              cacheDirectory: babelCacheDirectory,
              cacheCompression: false,
              babelrc: false,
              configFile: false,
              presets: [
                require.resolve('@babel/preset-typescript'),
                [
                  require.resolve('@react-native/babel-preset'),
                  {
                    // Disable the implicit plugin-transform-runtime and add ourselves in the plugins list
                    enableBabelRuntime: false,
                  },
                ],
              ],
              plugins: [
                RewriteImportsPlugin,
                // Allows parsing newer Flow syntax, which is not understood by the built-in Babel flow parser
                require.resolve('babel-plugin-syntax-hermes-parser'),
                require.resolve('@babel/plugin-transform-export-namespace-from'),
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
          use: {
            loader: assetLoader,
            options: { platform, root, packageRoot: resolvedPackageRoot },
          },
        },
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

function resolveNativeExports(compiler: webpack.Compiler): void {
  compiler.hooks.normalModuleFactory.tap('resolveNativeExports', (factory) => {
    factory.hooks.beforeResolve.tap('resolveNativeExports', (data) => {
      // Keep Firestore on the same files as saved bundles so the modular and compat APIs share
      // classes. Firebase 13.5.1 also maps the native pipelines entry to a file without Pipeline.
      if (/^@firebase\/firestore(?:-compat)?(?:\/|$)/.test(data.request)) {
        return;
      }
      // Keep webpack's defaults for dependencies that offer only browser and Node builds
      data.resolveOptions = { ...data.resolveOptions, conditionNames: ['react-native', '...'] };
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
