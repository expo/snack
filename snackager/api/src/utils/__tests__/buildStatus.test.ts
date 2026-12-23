import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import {
  CachedBuildError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../../shared/errors';
import type { RedisClient } from '../../external/redis';
import { finishBuild, isBuildPending, startBuild, waitForBuild } from '../buildStatus';

const fetchMetadata = mock();
const fetchManifest = mock();
const buildPackage = mock();
const publishBundle = mock();
mock.module('../publishBundle', () => ({ publishBundle }));
mock.module('../fetchMetadata', () => ({ default: fetchMetadata, fetchManifest }));
mock.module('../buildClient', () => ({ buildPackage }));
mock.module('../../external/aws', () => ({ s3: {} }));

const port = process.env.SNACKAGER_TEST_REDIS_PORT;
const describeWithRedis = port ? describe : describe.skip;

describeWithRedis('build status in Redis', () => {
  let client: Bun.RedisClient;
  let request: Parameters<typeof startBuild>[1];

  beforeAll(() => {
    client = new Bun.RedisClient(`redis://127.0.0.1:${port}`);
  });

  afterAll(() => {
    client.close();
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
    // servePackage creates the shared Redis client when the app module loads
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
    const failure = new UnsupportedVersionPackageError(
      `Unsupported specifier "file:./local" for fixture-dependency in ${name}`,
    );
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
    await Bun.sleep(1500);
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
      const initialTtl = await client.ttl(build!.failureKey);
      expect(initialTtl).toBeGreaterThan(seconds - 5);
      expect(initialTtl).toBeLessThanOrEqual(seconds);
      await client.expire(build!.failureKey, 60);
      // Redis replays a failure other than a package error as one that was already reported
      await expect(startBuild(client, request)).rejects.toMatchObject({
        name: error.name === 'Error' ? 'CachedBuildError' : error.name,
        message: error.message,
      });
      const remainingTtl = await client.ttl(build!.failureKey);
      expect(remainingTtl).toBeGreaterThan(0);
      expect(remainingTtl).toBeLessThanOrEqual(60);
      await client.expire(build!.failureKey, 0);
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
    const remaining = await client.ttl(build!.failureKey);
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
    await client.expire(request.statusKey, 0);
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

describe('build status unit behavior with mocked Redis', () => {
  const baseRequest = {
    statusKey: 'test/build/fixture',
    handle: 'fixture@1.0.0',
    sdkVersion: '55.0.0',
    unavailable: ['web', 'ios'],
    rebuild: false,
  };

  beforeEach(() => {
    process.env = { ...process.env, APP_VERSION: 'revision-1' };
    delete process.env.DEBUG_LOCAL_FILES;
  });

  function mockClient(send: ReturnType<typeof mock>): RedisClient {
    return { send } as unknown as RedisClient;
  }

  it('checks pending state, polls until clear or deadline, and falls back to false on Redis error', async () => {
    const send = mock()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error('Redis unavailable'));
    const client = mockClient(send);

    expect(await isBuildPending(client, baseRequest.statusKey)).toBe(true);
    expect(await isBuildPending(client, baseRequest.statusKey)).toBe(false);
    expect(await isBuildPending(client, baseRequest.statusKey)).toBe(false);

    let now = 1000;
    spyOn(performance, 'now').mockImplementation(() => now);
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
      now += Number(ms);
    });

    send.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await waitForBuild(client, baseRequest.statusKey, 2500)).toBe(true);
    expect(sleep).toHaveBeenCalledWith(1000);

    sleep.mockClear();
    now = 1000;
    send.mockResolvedValue(1);
    expect(await waitForBuild(client, baseRequest.statusKey, 1400)).toBe(false);
    expect(sleep).toHaveBeenCalledWith(400);
  });

  it('claims builds, replays typed cached errors, and propagates Redis failures', async () => {
    const failure = new Error('Redis unavailable');
    const send = mock()
      .mockResolvedValueOnce(['started'])
      .mockResolvedValueOnce(['pending'])
      .mockResolvedValueOnce(['error', 'UnbundleablePackageError', 'bad package'])
      .mockResolvedValueOnce(['error', 'UnsupportedVersionPackageError', 'bad version'])
      .mockResolvedValueOnce(['error', 'PackageTooLargeError', 'too large'])
      .mockResolvedValueOnce(['error', '', 'generic failure'])
      .mockRejectedValueOnce(failure);
    const client = mockClient(send);

    process.env.DEBUG_LOCAL_FILES = '1';
    const claimed = await startBuild(client, { ...baseRequest, rebuild: true });
    expect(claimed).toMatchObject({
      statusKey: baseRequest.statusKey,
      failureKey: 'snackager/buildFailure/["revision-1","fixture@1.0.0","55.0.0",["ios","web"]]',
      appVersion: 'revision-1',
    });
    expect(send.mock.calls[0][1].slice(5)).toEqual([1800, '1', '1']);

    expect(await startBuild(client, baseRequest)).toBeNull();
    await expect(startBuild(client, baseRequest)).rejects.toBeInstanceOf(UnbundleablePackageError);
    await expect(startBuild(client, baseRequest)).rejects.toBeInstanceOf(
      UnsupportedVersionPackageError,
    );
    await expect(startBuild(client, baseRequest)).rejects.toBeInstanceOf(PackageTooLargeError);
    await expect(startBuild(client, baseRequest)).rejects.toBeInstanceOf(CachedBuildError);
    await expect(startBuild(client, baseRequest)).rejects.toBe(failure);
  });

  it('records outcomes and TTLs for success, package errors, retryable errors, and lost claims', async () => {
    const send = mock().mockResolvedValue(1);
    const client = mockClient(send);
    const build = {
      statusKey: baseRequest.statusKey,
      failureKey: 'test/failure/fixture',
      owner: 'owner-1',
      appVersion: 'revision-1',
    };

    expect(await finishBuild(client, build)).toBe('built');
    expect(send.mock.calls[0][1].slice(5)).toEqual([0, '', '']);

    expect(await finishBuild(client, build, new UnbundleablePackageError('unbundleable'))).toBe(
      'package-error',
    );
    expect(send.mock.calls[1][1].slice(5)).toEqual([
      86400,
      'UnbundleablePackageError',
      'unbundleable',
    ]);

    expect(
      await finishBuild(client, build, new UnsupportedVersionPackageError('unsupported')),
    ).toBe('package-error');
    expect(send.mock.calls[2][1].slice(5)).toEqual([
      86400,
      'UnsupportedVersionPackageError',
      'unsupported',
    ]);

    expect(
      await finishBuild(
        client,
        build,
        new UnbundleablePackageError('transient', { retryable: true }),
      ),
    ).toBe('retryable-error');
    expect(send.mock.calls[3][1].slice(5)).toEqual([300, 'UnbundleablePackageError', 'transient']);

    expect(
      await finishBuild(
        client,
        { ...build, appVersion: undefined },
        new UnbundleablePackageError('unversioned'),
      ),
    ).toBe('retryable-error');
    expect(send.mock.calls[4][1].slice(5)).toEqual([
      300,
      'UnbundleablePackageError',
      'unversioned',
    ]);

    expect(await finishBuild(client, build, new Error('upload failed'))).toBe('other-error');
    expect(send.mock.calls[5][1].slice(5)).toEqual([300, '', 'upload failed']);

    send.mockResolvedValueOnce(0);
    expect(await finishBuild(client, build)).toBe('other-error');
  });
});
