import fs from 'fs';
import uniq from 'lodash/uniq';
import process from 'node:process';
import snackRequireContext = require('snack-require-context/snackager');
import TerserPlugin from 'terser-webpack-plugin';
import webpack from 'webpack';

import RestrictFilesPlugin from './RestrictFilesPlugin';
import RestrictLoadersPlugin from './RestrictLoadersPlugin';
import RewriteImportsPlugin from './RewriteImportsPlugin';
import { getCoreExternals, getPackageExternals } from './externals';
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
  platform: string;
  reanimatedPlugin?: boolean;
  expoRouterPlugin?: boolean;
};

export default ({
  root,
  packageRoot,
  entry,
  output,
  externals,
  platform,
  reanimatedPlugin,
  expoRouterPlugin,
}: Options): webpack.Configuration => {
  root = fs.realpathSync(root);
  const resolvedPackageRoot = packageRoot ? fs.realpathSync(packageRoot) : root;
  const scriptLoader = require.resolve('babel-loader');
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
      emitOnErrors: false,
      minimize: true,
      // Explicitly configure the Terser plugin to not generate "bundle.js.LICENSE.txt" files
      // https://stackoverflow.com/questions/64818489/webpack-omit-creation-of-license-txt-files
      minimizer: [
        new TerserPlugin({
          extractComments: false,
          // The compiled worker cannot load Terser's worker script from disk
          parallel: process.env.SNACKAGER_WORKER !== '1',
        }),
      ],
    },
    plugins: [
      new RestrictLoadersPlugin([scriptLoader, assetLoader]),
      new RestrictFilesPlugin(root),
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
              babelrc: false,
              configFile: false,
              presets: [
                require.resolve('@babel/preset-typescript'),
                [
                  require.resolve('@react-native/babel-preset'),
                  {
                    // Disable the implicit plugin-transform-runtime and add ourselves in the plugins list
                    enableBabelRuntime: false,
                    // Disable the outdated codegen plugin and add a newer version ourselves in the plugins list
                    disableStaticViewConfigsCodegen: true,
                  },
                ],
              ],
              plugins: [
                RewriteImportsPlugin,
                // Generates static view configs for `codegenNativeComponent` specs, and supports newer syntax like `CodegenTypes.Float`
                require.resolve('@react-native/babel-plugin-codegen'),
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
      ...uniq([...externals, ...getCoreExternals(), ...getPackageExternals()]),
      ({ request }, callback) => {
        // Mark the Expo Router entry point as external
        if (expoRouterPlugin && request?.startsWith('module://app')) {
          return callback(undefined, 'commonjs ' + request);
        }

        // Mark imports such as react-native-gesture-handler/DrawerLayout to be external
        // Otherwise it will pull in the whole library
        if (/^react-native-gesture-handler\/[^/]+$/.test(request!)) {
          return callback(undefined, 'commonjs ' + request);
        }

        // Mark both the `react-native-vector-icons` _and_ `@expo/vector-icons` as external, including any nested require
        // This allows us to mark `react-native-vector-icons/MaterialCommunityIcons` as external
        // Both these libraries have special hardcoded handling in the Snack runtime (in modules)
        if (/react-native-vector-icons(\/.*)?/.test(request!)) {
          return callback(undefined, 'commonjs ' + request);
        }
        if (/@expo\/vector-icons(\/.*)?/.test(request!)) {
          return callback(undefined, 'commonjs ' + request);
        }

        callback();
      },
    ],
    resolve: getResolverConfig(platform),
  };
};

function resolveReanimatedPlugin() {
  try {
    return require.resolve('react-native-worklets/plugin');
  } catch {
    return require.resolve('react-native-reanimated/plugin');
  }
}
