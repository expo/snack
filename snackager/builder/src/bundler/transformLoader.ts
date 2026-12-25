import {
  defineNativePipeline,
  defineNativePlugin,
  defineVisitor,
  transform,
  type PipelinePhase,
  type PreflightPlan,
  type PreflightTransforms,
} from 'noxcturnal';
import { lt, valid } from 'semver';
import type { LoaderDefinitionFunction } from 'webpack';

import resolvePackageFile from './resolvePackageFile';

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

// Webpack treats static imports and exports as ESM even in javascript/auto. In those
// modules, assigning module.exports throws and writes to exports.* can silently disappear.
// Only bail out for CommonJS globals. Rewriting ordinary ESM imports to require can
// select a different package export or fail entirely for import-only dependencies.
const detectMixedModules = defineNativePlugin({
  name: 'detect-mixed-modules',
  contract: {
    syntax: {
      anyOf: [
        'ImportDeclaration',
        'ExportDefaultDeclaration',
        'ExportAllDeclaration',
        'ExportNamedDeclaration',
      ],
    },
  },
  visitors: [
    defineVisitor(
      'ReferencedIdentifier',
      { where: { name: { equals: 'exports' }, global: { equals: true } } },
      (path) => path.unsupported('commonjs-exports'),
    ),
    defineVisitor(
      {
        route: 'StaticMemberExpression|ComputedMemberExpression',
        children: {
          object: {
            route: 'Identifier',
            where: { name: { equals: 'module' }, global: { equals: true } },
          },
        },
      },
      { fields: ['property'], children: { property: { route: 'Expression' } } },
      (path) => {
        // Compact output can print module["exports"] as module[`exports`].
        if (
          path.node.property === 'exports' ||
          path.getChild('property')?.sourceText() === '`exports`'
        ) {
          path.unsupported('commonjs-exports');
        }
      },
    ),
  ],
});

function createPipeline(source: string, isWeb: boolean, version?: string) {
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
  const phases: PipelinePhase[] = isWeb ? [syntax] : [syntax, hermes];
  // Skip the extra phase for ordinary files. Escapes can spell an identifier or property key.
  if (
    (source.includes('exports') || /\\[ux]/.test(source)) &&
    /\b(?:import|export)\b/.test(source)
  ) {
    phases.push({ name: 'modules', plugins: [detectMixedModules] });
  }
  return defineNativePipeline({ phases });
}

const transformLoader: LoaderDefinitionFunction<
  object,
  { snackagerPlatform: string; snackagerRoot: string }
> = function (source, inputMap) {
  if (source.includes('codegenNativeComponent') || source.includes('codegenNativeCommands')) {
    return babelLoader.call(this, source, inputMap);
  }

  const isWeb = this.snackagerPlatform === 'web';
  // A package can bring its own runtime. Select helpers against the version
  // webpack will load from this module, including nested dependencies.
  const callback = this.async();
  this.resolve(this.context, '@babel/runtime/package.json', (error, filename, data) => {
    const runtime = data?.descriptionFileData as { version?: string } | undefined;
    let version = !error && filename ? valid(runtime?.version) : null;
    if (version && filename) {
      // Loader resolution bypasses RestrictFilesPlugin. An ancestor runtime outside
      // the installation cannot supply helpers to the bundle.
      try {
        resolvePackageFile(this.snackagerRoot, filename);
      } catch {
        version = null;
      }
    }
    // Before 7.19, asyncGeneratorDelegate needs a second argument. Keep
    // the async helpers together so they agree on the generator protocol.
    const inlineAsync = !isWeb && version && lt(version, '7.19.0') && source.includes('async');
    let result;
    try {
      const pipeline = createPipeline(source, isWeb, version && !inlineAsync ? version : undefined);
      result = transform(source, this.resourcePath, pipeline, {
        // React Native packages routinely publish JSX in .js files.
        parser:
          source.includes('@flow') || /\.(?:[cm]?ts|tsx)$/.test(this.resourcePath) ? 'auto' : 'jsx',
      });
    } catch {
      // Let Babel parse unsupported syntax and report errors in the original source
    }
    // RewriteImportsPlugin normalizes precompiled Babel helpers.
    if (result?.status === 'complete' && !result.code.includes('@babel/runtime/helpers/esm/')) {
      // The map lacks the `version` and `sources` that webpack's type requires. Webpack does not read
      // it, since bundles have no source maps.
      callback(null, result.code, result.map as any);
      return;
    }
    babelLoader.call(this, source, inputMap);
  });
};

export default transformLoader;
