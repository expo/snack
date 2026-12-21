import path from 'path';
import { type Compilation, type Compiler, type Module, NormalModule } from 'webpack';

import { UnbundleablePackageError } from '../../../shared/errors';

export class ModuleCompileError extends UnbundleablePackageError {}

export default class StopOnBuildFailurePlugin {
  constructor(private readonly entryRequest: string) {}

  apply(compiler: Compiler): void {
    compiler.hooks.done.tap('StopOnBuildFailurePlugin', ({ compilation }) => {
      const failures = compilation.errors.filter((error) => error.name === 'ModuleBuildError');
      if (
        failures.some(({ module }) => hasDirectImportChain(compilation, module, this.entryRequest))
      ) {
        throw new ModuleCompileError(failures.map((error) => error.message).join('\n'));
      }
    });
  }
}

// An install can change which file a dependency or a manifest entry resolves to. Only direct
// imports inside the requested package can justify skipping dependency discovery.
function hasDirectImportChain(
  compilation: Compilation,
  module: Module | null | undefined,
  entryRequest: string,
): boolean {
  const root = compilation.compiler.context;
  const manifest = path.join(root, 'package.json');
  // webpack's defaults set the extensions when the configuration does not
  const extensions = compilation.options.resolve.extensions!;
  while (module instanceof NormalModule) {
    const file = module.resource;
    if (
      !file.startsWith(root + path.sep) ||
      path.relative(root, file).split(path.sep).includes('node_modules')
    ) {
      return false;
    }
    const issuer = compilation.moduleGraph.getIssuer(module);
    if (issuer && (!issuer.context || !/^\.{1,2}\//.test(module.rawRequest))) {
      return false;
    }
    const request = path.resolve(
      issuer?.context ?? root,
      issuer ? module.rawRequest : entryRequest,
    );
    const resolution = module.resourceResolveData;
    const index = path.join(request, 'index');
    if (
      resolution?.descriptionFilePath !== manifest ||
      // Resolving the package root can try a main field before falling back to its index
      request === root ||
      (file !== request &&
        !extensions.some((ext) => file === request + ext || file === index + ext))
    ) {
      return false;
    }
    if (!issuer) {
      // A browser mapping can resolve through another manifest and land back on the expected file
      const browser = resolution.descriptionFileData?.browser;
      return (
        !browser ||
        typeof browser !== 'object' ||
        !Object.values(browser).some((value) => typeof value === 'string')
      );
    }
    module = issuer;
  }
  return false;
}
