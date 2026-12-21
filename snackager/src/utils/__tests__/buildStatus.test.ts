import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { promisify } from 'node:util';
import redis from 'redis';
import { UnsupportedSpecifierError } from 'smolpm';

import { spyOnFetch } from './helpers/spyOnFetch';
import { UnbundleablePackageError, UnsupportedVersionPackageError } from '../../errors';
import { finishBuild, isBuildPending, startBuild, waitForBuild } from '../buildStatus';

const fetchMetadata = mock();
const fetchManifest = mock();
const buildPackage = mock();
const publishBundle = mock();
mock.module('../publishBundle', () => ({ publishBundle }));
mock.module('../fetchMetadata', () => ({ default: fetchMetadata, fetchManifest }));
mock.module('../buildClient', () => ({ buildPackage }));
mock.module('../../git', () => ({ default: mock() }));
mock.module('../../external/aws', () => ({ s3: {} }));

const port = process.env.SNACKAGER_TEST_REDIS_PORT;
const describeWithRedis = port ? describe : describe.skip;

describeWithRedis('build status in Redis', () => {
  let client: redis.RedisClient;
  let request: Parameters<typeof startBuild>[1];

  beforeAll(() => {
    client = redis.createClient({ host: '127.0.0.1', port: Number(port) });
  });

  afterAll(async () => {
    await promisify(client.quit).call(client);
  });

  beforeEach(() => {
    process.env = { ...process.env, APP_VERSION: 'revision-1' };
    delete process.env.DEBUG_LOCAL_FILES;
    const handle = randomUUID();
    request = {
      statusKey: 'test/build/' + handle,
      handle,
      sdkVersion: '55.0.0',
      unavailable: ['ios', 'android'],
      rebuild: false,
    };
  });

  // An app on this Redis that serves one fixture package from mocked metadata
  function fixtureApp(): {
    get: (pathname: string) => Promise<Response>;
    name: string;
    version: string;
    url: string;
  } {
    // fetchBundle creates its Redis client when the app module loads
    mock.module('../../external/redis', () => ({ createRedisClient: () => client }));
    const { default: createApp }: typeof import('../../app') = require('../../app');
    const name = 'fixture-' + randomUUID();
    const version = '1.0.0';
    fetchMetadata.mockResolvedValue({
      name,
      'dist-tags': { latest: version },
      versions: [version],
    });
    fetchManifest.mockResolvedValue({ name, version });
    const app = createApp();
    return {
      get: (pathname: string) => app.fetch(new Request(`http://localhost${pathname}`)),
      name,
      version,
      url: `/bundle/${name}@${version}?platforms=ios`,
    };
  }

  it('replays the 422 until a completed bundle is available without building again', async () => {
    const { get, name, version, url } = fixtureApp();
    const fetch = spyOnFetch();
    fetch.mockImplementation(async () => new Response(null, { status: 403 }));
    const failure = new UnsupportedSpecifierError(name, 'fixture-dependency', 'file:./local');
    buildPackage.mockRejectedValue(failure);

    const first = await get(url);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ name, version, pending: true });

    const failed = await get(url);
    expect(failed.status).toBe(422);
    expect(await failed.text()).toBe(failure.message);

    fetch.mockImplementation(async () => new Response(null, { status: 200 }));
    const result = await get(url);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ name, version, handle: `${name}@${version}` });
    expect(buildPackage).toHaveBeenCalledTimes(1);
  });

  it('holds a request for a package another request is building and answers with its files', async () => {
    const { get, name, version, url } = fixtureApp();
    let published = false;
    spyOnFetch().mockImplementation(
      async () => new Response(null, { status: published ? 200 : 403 }),
    );
    publishBundle.mockImplementation(async () => {
      published = true;
    });
    let buildStarted!: () => void;
    const started = new Promise<void>((resolve) => (buildStarted = resolve));
    let finish!: (files: never[]) => void;
    buildPackage.mockImplementation(() => {
      buildStarted();
      return new Promise((resolve) => (finish = resolve));
    });

    const first = get(url);
    await started;
    let secondAnswered = false;
    const second = get(url).then((response) => {
      secondAnswered = true;
      return response;
    });
    // The second request checks Redis every second while the build runs, so it is still open after
    // more than one check
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(secondAnswered).toBe(false);
    finish([]);

    expect(await (await first).json()).toEqual({ name, version, pending: true });
    const answer = await second;
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ name, version, handle: `${name}@${version}` });
    expect(buildPackage).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for a pending build at the deadline', async () => {
    const build = await startBuild(client, request);
    expect(await waitForBuild(client, request.statusKey, performance.now() + 10)).toBe(false);
    await finishBuild(client, build!);
    expect(await waitForBuild(client, request.statusKey, performance.now())).toBe(true);
  });

  it.each([
    {
      error: new UnbundleablePackageError('Cannot resolve entry'),
      outcome: 'package-error',
      seconds: 86400,
    },
    {
      error: new UnsupportedVersionPackageError('Unsupported specifier'),
      outcome: 'package-error',
      seconds: 86400,
    },
    {
      error: new UnbundleablePackageError('Registry unavailable', { retryable: true }),
      outcome: 'retryable-error',
      seconds: 300,
    },
    { error: new Error('Upload failed'), outcome: 'other-error', seconds: 300 },
  ])(
    'reports "$error.message" as $outcome and replays it without extending its $seconds second expiry',
    async ({ error, outcome, seconds }) => {
      const build = await startBuild(client, request);
      expect(await finishBuild(client, build!, error)).toBe(outcome);
      const ttl = promisify(client.ttl).bind(client);
      const initialTtl = await ttl(build!.failureKey);
      expect(initialTtl).toBeGreaterThan(seconds - 5);
      expect(initialTtl).toBeLessThanOrEqual(seconds);
      await promisify(client.expire).call(client, build!.failureKey, 60);
      // Redis replays a failure other than a package error as one that was already reported
      await expect(startBuild(client, request)).rejects.toMatchObject({
        name: error.name === 'Error' ? 'CachedBuildError' : error.name,
        message: error.message,
      });
      const remainingTtl = await ttl(build!.failureKey);
      expect(remainingTtl).toBeGreaterThan(0);
      expect(remainingTtl).toBeLessThanOrEqual(60);
      await promisify(client.expire).call(client, build!.failureKey, 0);
      const retry = await startBuild(client, request);
      expect(retry).not.toBeNull();
      await finishBuild(client, retry!);
    },
  );

  it('limits failures to five minutes when the image has no revision', async () => {
    delete process.env.APP_VERSION;
    const build = await startBuild(client, request);
    expect(await finishBuild(client, build!, new UnbundleablePackageError('Invalid entry'))).toBe(
      'retryable-error',
    );
    const remaining = await promisify(client.ttl).call(client, build!.failureKey);
    expect(remaining).toBeGreaterThan(295);
    expect(remaining).toBeLessThanOrEqual(300);
  });

  it('shares the pending lock across revisions but isolates failures by build inputs', async () => {
    const build = await startBuild(client, request);
    process.env.APP_VERSION = 'revision-2';
    expect(await isBuildPending(client, request.statusKey)).toBe(true);
    expect(await startBuild(client, request)).toBeNull();
    await finishBuild(client, build!, new UnbundleablePackageError('Invalid entry'));
    const retry = await startBuild(client, request);
    await finishBuild(client, retry!);

    process.env.APP_VERSION = 'revision-1';
    for (const change of [{ sdkVersion: '56.0.0' }, { unavailable: ['ios'] }]) {
      const other = await startBuild(client, { ...request, ...change });
      await finishBuild(client, other!);
    }
    await expect(
      startBuild(client, { ...request, unavailable: ['android', 'ios'] }),
    ).rejects.toThrow('Invalid entry');
    const rebuild = await startBuild(client, { ...request, rebuild: true });
    await finishBuild(client, rebuild!);
    const next = await startBuild(client, request);
    await finishBuild(client, next!);
  });

  it('ignores a cached failure while debugging with local files', async () => {
    const build = await startBuild(client, request);
    await finishBuild(client, build!, new UnbundleablePackageError('Invalid entry'));
    process.env.DEBUG_LOCAL_FILES = '1';
    const retry = await startBuild(client, request);
    expect(retry).not.toBeNull();
    await finishBuild(client, retry!);
  });

  it('prevents an expired owner from changing the replacement build or its result', async () => {
    const [build, competing] = await Promise.all([
      startBuild(client, request),
      startBuild(client, request),
    ]);
    expect(competing).toBeNull();
    await promisify(client.expire).call(client, request.statusKey, 0);
    const replacement = await startBuild(client, request);
    expect(await finishBuild(client, build!, new Error('Late error'))).toBe('other-error');
    expect(await isBuildPending(client, request.statusKey)).toBe(true);
    expect(await finishBuild(client, replacement!, new UnbundleablePackageError('New error'))).toBe(
      'package-error',
    );
    expect(await finishBuild(client, build!)).toBe('other-error');
    await expect(startBuild(client, request)).rejects.toThrow('New error');
  });
});

describe('build status when Redis fails', () => {
  const failure = new Error('Redis unavailable');
  const client = {
    multi() {
      const chain = {
        ttl: () => chain,
        hget: () => chain,
        exec: (callback: (e: Error) => void) => callback(failure),
      };
      return chain;
    },
    eval: (...args: unknown[]) => (args.at(-1) as (e: Error) => void)(failure),
  } as unknown as redis.RedisClient;

  it('answers that no build is pending, so a request can still use built files', async () => {
    expect(await isBuildPending(client, 'test/build/unavailable')).toBe(false);
  });

  it("fails a claim with Redis's error", async () => {
    await expect(
      startBuild(client, {
        statusKey: 'test/build/unavailable',
        handle: 'unavailable',
        unavailable: ['ios'],
        rebuild: false,
      }),
    ).rejects.toBe(failure);
  });
});
