#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Compile the Snackager builder's supervisor and its sandboxed bundler with the same Bun
compile() {
  bun compile "$@" --tsconfig-override=./tsconfig.compile.json
}

mkdir -p build/builder
compile src/supervisor.ts --outfile build/builder/snackager-supervisor

# webpack and Babel resolve these modules by path at runtime.
set -- src/bundler.ts src/bundler/assetLoader.ts src/bundler/transformLoader.ts
for module in babel-loader @babel/preset-typescript @react-native/babel-preset \
  babel-plugin-syntax-hermes-parser @babel/plugin-transform-class-static-block \
  @babel/plugin-transform-export-namespace-from @babel/plugin-transform-runtime \
  @react-native/babel-plugin-codegen react-native-reanimated/plugin; do
  set -- "$@" "$(bun -p "require.resolve('$module', {paths: ['./src/bundler']})")"
done
compile "$@" --outfile build/builder/snackager-bundler
