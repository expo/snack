#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Compile the Snackager builder's supervisor and its sandboxed bundler with the same Bun
compile() {
  NODE_ENV=production "${BUN_COMPILER:-bun}" compile "$@" --tsconfig-override=./tsconfig.compile.json \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig
}

compile build/builder/supervisor.js --outfile build/builder/snackager-supervisor

# webpack and Babel resolve these modules by path at runtime.
set -- build/builder/bundler.js build/bundler/assetLoader.js build/bundler/transformLoader.js
for module in babel-loader @babel/preset-typescript @react-native/babel-preset \
  babel-plugin-syntax-hermes-parser @babel/plugin-transform-export-namespace-from \
  @babel/plugin-transform-runtime react-native-reanimated/plugin; do
  set -- "$@" "$(node -p "require.resolve('$module', {paths: ['./build/bundler']})")"
done
compile "$@" --outfile build/builder/snackager-bundler
