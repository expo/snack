import { beforeEach, describe, expect, it } from 'bun:test';
import enhancedResolve from 'enhanced-resolve';
import MemoryFS from 'memory-fs';

import AssetResolver from '../AssetResolver';
import getResolverConfig from '../getResolverConfig';

describe('collect', () => {
  it.each<{ rule: string; files: string[]; ios: string[]; web: string[] }>([
    {
      rule: 'takes every scale from files without a suffix, from smallest to largest',
      files: ['icon@3x.png', 'icon@1.5x.png', 'icon.png', 'icon@10x.png', 'icon.jpg', 'icon-b.png'],
      ios: ['icon.png 1', 'icon@1.5x.png 1.5', 'icon@3x.png 3', 'icon@10x.png 10'],
      web: ['icon.png 1', 'icon@1.5x.png 1.5', 'icon@3x.png 3', 'icon@10x.png 10'],
    },
    {
      rule: "takes every scale from a platform's own files when it has any",
      files: ['icon.png', 'icon@2x.png', 'icon@3x.ios.png', 'icon@2x.web.png', 'icon.web.png'],
      ios: ['icon@3x.ios.png 3'],
      web: ['icon.web.png 1', 'icon@2x.web.png 2'],
    },
    {
      rule: 'prefers files without a suffix to native files',
      files: ['icon.native.png', 'icon@2x.native.png', 'icon.android.png', 'icon@3x.png'],
      ios: ['icon@3x.png 3'],
      web: ['icon@3x.png 3'],
    },
    {
      rule: 'uses native files when there are no others, except on web',
      files: ['icon.native.png', 'icon@2x.native.png', 'icon.android.png'],
      ios: ['icon.native.png 1', 'icon@2x.native.png 2'],
      web: [],
    },
    {
      rule: 'takes one file per scale',
      files: ['icon@1x.png', 'icon.png', 'icon@2.0x.png', 'icon@2x.png'],
      ios: ['icon.png 1', 'icon@2.0x.png 2'],
      web: ['icon.png 1', 'icon@2.0x.png 2'],
    },
    { rule: 'finds nothing', files: ['icon.android.png', 'icons.png', 'Icon\r'], ios: [], web: [] },
  ])('$rule', ({ files, ios, web }) => {
    const collect = (platform: string): string[] =>
      AssetResolver.collect(files, 'icon.png', platform).map(
        ({ name, scale }) => `${name} ${scale}`,
      );
    expect(collect('ios')).toEqual(ios);
    expect(collect('web')).toEqual(web);
    // The order that a folder lists its files in varies
    files.reverse();
    expect(collect('ios')).toEqual(ios);
  });
});

describe('resolution', () => {
  let files: MemoryFS;

  beforeEach(() => {
    files = new MemoryFS();
  });

  it('resolves an image to its own file or else to its variant for the platform', async () => {
    files.writeFileSync('/package.json', '{}');
    files.writeFileSync('/image.ios.png', 'ios');
    files.writeFileSync('/image@2x.png', '2x');
    files.writeFileSync('/image@3x.png', '3x');
    files.writeFileSync('/only@10x.png', '10x');
    files.writeFileSync('/only@2x.png', '2x');
    files.writeFileSync('/scaled@0.5x.png', '0.5x');
    files.writeFileSync('/scaled.ios.png', 'ios');
    files.writeFileSync('/exact.png', '1x');
    files.writeFileSync('/exact.native.png', 'native');

    const ios = await resolve('ios', files, './image.png');
    expect(ios).toEqual({
      path: '/image.ios.png',
      // The plugin joins the request's path within the package with the variant's absolute path
      relativePath: '/image.ios.png',
    });
    expect((await resolve('android', files, './image.png')).path).toBe('/image@2x.png');
    expect((await resolve('ios', files, './only.png')).path).toBe('/only@2x.png');
    expect((await resolve('ios', files, './scaled.png')).path).toBe('/scaled.ios.png');
    expect((await resolve('ios', files, './exact.png')).path).toBe('/exact.png');
  });

  it('leaves the relative path unset outside a package', async () => {
    files.writeFileSync('/image@2x.png', '2x');
    expect(await resolve('ios', files, './image.png')).toEqual({
      path: '/image@2x.png',
      relativePath: undefined,
    });
  });

  it.each(['./missing.png', './missing/image.png', './image@2x.png', './image.ios.png'])(
    'fails to resolve %s, which has no variant',
    async (request) => {
      files.writeFileSync('/package.json', '{}');
      // A file of the same name in another folder is no variant
      files.writeFileSync('/image.png', '1x');
      const { error } = await resolve('ios', files, request);
      expect(error?.message).toContain(`Can't resolve '${request}'`);
    },
  );
});

function resolve(
  platform: string,
  fileSystem: MemoryFS,
  request: string,
): Promise<{ path?: string; relativePath?: string; error?: Error }> {
  const resolveRequest = enhancedResolve.create({
    ...getResolverConfig(platform),
    fileSystem,
  } as any);
  return new Promise((done) =>
    resolveRequest('/', request, (error, result, data) =>
      done(error ? { error } : { path: result as string, relativePath: data!.relativePath }),
    ),
  );
}
