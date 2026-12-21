import { defineNativePipeline, transform } from 'noxcturnal';
import type { LoaderDefinitionFunction } from 'webpack';

const babelLoader = require('babel-loader');
const pipeline = defineNativePipeline({
  phases: [
    {
      name: 'snack',
      native: {
        typescript: 'strip',
        jsx: 'automatic',
        helpers: { mode: 'runtime', version: require('@babel/runtime/package.json').version },
        compact: true,
        comments: false,
        transforms: {
          blockScoping: true,
          classes: true,
          classProperties: { loose: true },
          privateMethods: true,
          privatePropertyInObject: true,
          destructuring: true,
          asyncGeneratorFunctions: true,
          // Hermes before SDK 56 rejects async functions, and one bundle serves every SDK
          asyncFunctions: true,
          exportNamespaceFrom: true,
          regexpUnicode: true,
        },
      },
    },
  ],
});

const transformLoader: LoaderDefinitionFunction = function (source, inputMap) {
  if (!source.includes('codegenNativeComponent') && !source.includes('codegenNativeCommands')) {
    let result;
    try {
      result = transform(source, this.resourcePath, pipeline);
    } catch {
      // Let Babel parse unsupported syntax and report errors in the original source
    }
    if (result?.status === 'complete' && !result.code.includes('@babel/runtime/helpers/esm/')) {
      // The map lacks the `version` and `sources` that webpack's type requires. Webpack does not read
      // it, since bundles have no source maps.
      this.callback(null, result.code, result.map as any);
      return;
    }
  }
  babelLoader.call(this, source, inputMap);
};

export default transformLoader;
