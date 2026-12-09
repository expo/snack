import { describe, expect, it, vi } from 'vitest';

import { handleCdnRequest } from '../cdn.js';
import { BuildCoordinator, type CoordinateRequest } from '../coordinator.js';
import type { Env } from '../env.js';
import {
  ArtifactUploadGateway,
  validateArtifactRelativePath,
  validateTarballPathname,
} from '../gateways.js';
import worker from '../index.js';

function createMemoryR2() {
  const store = new Map<
    string,
    { body: Uint8Array; contentType?: string; customMetadata: Record<string, string> }
  >();

  const bucket = {
    store,
    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        httpEtag: `"etag-${key}"`,
        customMetadata: item.customMetadata,
        writeHttpMetadata(headers: Headers) {
          if (item.contentType) headers.set('content-type', item.contentType);
        },
      };
    },
    async get(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        httpEtag: `"etag-${key}"`,
        body: item.body,
        customMetadata: item.customMetadata,
        writeHttpMetadata(headers: Headers) {
          if (item.contentType) headers.set('content-type', item.contentType);
        },
      };
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
    ) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      store.set(key, {
        body: bytes,
        contentType: opts?.httpMetadata?.contentType,
        customMetadata: opts?.customMetadata ?? {},
      });
    },
  };
  return bucket as unknown as R2Bucket & { store: typeof store };
}

function createMockDoState() {
  const kv = new Map<string, unknown>();
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmAt: number | null = null;

  return {
    kv,
    waitUntilPromises,
    getAlarm: () => alarmAt,
    state: {
      storage: {
        async get(key: string) {
          return kv.get(key);
        },
        async put(key: string, value: unknown) {
          kv.set(key, value);
        },
        async delete(key: string) {
          kv.delete(key);
        },
        async setAlarm(time: number) {
          alarmAt = time;
        },
        async deleteAlarm() {
          alarmAt = null;
        },
      },
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(promise);
      },
    } as unknown as DurableObjectState,
  };
}

describe('Worker gateway path validation', () => {
  it('allows only canonical npm tarball paths', () => {
    expect(validateTarballPathname('/lodash/-/lodash-4.17.21.tgz')).toBe(true);
    expect(validateTarballPathname('/@react-navigation/native/-/native-7.0.0.tgz')).toBe(true);

    expect(validateTarballPathname('/lodash/-/../../secret')).toBe(false);
    expect(validateTarballPathname('/evil/path/file.js')).toBe(false);
    expect(validateTarballPathname('/lodash/-/lodash-4.17.21.tgz?token=abc')).toBe(false);
    expect(validateTarballPathname('/@scope/pkg/-/pkg.tgz\0')).toBe(false);
  });

  it('allows only bundle.js and safe assets/* paths in ArtifactUploadGateway (blocks .done & traversal)', () => {
    expect(validateArtifactRelativePath('bundle.js')).toBe(true);
    expect(validateArtifactRelativePath('assets/img_logo@2x.png')).toBe(true);
    expect(validateArtifactRelativePath('assets/fonts_inter.ttf')).toBe(true);

    expect(validateArtifactRelativePath('.done')).toBe(false);
    expect(validateArtifactRelativePath('../other-pkg-ios/bundle.js')).toBe(false);
    expect(validateArtifactRelativePath('assets/../.done')).toBe(false);
    expect(validateArtifactRelativePath('assets/evil.html')).toBe(false);
    expect(validateArtifactRelativePath('assets/sub/file.png')).toBe(false);
  });

  it('enforces platform, path, and size limits in ArtifactUploadGateway', async () => {
    const r2 = createMemoryR2();
    const env = { BUNDLES_BUCKET: r2 } as unknown as Env;
    const gateway = new ArtifactUploadGateway(
      {
        props: {
          handle: 'snack-bundler-v1/demo@1.0.0',
          allowedPlatforms: ['ios'],
          maxTotalBytes: 1024,
          maxFiles: 2,
        },
        waitUntil() {},
      } as unknown as ExecutionContext<any>,
      env,
    );

    // Valid upload succeeds
    const okRes = await gateway.fetch(
      new Request('http://artifact-sink.internal/ios/bundle.js', {
        method: 'PUT',
        body: 'console.log(1);',
      }),
    );
    expect(okRes.status).toBe(200);
    expect(r2.store.has('snack-bundler-v1/demo@1.0.0-ios/bundle.js')).toBe(true);

    // Disallowed `.done` marker blocked
    const doneRes = await gateway.fetch(
      new Request('http://artifact-sink.internal/ios/.done', { method: 'PUT', body: '' }),
    );
    expect(doneRes.status).toBe(403);

    // Disallowed platform blocked
    const platRes = await gateway.fetch(
      new Request('http://artifact-sink.internal/android/bundle.js', { method: 'PUT', body: 'x' }),
    );
    expect(platRes.status).toBe(403);

    // Oversize payload blocked
    const bigRes = await gateway.fetch(
      new Request('http://artifact-sink.internal/ios/assets/a.png', {
        method: 'PUT',
        body: new Uint8Array(2048),
      }),
    );
    expect(bigRes.status).toBe(413);
  });
});

describe('BuildCoordinator single-flight scheduling (replaces Redis)', () => {
  it('deduplicates concurrent requests, returns pending to second caller, and commits .done + @latest', async () => {
    const r2 = createMemoryR2();
    const mockDo = createMockDoState();

    let resolveContainer!: (value: any) => void;
    const runBundleMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveContainer = resolve;
        }),
    );

    const env = {
      BUNDLES_BUCKET: r2,
      NPM_CACHE_BUCKET: createMemoryR2(),
      BUILD_COORDINATOR: {} as Env['BUILD_COORDINATOR'],
      BUNDLER_CONTAINER: {
        newUniqueId: () => 'unique-container-1',
        get: () => ({ runBundle: runBundleMock }),
      },
    } as unknown as Env;

    const coordinator = new BuildCoordinator(mockDo.state, env);

    const req: CoordinateRequest = {
      pkg: { name: 'demo', version: '1.0.0' },
      fullName: 'demo',
      version: '1.0.0',
      deep: null,
      platforms: ['ios', 'android'],
      dependencies: { react: '^19.0.0' },
      hash: 'demo@1.0.0',
      handle: 'snack-bundler-v1/demo@1.0.0',
      latestHandle: 'snack-bundler-v1/demo@latest',
      assetBaseUrl: 'https://bundler.test/cdn/snack-bundler-v1%2Fdemo%401.0.0',
    };

    // Start first request (will wait for container)
    const p1 = coordinator.coordinate(req);
    // Wait a tick so state transitions to `pending`
    await new Promise((r) => setTimeout(r, 10));

    // Second concurrent request MUST immediately see `{ pending: true }` and NOT spawn a 2nd container
    const r2Result = await coordinator.coordinate(req);
    expect(r2Result).toEqual({
      kind: 'ok',
      body: { name: 'demo', version: '1.0.0', pending: true },
    });
    expect(runBundleMock).toHaveBeenCalledTimes(1);

    // Finish container build
    resolveContainer({
      ok: true,
      platformsBuilt: ['ios', 'android'],
      files: { ios: ['bundle.js'], android: ['bundle.js'] },
      timings: { resolveMs: 10, bundleMs: 20, uploadMs: 5, totalMs: 35 },
    });

    const r1Result = await p1;
    expect(r1Result).toEqual({
      kind: 'ok',
      body: {
        name: 'demo',
        hash: 'demo@1.0.0',
        handle: 'snack-bundler-v1/demo@1.0.0',
        version: '1.0.0',
        dependencies: { react: '^19.0.0' },
      },
    });

    // Verify `.done` and `@latest` redirect markers were committed by Coordinator
    expect(r2.store.has('snack-bundler-v1/demo@1.0.0-ios/.done')).toBe(true);
    expect(r2.store.has('snack-bundler-v1/demo@1.0.0-android/.done')).toBe(true);
    expect(
      r2.store.get('snack-bundler-v1/demo@latest-ios/bundle.js')?.customMetadata.redirectTo,
    ).toBe('snack-bundler-v1/demo@1.0.0-ios/bundle.js');
  });
});

describe('R2 CDN handler & Entry Worker routes', () => {
  it('serves cached bundle.js with immutable headers and 302 for @latest', async () => {
    const r2 = createMemoryR2();
    await r2.put('snack-bundler-v1/lodash@4.17.21-ios/bundle.js', '/*bundle*/', {
      httpMetadata: { contentType: 'application/javascript; charset=utf-8' },
    });
    await r2.put('snack-bundler-v1/lodash@latest-ios/bundle.js', '', {
      customMetadata: { redirectTo: 'snack-bundler-v1/lodash@4.17.21-ios/bundle.js' },
    });

    const env = {
      BUNDLES_BUCKET: r2,
      NPM_CACHE_BUCKET: createMemoryR2(),
      APP_VERSION: '1.2.3',
    } as unknown as Env;

    const statusRes = await worker.fetch(new Request('https://bundler.test/status'), env);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.text()).toBe('OK');

    const versionRes = await worker.fetch(new Request('https://bundler.test/version'), env);
    expect(await versionRes.json()).toEqual({ version: '1.2.3' });

    const bundleRes = await handleCdnRequest(
      new Request('https://bundler.test/cdn/snack-bundler-v1/lodash@4.17.21-ios/bundle.js'),
      env,
      'snack-bundler-v1/lodash@4.17.21-ios/bundle.js',
    );
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get('cache-control')).toContain('immutable');
    expect(await bundleRes.text()).toBe('/*bundle*/');

    const redirectRes = await handleCdnRequest(
      new Request('https://bundler.test/cdn/snack-bundler-v1/lodash@latest-ios/bundle.js'),
      env,
      'snack-bundler-v1/lodash@latest-ios/bundle.js',
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe(
      'https://bundler.test/cdn/snack-bundler-v1/lodash@4.17.21-ios/bundle.js',
    );

    const traversalRes = await handleCdnRequest(
      new Request('https://bundler.test/cdn/../secret'),
      env,
      '../secret',
    );
    expect(traversalRes.status).toBe(400);
  });
});
