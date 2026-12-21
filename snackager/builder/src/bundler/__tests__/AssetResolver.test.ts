import { beforeEach, describe, expect, it } from 'bun:test';
import enhancedResolve from 'enhanced-resolve';
import MemoryFS from 'memory-fs';

import AssetResolver from '../AssetResolver';
import getResolverConfig from '../getResolverConfig';

describe('collect', () => {
  it('maps each scale of an image to its file for the platform', () => {
    const list = [
      'image.png',
      'image@1.5x.png',
      'image@2x.png',
      'image@3x.ios.png',
      'image@3x.android.png',
      'image.jpg',
      'image-dark.png',
      'other.png',
    ];
    expect(AssetResolver.collect(list, { name: 'image', type: 'png', platform: 'ios' })).toEqual({
      '@1x': { platform: undefined, name: 'image.png' },
      '@1.5x': { platform: undefined, name: 'image@1.5x.png' },
      '@2x': { platform: undefined, name: 'image@2x.png' },
      '@3x': { platform: 'ios', name: 'image@3x.ios.png' },
    });
  });

  it('keys a platform variant of a file that is not an image by its platform suffix', () => {
    const list = ['font.ttf', 'font@2x.ttf', 'font.ios.ttf', 'font.web.ttf'];
    expect(AssetResolver.collect(list, { name: 'font', type: 'ttf', platform: 'ios' })).toEqual({
      '@1x': { platform: undefined, name: 'font.ttf' },
      '.ios': { platform: undefined, name: 'font.ios.ttf' },
    });
  });

  it.each([
    ['ios', ['image.native.png', 'image.png'], 'image.native.png'],
    ['ios', ['image.png', 'image.native.png'], 'image.native.png'],
    ['ios', ['image.png', 'image.ios.png'], 'image.ios.png'],
    ['ios', ['image.ios.png', 'image.png'], 'image.png'],
    ['ios', ['image.native.png', 'image.ios.png'], 'image.ios.png'],
    ['ios', ['image.ios.png', 'image.native.png', 'image.png'], 'image.native.png'],
    ['ios', ['image.png', 'image@1x.png'], 'image.png'],
    ['web', ['image.png', 'image.web.png'], 'image.web.png'],
    ['web', ['image.web.png', 'image.png'], 'image.png'],
  ])('picks the %s variant of %j as %s', (platform, list, name) => {
    expect(AssetResolver.collect(list, { name: 'image', type: 'png', platform })['@1x'].name).toBe(
      name,
    );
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

  it.each(['./missing.png', './missing/image.png'])(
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
