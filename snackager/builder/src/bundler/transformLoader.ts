import {
  defineNativePipeline,
  transform,
  type PreflightPlan,
  type PreflightTransforms,
} from 'noxcturnal';
import { lt, valid } from 'semver';
import type { LoaderDefinitionFunction } from 'webpack';

const babelLoader = require('babel-loader');

// Match @expo/metro-config's web and Hermes v0 profiles. Native bundle URLs
// are shared across SDKs, so there is no Hermes v1 signal on iOS or Android.
const web: PreflightTransforms = {
  classStaticBlock: true,
  privateMethods: true,
  privatePropertyInObject: true,
};
const hermesV0: PreflightTransforms = {
  ...web,
  blockScoping: true,
  classes: true,
  classProperties: { loose: true },
  regexpUnicode: true,
  regexpNamedCaptureGroups: true,
  asyncGeneratorFunctions: true,
  asyncFunctions: true,
  objectRestSpread: { loose: true, useBuiltIns: true },
};

function createPipeline(isWeb: boolean, version?: string) {
  const output: PreflightPlan = {
    helpers: version
      ? { mode: 'runtime', moduleName: '@babel/runtime', version }
      : { mode: 'inline' },
    injectedDependencies: 'require',
    compact: true,
    comments: false,
  };
  // Expo runs destructuring before loose object spread so rest keeps enumerable symbol keys.
  const syntax = {
    name: 'syntax',
    native: {
      ...output,
      typescript: 'strip',
      jsx: 'automatic',
      transforms: {
        // Webpack 5.40 drops optional access when rewriting imported bindings.
        optionalChaining: { loose: false },
        legacyDecorators: true,
        exportNamespaceFrom: true,
        // Even on web, lower defaults before Terser. Through 5.51.4 it can bind a default
        // to a shadowing variable in the function body instead of the outer variable.
        parameters: true,
        ...(isWeb ? web : { destructuring: true }),
      },
    },
  } as const;
  const hermes = { name: 'hermes-v0', native: { ...output, transforms: hermesV0 } };
  return defineNativePipeline({ phases: isWeb ? [syntax] : [syntax, hermes] });
}

function needsBabel(code: string) {
  // RewriteImportsPlugin normalizes precompiled Babel helpers. Even in javascript/auto,
  // webpack treats static imports as ESM. Assigning module.exports then throws, while
  // writes to exports.* can silently disappear from the module's exports.
  return (
    code.includes('@babel/runtime/helpers/esm/') ||
    (/\b(?:import|export)\b(?!\()/.test(code) && /\bexports\b/.test(code))
  );
}

const transformLoader: LoaderDefinitionFunction<object, { snackagerPlatform: string }> = function (
  source,
  inputMap,
) {
  if (source.includes('codegenNativeComponent') || source.includes('codegenNativeCommands')) {
    return babelLoader.call(this, source, inputMap);
  }

  const isWeb = this.snackagerPlatform === 'web';
  // A package can bring its own runtime. Select helpers against the version
  // webpack will load from this module, including nested dependencies.
  const callback = this.async();
  this.resolve(this.context, '@babel/runtime/package.json', (error, filename, data) => {
    const runtime = data?.descriptionFileData as { version?: string } | undefined;
    const version = !error && filename ? valid(runtime?.version) : null;
    // Before 7.19, asyncGeneratorDelegate needs a second argument. Keep
    // the async helpers together so they agree on the generator protocol.
    const inlineAsync = !isWeb && version && lt(version, '7.19.0') && source.includes('async');
    let result;
    try {
      const pipeline = createPipeline(isWeb, version && !inlineAsync ? version : undefined);
      result = transform(source, this.resourcePath, pipeline, {
        // React Native packages routinely publish JSX in .js files.
        parser:
          source.includes('@flow') || /\.(?:[cm]?ts|tsx)$/.test(this.resourcePath) ? 'auto' : 'jsx',
      });
    } catch {
      // Let Babel parse unsupported syntax and report errors in the original source
    }
    if (result?.status === 'complete' && !needsBabel(result.code)) {
      // The map lacks the `version` and `sources` that webpack's type requires. Webpack does not read
      // it, since bundles have no source maps.
      callback(null, result.code, result.map as any);
      return;
    }
    babelLoader.call(this, source, inputMap);
  });
};

export default transformLoader;
