#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# webpack and Babel resolve these modules by path at runtime.
set -- build/builder/worker.js build/bundler/assetLoader.js build/bundler/transformLoader.js
for module in babel-loader @babel/preset-typescript @react-native/babel-preset \
  babel-plugin-syntax-hermes-parser @babel/plugin-transform-export-namespace-from \
  @babel/plugin-transform-runtime react-native-reanimated/plugin; do
  set -- "$@" "$(node -p "require.resolve('$module', {paths: ['./build/bundler']})")"
done

NODE_ENV=production bun compile "$@" --tsconfig-override=./tsconfig.worker.json \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --aot-harden=proof-checks,ignore-told-ranges --outfile build/builder/snackager-build
