import fs from 'fs';
import uniqBy from 'lodash/uniqBy';
import path from 'path';

type ResolveRequest = {
  path: string;
  relativePath?: string;
};

type Options = {
  platform: string;
};

type AssetFile = {
  name: string;
  scale: number;
};

export default class AssetResolver {
  // Resolve an unsuffixed import when only platform or scale variants exist on disk
  static test = /\.(bmp|gif|jpg|jpeg|png|psd|svg|webp|m4v|aac|aiff|caf|m4a|mp3|wav|html|pdf)$/;

  constructor(private options: Options) {}

  apply(resolver: any): void {
    const { platform } = this.options;

    resolver
      .getHook('file')
      .tapAsync(
        'SnackagerAssetResolverPlugin',
        (request: ResolveRequest, _context: any, callback: (...args: any[]) => void) => {
          if (!AssetResolver.test.test(request.path)) {
            callback();
            return;
          }
          const directory = path.dirname(request.path);
          const asset = path.basename(request.path);
          (resolver.fileSystem as typeof fs).readdir(directory, (error, files) => {
            if (error || files.includes(asset)) {
              callback();
              return;
            }
            const [file] = AssetResolver.collect(files, asset, platform);
            if (!file) {
              callback();
              return;
            }
            const resolved = path.resolve(directory, file.name);
            callback(null, {
              ...request,
              path: resolved,
              relativePath: request.relativePath && resolver.join(request.relativePath, resolved),
              file: true,
            });
          });
        },
      );
  }

  // Find the files that a platform loads for an asset such as icon.png, from its smallest scale to
  // its largest. As in Metro, a platform with its own files takes every scale from them. See
  // getAbsoluteAssetRecord in https://github.com/facebook/metro/blob/main/packages/metro/src/Assets.js
  // Metro has no .native assets, so use them only for an import that names one or finds nothing else.
  static collect(
    files: string[],
    asset: string,
    platform: string,
    importedSuffix?: string,
  ): AssetFile[] {
    // Sort the names, since the order that a folder lists its files in varies
    const variants = [...files]
      .sort()
      .map((name) => ({ name, ...AssetResolver.parse(name, platform) }))
      .filter((variant) => variant.asset === asset);
    const suffixes =
      importedSuffix === 'native' ? [importedSuffix] : [platform, undefined, 'native'];
    for (const suffix of suffixes) {
      const matches = variants.filter((variant) => variant.suffix === suffix);
      if (matches.length) {
        // Prefer icon.png, which sorts first, to icon@1x.png
        return uniqBy(matches, 'scale')
          .map(({ name, scale }) => ({ name, scale }))
          .sort((a, b) => a.scale - b.scale);
      }
    }
    return [];
  }

  // Split a file name such as icon@2x.ios.png into its asset, icon.png, its scale and its suffix
  static parse(
    filename: string,
    platform: string,
  ): { asset: string; scale: number; suffix?: string } {
    const { name, ext } = path.parse(filename);
    const suffixes = platform === 'web' ? 'web' : `${platform}|native`;
    // Match any character in the base, since macOS names a folder's custom icon "Icon\r"
    const [, base, scale = '1', suffix] = new RegExp(
      `^(.+?)(?:@(\\d+(?:\\.\\d+)?)x)?(?:\\.(${suffixes}))?$`,
      's',
    ).exec(name)!;
    return { asset: base + ext, scale: Number(scale), suffix };
  }
}
