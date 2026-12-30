import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import config from '../../config';
import {
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../../shared/errors';
import logger from '../../../../shared/logger';
import type { RedisClient } from '../../external/redis';
import * as buildStatus from '../buildStatus';
import { createBundleKeys } from '../bundleKey';
import { waitForShutdownWork } from '../shutdownWork';

const buildPackage = mock();
const publishBundle = mock();
const reportError = mock();
mock.module('../buildClient', () => ({ buildPackage }));
mock.module('../publishBundle', () => ({ publishBundle }));
mock.module('../reportError', () => ({ default: reportError }));

// The time performance.now() reports. The build, its upload and the Redis write of its result each
// advance it, so a build's duration is exact.
let clock = 0;
let pending = false;
let claimed = false;
let claim = 'started';
let recordFailure: Error | null = null;
let recorded = 1;
let records: unknown[][] = [];
let checks = 0;

// IS_BUILD_PENDING takes one key; START_BUILD claims the build; FINISH_BUILD records its result
// and takes 3 ms.
const client = {
  async send(_command: string, args: unknown[]): Promise<unknown> {
    if (args[1] === 1) {
      checks++;
      return pending ? 1 : 0;
    }
    if (!claimed) {
      claimed = true;
      return [claim];
    }
    clock += 3;
    records.push(args.slice(5));
    if (recordFailure) {
      throw recordFailure;
    }
    return recorded;
  },
};
const {
  default: fetchBundle,
  confirmedMarkers,
  RecentSet,
  waitAtMost,
}: typeof import('../fetchBundle') = require('../fetchBundle');

beforeEach(() => {
  confirmedMarkers.clear();
});

const name = 'fixture';
const version = '1.0.0';
const defaultKeys = createBundleKeys({ name, version, versionSnackager: false });

function build(
  failure?: Error,
  sdkDependent = false,
): () => Promise<{ files: never[]; sdkDependent: boolean }> {
  return async () => {
    clock += 100;
    if (failure) {
      throw failure;
    }
    return { files: [], sdkDependent };
  };
}

function upload(failure?: Error): () => Promise<void> {
  return async () => {
    clock += 20;
    if (failure) {
      throw failure;
    }
  };
}

// Reset the Redis client: no build is pending, and the first script claims the build
function resetRedis(): void {
  pending = false;
  claimed = false;
  claim = 'started';
  recordFailure = null;
  recorded = 1;
  records = [];
  checks = 0;
}

describe('the log line that ends a build', () => {
  beforeEach(() => {
    clock = 1000;
    resetRedis();
    process.env = { ...process.env, APP_VERSION: 'revision-1' };
    delete process.env.DEBUG_LOCAL_FILES;
    spyOnFetch().mockImplementation(async () => new Response(null, { status: 403 }));
    spyOn(performance, 'now').mockImplementation(() => clock);
  });

  it.each([
    {
      when: 'when the package builds',
      outcome: 'built',
      durationMs: 123,
      buildPackage: build(),
      publishBundle: upload(),
    },
    {
      when: 'when the package cannot be bundled',
      outcome: 'package-error',
      durationMs: 103,
      buildPackage: build(new UnbundleablePackageError('Cannot resolve entry')),
    },
    {
      when: 'for an unsupported dependency version',
      outcome: 'package-error',
      durationMs: 103,
      buildPackage: build(
        new UnsupportedVersionPackageError(
          `Unsupported specifier "file:./local" for dependency in ${name}`,
        ),
      ),
    },
    {
      when: 'when the package is too large',
      outcome: 'package-error',
      durationMs: 103,
      buildPackage: build(new PackageTooLargeError('Import single fonts')),
    },
    {
      when: 'when a dependency install fails',
      outcome: 'retryable-error',
      durationMs: 103,
      buildPackage: build(
        new UnbundleablePackageError('Registry unavailable', { retryable: true }),
      ),
    },
    {
      when: 'when the upload fails',
      outcome: 'other-error',
      durationMs: 123,
      buildPackage: build(),
      publishBundle: upload(new Error('Upload failed')),
    },
  ])('reports "$outcome" $when, timed until Redis records it', async (example) => {
    buildPackage.mockImplementation(example.buildPackage);
    publishBundle.mockImplementation(example.publishBundle ?? upload());
    const info = spyOn(logger, 'info');

    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(completions(info)).toEqual([
      { outcome: example.outcome, durationMs: example.durationMs },
    ]);
  });

  it('reports an unexpected build failure to Sentry with the package and its platforms', async () => {
    const failure = new Error('EPIPE: broken pipe, write');
    buildPackage.mockImplementation(build(failure));
    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(reportError).toHaveBeenCalledWith(failure, {
      action: 'build',
      package: 'fixture@1.0.0',
      platforms: ['ios'],
      extra: expect.objectContaining({ handle: defaultKeys.shared.handle }),
    });
  });

  it('leaves a package error out of Sentry', async () => {
    buildPackage.mockImplementation(build(new UnbundleablePackageError('Cannot resolve entry')));
    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(reportError).not.toHaveBeenCalled();
  });

  it('reports a built package as "other-error" when Redis fails to record it', async () => {
    buildPackage.mockImplementation(build());
    publishBundle.mockImplementation(upload());
    recordFailure = new Error('Redis unavailable');
    const info = spyOn(logger, 'info');

    await expect(fetchBundle(options())).rejects.toThrow('Redis unavailable');
    expect(completions(info)).toEqual([{ outcome: 'other-error', durationMs: 123 }]);
  });

  it('reports a built package as "other-error" when another build replaced its claim', async () => {
    buildPackage.mockImplementation(build());
    publishBundle.mockImplementation(upload());
    recorded = 0;
    const info = spyOn(logger, 'info');

    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(completions(info)).toEqual([{ outcome: 'other-error', durationMs: 123 }]);
  });

  it('reports a package error as "retryable-error" when the image has no revision', async () => {
    delete process.env.APP_VERSION;
    buildPackage.mockImplementation(build(new UnbundleablePackageError('Cannot resolve entry')));
    const info = spyOn(logger, 'info');

    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(completions(info)).toEqual([{ outcome: 'retryable-error', durationMs: 103 }]);
  });
});

function options(): Parameters<typeof fetchBundle>[0] {
  return {
    pkg: { name, version },
    version,
    platforms: ['ios'],
    rebuild: false,
    dependencies: {},
    versionSnackager: false,
    answerBy: clock + 50_000,
    redisClient: client as unknown as RedisClient,
  };
}

// The outcome and duration of each "done! cleaning up" line
function completions(info: ReturnType<typeof spyOn>): unknown[] {
  return info.mock.calls
    .filter(([, message]) => message === 'done! cleaning up')
    .map(([fields]) => {
      const { outcome, durationMs } = fields as { outcome: string; durationMs: number };
      return { outcome, durationMs };
    });
}

describe('the S3 check for a built package', () => {
  let fetch: ReturnType<typeof spyOnFetch>;

  beforeEach(() => {
    resetRedis();
    fetch = spyOnFetch();
    buildPackage.mockReset();
    process.env = { ...process.env, APP_VERSION: 'revision-1' };
    delete process.env.DEBUG_LOCAL_FILES;
  });

  // What Node's fetch rejects with for a request that does not answer in time and for a refused
  // connection
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const refused = new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED 52.219.0.1:443'), {
      code: 'ECONNREFUSED',
    }),
  });
  const answer = (status: number) => async () => new Response(null, { status });
  const reject = (failure: unknown) => () => Promise.reject(failure);

  it.each([
    { description: 'does not answer in time', first: reject(timeout) },
    { description: 'refuses the connection', first: reject(refused) },
    { description: 'answers with a 5xx', first: answer(503) },
  ])('asks again when S3 $description, and serves the built files', async ({ first }) => {
    const timeoutSignal = spyOn(AbortSignal, 'timeout');
    fetch.mockImplementationOnce(first).mockImplementationOnce(answer(200));

    expect(await fetchBundle(options())).toMatchObject({
      name,
      version,
      handle: defaultKeys.shared.handle,
    });
    // A GET, which leaves the connection open, with a 3-second limit on each attempt
    expect(fetch.mock.calls.map(([, init]) => init)).toEqual([
      { signal: expect.any(AbortSignal) },
      { signal: expect.any(AbortSignal) },
    ]);
    expect(timeoutSignal.mock.calls).toEqual([[3000], [3000]]);
    expect(buildPackage).not.toHaveBeenCalled();
  });

  it.each([
    {
      description: 'stalls',
      failure: reject(timeout),
      reason: 'aborted due to timeout',
    },
    {
      description: 'refuses the connection',
      failure: reject(refused),
      reason: 'last: fetch failed: ECONNREFUSED',
    },
    {
      description: 'cannot be found',
      failure: reject(
        new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND s3.example') }),
      ),
      reason: 'last: fetch failed: getaddrinfo ENOTFOUND s3.example',
    },
    { description: 'answers with a 5xx', failure: answer(500), reason: 'last: HTTP 500' },
  ])(
    'fails the request without building after S3 $description three times',
    async ({ failure, reason }) => {
      fetch.mockImplementation(failure);

      await expect(fetchBundle(options())).rejects.toThrow(reason);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(buildPackage).not.toHaveBeenCalled();
    },
  );

  it('asks S3 only once for a marker it has found, and serves subsequent hits without Redis', async () => {
    fetch.mockImplementation(answer(200));
    const answers = [await fetchBundle(options()), await fetchBundle(options())];

    expect(answers).toEqual([expect.objectContaining({ name }), expect.objectContaining({ name })]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(checks).toBe(1);
    expect(buildPackage).not.toHaveBeenCalled();

    // A wider platform list reuses the already-confirmed ios marker and probes S3 only for android
    expect(await fetchBundle({ ...options(), platforms: ['ios', 'android'] })).toMatchObject({
      name,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toContain('-android/.done');
  });

  it('asks S3 again for a marker it has not found', async () => {
    fetch
      .mockImplementationOnce(answer(403))
      .mockImplementationOnce(answer(403))
      .mockImplementationOnce(answer(200));
    buildPackage.mockImplementation(async () => ({ files: [], sdkDependent: false }));
    publishBundle.mockImplementation(async () => {});
    resetRedis();
    await fetchBundle(options());
    resetRedis();

    expect(await fetchBundle(options())).toMatchObject({ name });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('treats a 403 as a platform that is not built yet, reading the body to free the connection', async () => {
    const missingShared = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    const missingScoped = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    fetch
      .mockImplementationOnce(async () => missingShared)
      .mockImplementationOnce(async () => missingScoped);
    buildPackage.mockImplementation(async () => ({ files: [], sdkDependent: false }));
    publishBundle.mockImplementation(async () => {});

    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(missingShared.bodyUsed).toBe(true);
    expect(missingScoped.bodyUsed).toBe(true);
    expect(buildPackage).toHaveBeenCalledTimes(1);
  });

  it('does not ask again after an error other than a timeout or a failed connection', async () => {
    const failure = new Error('Unexpected failure');
    fetch.mockImplementation(reject(failure));

    await expect(fetchBundle(options())).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the build a request starts', () => {
  let fetch: ReturnType<typeof spyOnFetch>;
  const pendingAnswer = { name, version, pending: true as const };

  beforeEach(() => {
    clock = 1000;
    resetRedis();
    process.env = { ...process.env, APP_VERSION: 'revision-1' };
    delete process.env.DEBUG_LOCAL_FILES;
    fetch = spyOnFetch().mockImplementation(async () => new Response(null, { status: 403 }));
    spyOn(performance, 'now').mockImplementation(() => clock);
    buildPackage.mockImplementation(build());
    publishBundle.mockImplementation(upload());
  });

  // A request for the `lib` subpath of the package, with versioned handles
  function subpathOptions(
    overrides: Partial<Parameters<typeof fetchBundle>[0]> = {},
  ): Parameters<typeof fetchBundle>[0] {
    return {
      ...options(),
      isLatest: true,
      deep: 'lib',
      dependencies: { react: '*', [name]: version },
      versionSnackager: true,
      ...overrides,
    };
  }

  it('serves a subpath of a versioned package under its versioned shared handle, with the package as a peer dependency', async () => {
    const { shared } = createBundleKeys({
      name,
      deep: 'lib',
      version,
      isLatest: true,
      versionSnackager: true,
    });
    fetch.mockImplementation(async () => new Response(null, { status: 200 }));

    expect(await fetchBundle(subpathOptions())).toEqual({
      name: 'fixture/lib',
      hash: shared.hash,
      handle: shared.handle,
      version,
      dependencies: { react: '*', fixture: '1.0.0' },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://s3-${config.s3.region}.amazonaws.com/${config.s3.bucket}/${encodeURIComponent(shared.handle)}-ios/.done`,
    ]);
  });

  it('builds a subpath of a versioned package into shared and points its latest handle at the build', async () => {
    const { shared, scoped } = createBundleKeys({
      name,
      deep: 'lib',
      version,
      isLatest: true,
      versionSnackager: true,
    });
    expect(await fetchBundle(subpathOptions())).toEqual({ ...pendingAnswer, name: 'fixture/lib' });
    expect(buildPackage).toHaveBeenCalledWith({
      pkg: { name, version },
      deep: 'lib',
      externalDependencies: { react: '*', fixture: '1.0.0' },
      base: `${config.cloudfront.url}/${encodeURIComponent(shared.handle)}`,
      scopedBase: `${config.cloudfront.url}/${encodeURIComponent(scoped.handle)}`,
      platforms: ['ios'],
      nativeModules: undefined,
      versioned: true,
    });
    expect(publishBundle).toHaveBeenCalledWith([], shared.handle, shared.latestHandle);
  });

  it('publishes an SDK-dependent build to the SDK-scoped handle and serves it from confirmedMarkers without S3 or Redis', async () => {
    const sdk58 = createBundleKeys({
      name,
      version,
      isLatest: true,
      versionSnackager: true,
      sdkVersion: '58.0.0',
    });
    const sdk54 = createBundleKeys({
      name,
      version,
      isLatest: true,
      versionSnackager: true,
      sdkVersion: '54.0.0',
    });
    buildPackage.mockImplementationOnce(build(undefined, true));
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/v2/sdks/')) {
        return Response.json({ data: [{ npmPackage: 'react-native', versionRange: '0.88.2' }] });
      }
      return new Response(null, { status: 403 });
    });

    expect(
      await fetchBundle({
        ...options(),
        isLatest: true,
        versionSnackager: true,
        sdkVersion: '58.0.0',
      }),
    ).toEqual(pendingAnswer);
    expect(publishBundle).toHaveBeenCalledWith([], sdk58.scoped.handle, sdk58.scoped.latestHandle);

    // SDK 58 now hits its scoped handle in S3 and confirms it in memory
    resetRedis();
    fetch.mockReset().mockImplementation(
      async (url) =>
        new Response(null, {
          status: String(url).includes(encodeURIComponent(sdk58.scoped.handle)) ? 200 : 403,
        }),
    );
    expect(
      await fetchBundle({
        ...options(),
        isLatest: true,
        versionSnackager: true,
        sdkVersion: '58.0.0',
      }),
    ).toMatchObject({ handle: sdk58.scoped.handle });
    expect(fetch).toHaveBeenCalledTimes(2);

    // Repeat SDK 58 hits confirmedMarkers directly with zero S3 or Redis calls
    fetch.mockClear();
    checks = 0;
    expect(
      await fetchBundle({
        ...options(),
        isLatest: true,
        versionSnackager: true,
        sdkVersion: '58.0.0',
      }),
    ).toMatchObject({ handle: sdk58.scoped.handle });
    expect(fetch).not.toHaveBeenCalled();
    expect(checks).toBe(0);

    // SDK 54 does not hit SDK 58's scoped handle and starts its own build
    resetRedis();
    buildPackage.mockImplementationOnce(build(undefined, true));
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/v2/sdks/')) {
        return Response.json({ data: [{ npmPackage: 'react-native', versionRange: '0.81.5' }] });
      }
      return new Response(null, { status: 403 });
    });
    expect(
      await fetchBundle({
        ...options(),
        isLatest: true,
        versionSnackager: true,
        sdkVersion: '54.0.0',
      }),
    ).toEqual(pendingAnswer);
    expect(publishBundle).toHaveBeenLastCalledWith(
      [],
      sdk54.scoped.handle,
      sdk54.scoped.latestHandle,
    );
  });

  it('builds all requested platforms when shared has only a subset so a flip to scoped stays complete', async () => {
    const { shared, scoped } = defaultKeys;
    fetch.mockImplementation(
      async (url) =>
        new Response(null, {
          status: String(url).includes(`${encodeURIComponent(shared.handle)}-ios/.done`)
            ? 200
            : 403,
        }),
    );
    buildPackage.mockImplementationOnce(build(undefined, true));

    expect(await fetchBundle({ ...options(), platforms: ['ios', 'android'] })).toEqual(
      pendingAnswer,
    );
    expect(buildPackage).toHaveBeenCalledWith({
      pkg: { name, version },
      deep: null,
      externalDependencies: {},
      base: `${config.cloudfront.url}/${encodeURIComponent(shared.handle)}`,
      scopedBase: `${config.cloudfront.url}/${encodeURIComponent(scoped.handle)}`,
      platforms: ['ios', 'android'],
      nativeModules: undefined,
      versioned: false,
    });
    expect(publishBundle).toHaveBeenCalledWith([], scoped.handle, null);
  });

  it('serves a bundle already published in S3 even while another build holds the shared pending lock', async () => {
    pending = true;
    const sdk58 = createBundleKeys({
      name,
      version,
      versionSnackager: true,
      sdkVersion: '58.0.0',
    });
    fetch.mockImplementation(
      async (url) =>
        new Response(null, {
          status: String(url).includes(encodeURIComponent(sdk58.scoped.handle)) ? 200 : 403,
        }),
    );

    expect(
      await fetchBundle({
        ...options(),
        versionSnackager: true,
        sdkVersion: '58.0.0',
        answerBy: clock,
      }),
    ).toMatchObject({ name, version, handle: sdk58.scoped.handle });
    expect(buildPackage).not.toHaveBeenCalled();
  });

  it('rebuilds every requested platform without asking S3, even while another build is pending', async () => {
    pending = true;

    expect(
      await fetchBundle({ ...options(), platforms: ['ios', 'android'], rebuild: true }),
    ).toEqual(pendingAnswer);
    expect(fetch).not.toHaveBeenCalled();
    expect(buildPackage).toHaveBeenCalledWith(
      expect.objectContaining({ platforms: ['ios', 'android'] }),
    );
  });

  it('builds with local files when a platform is missing from the output directory, without asking S3', async () => {
    const { tmpdir } = config;
    config.tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-fetch-'));
    process.env.DEBUG_LOCAL_FILES = '1';
    const markDone = (handle: string, platform: string): void => {
      const directory = path.join(config.tmpdir, 'output', `${handle}-${platform}`);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, '.done'), '');
    };
    try {
      markDone(defaultKeys.scoped.handle, 'ios');
      const request = { ...options(), platforms: ['ios', 'android'] };
      expect(await fetchBundle(request)).toEqual(pendingAnswer);
      expect(buildPackage).toHaveBeenCalledWith(
        expect.objectContaining({ platforms: ['ios', 'android'] }),
      );

      markDone(defaultKeys.scoped.handle, 'android');
      expect(await fetchBundle(request)).toMatchObject({ handle: defaultKeys.scoped.handle });
      expect(buildPackage).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(config.tmpdir, { recursive: true, force: true });
      config.tmpdir = tmpdir;
    }
  });

  it('answers pending at once when S3 misses, another request is building, and the deadline has passed', async () => {
    pending = true;
    const info = spyOn(logger, 'info');

    expect(await fetchBundle({ ...options(), answerBy: clock })).toEqual(pendingAnswer);
    expect(info).toHaveBeenCalledWith(expect.anything(), 'bundling is still in progress');
    expect(checks).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(buildPackage).not.toHaveBeenCalled();
  });

  it('waits for a build another request claimed first and answers with its files', async () => {
    claim = 'pending';
    const built = Promise.withResolvers<boolean>();
    const waiting = Promise.withResolvers<void>();
    spyOn(buildStatus, 'waitForBuild').mockImplementationOnce(() => {
      waiting.resolve();
      return built.promise;
    });

    const response = fetchBundle(options());
    await waiting.promise;
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockImplementation(async () => new Response(null, { status: 200 }));
    built.resolve(true);
    expect(await response).toMatchObject({
      name,
      version,
      handle: defaultKeys.shared.handle,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(buildPackage).not.toHaveBeenCalled();
  });

  it('records a thrown value that is not an error as a failure with its text', async () => {
    buildPackage.mockRejectedValue('socket hang up');
    const error = spyOn(logger, 'error').mockImplementation(() => true);

    expect(await fetchBundle(options())).toEqual(pendingAnswer);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'socket hang up' }),
      'unable to bundle, caching error: socket hang up',
    );
    expect(reportError).toHaveBeenCalledWith(
      'socket hang up',
      expect.objectContaining({ action: 'build' }),
    );
    // A failure kept for five minutes, with its message and no package error name
    expect(records).toEqual([[300, '', 'socket hang up']]);
  });

  it('logs a result that Redis fails to record after the request was answered', async () => {
    const built = Promise.withResolvers<{ files: never[]; sdkDependent: boolean }>();
    buildPackage.mockImplementation(() => built.promise);
    const lateFailure = Promise.withResolvers<unknown>();
    spyOn(logger, 'error').mockImplementation((...args: unknown[]) => {
      if (args[1] === 'could not record the build result') {
        lateFailure.resolve(args[0]);
      }
      return true;
    });

    expect(await fetchBundle({ ...options(), answerBy: clock })).toEqual(pendingAnswer);
    recordFailure = new Error('Redis unavailable');
    built.resolve({ files: [], sdkDependent: false });
    expect(await lateFailure.promise).toMatchObject({ error: recordFailure });
  });

  it('tracks a deferred build until its result is recorded so shutdown can wait for it', async () => {
    const built = Promise.withResolvers<{ files: never[]; sdkDependent: boolean }>();
    buildPackage.mockImplementation(() => built.promise);
    publishBundle.mockImplementation(upload());

    expect(await fetchBundle({ ...options(), answerBy: clock })).toEqual(pendingAnswer);

    let drained = false;
    const drain = waitForShutdownWork().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    built.resolve({ files: [], sdkDependent: false });
    await drain;
    expect(drained).toBe(true);
    expect(records).toEqual([[0, '', '']]);
  });
});

describe('RecentSet', () => {
  it('evicts the least recently used value, treats re-adds as uses, and clears', () => {
    const set = new RecentSet<string>(2);
    set.add('a');
    set.add('b');
    expect(set.has('a')).toBe(true);
    set.add('c');
    expect([set.has('a'), set.has('b'), set.has('c')]).toEqual([true, false, true]);

    const refreshed = new RecentSet<string>(2);
    refreshed.add('a');
    refreshed.add('b');
    refreshed.add('a');
    refreshed.add('c');
    expect([refreshed.has('a'), refreshed.has('b'), refreshed.has('c')]).toEqual([
      true,
      false,
      true,
    ]);

    refreshed.clear();
    expect(refreshed.has('a')).toBe(false);
  });
});

describe('waitAtMost', () => {
  it('returns when work settles first, propagates early failures, and forwards late failures', async () => {
    const onLateFailure = mock();
    await waitAtMost(Promise.resolve(), 60_000, onLateFailure);
    const earlyFailure = new Error('Redis is unavailable');
    await expect(waitAtMost(Promise.reject(earlyFailure), 60_000, onLateFailure)).rejects.toBe(
      earlyFailure,
    );
    expect(onLateFailure).not.toHaveBeenCalled();

    let fail!: (e: unknown) => void;
    const work = new Promise<void>((_, reject) => (fail = reject));
    await waitAtMost(work, 10, onLateFailure);
    expect(onLateFailure).not.toHaveBeenCalled();
    const lateFailure = new Error('Redis is unavailable');
    fail(lateFailure);
    // waitAtMost attached its handler first, so it has run once this one runs
    await work.catch(() => {});
    expect(onLateFailure).toHaveBeenCalledWith(lateFailure);
  });
});
