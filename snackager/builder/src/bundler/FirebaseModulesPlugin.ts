import path from 'node:path';
import { type Compiler, javascript, RuntimeGlobals, sources } from 'webpack';

// Each entry has its own webpack module IDs. Point their cache slots for the same Firebase file
// at one CommonJS module so that services share their constructors as well as their registrations.
export default class FirebaseModulesPlugin {
  constructor(
    private readonly version: string,
    private readonly subpath: string,
  ) {}

  apply(compiler: Compiler): void {
    compiler.hooks.compilation.tap('FirebaseModulesPlugin', (compilation) => {
      compilation.hooks.additionalTreeRuntimeRequirements.tap(
        'FirebaseModulesPlugin',
        (_chunk, requirements) => {
          requirements.add(RuntimeGlobals.moduleCache);
        },
      );
      const hooks = javascript.JavascriptModulesPlugin.getCompilationHooks(compilation);
      hooks.renderStartup.tap('FirebaseModulesPlugin', (startup, _entry, { chunkGraph }) => {
        const files: Record<string, string> = {};
        for (const chunk of compilation.chunks) {
          for (const module of chunkGraph.getChunkModulesIterable(chunk)) {
            const resource = module.nameForCondition();
            if (resource?.includes('/node_modules/@firebase/')) {
              files[chunkGraph.getModuleId(module)] = path.relative(compiler.context, resource);
            }
          }
        }

        if (!Object.keys(files).length) {
          return startup;
        }

        // A saved app bundle can acquire the cache on first use. Reloading firebase/app gives
        // the runtime a new getApps function and releases its reference to the old cache.
        const key = `Symbol.for(${JSON.stringify('snack.firebase.' + this.version)})`;
        const host = this.subpath === 'app';
        const cache = host
          ? 'var __snackFirebaseModules = Object.create(null);'
          : `var __snackFirebaseOwner = require("firebase/app").getApps;
             var __snackFirebaseModules = __snackFirebaseOwner[${key}] || (__snackFirebaseOwner[${key}] = Object.create(null));`;
        return new sources.ConcatSource(
          `${cache}
           Object.entries(${JSON.stringify(files)}).forEach(function(pair) {
             Object.defineProperty(${RuntimeGlobals.moduleCache}, pair[0], {
               get: function() { return __snackFirebaseModules[pair[1]]; },
               set: function(module) { __snackFirebaseModules[pair[1]] = module; }
             });
           });\n`,
          startup,
          host ? `\n${RuntimeGlobals.exports}.getApps[${key}] = __snackFirebaseModules;\n` : '',
        );
      });
    });
  }
}
