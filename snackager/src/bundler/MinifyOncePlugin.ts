import { createHash } from 'crypto';
import { Compilation, Compiler, sources } from 'webpack';

const PLUGIN_NAME = 'MinifyOncePlugin';
// Terser's default test
const SCRIPT = /\.[cm]?js(\?.*)?$/i;

// Lets Terser minify each distinct script once per build. Before Terser runs, it drops a failed
// compilation's assets, since packageBundle reads only its errors, and swaps in the earlier result
// for each script whose code an earlier platform or attempt of the build already minified, marking
// it minimized so that Terser skips it. After Terser runs, it records what Terser minified.
export default class MinifyOncePlugin {
  constructor(private readonly minifiedSources: Map<string, sources.Source>) {}

  apply(compiler: Compiler) {
    compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
      const unminified = new Map<string, string>();
      compilation.hooks.processAssets.tap(
        { name: PLUGIN_NAME, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE - 1 },
        (assets) => {
          if (compilation.errors.length) {
            for (const name of Object.keys(assets)) {
              compilation.deleteAsset(name);
            }
            return;
          }
          for (const name of Object.keys(assets)) {
            if (!SCRIPT.test(name)) {
              continue;
            }
            const key = createHash('sha256').update(assets[name].buffer()).digest('hex');
            const cached = this.minifiedSources.get(key);
            if (cached) {
              compilation.updateAsset(name, cached, { minimized: true });
            } else {
              unminified.set(name, key);
            }
          }
        },
      );
      compilation.hooks.processAssets.tap(
        { name: PLUGIN_NAME, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1 },
        () => {
          for (const [name, key] of unminified) {
            const asset = compilation.getAsset(name);
            if (asset?.info.minimized) {
              this.minifiedSources.set(key, asset.source);
            }
          }
        },
      );
    });
  }
}
