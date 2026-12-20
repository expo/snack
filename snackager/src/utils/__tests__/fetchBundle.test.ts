import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import process from 'node:process';
import { UnsupportedSpecifierError } from 'smolpm';

import { spyOnFetch } from './helpers/spyOnFetch';
import { UnbundleablePackageError } from '../../errors';
import logger from '../../logger';

const buildPackage = mock();
const publishBundle = mock();
const reportError = mock();
mock.module('../buildClient', () => ({ buildPackage }));
mock.module('../publishBundle', () => ({ publishBundle }));
mock.module('../reportError', () => ({ default: reportError }));

// The time performance.now() reports. The build, its upload and the Redis write of its result each
// advance it, so a build's duration is exact.
let clock = 0;
let claimed = false;
let recordFailure: Error | null = null;
let recorded = 1;

// A Redis client for the build status scripts: no build is pending, the first script claims the
// build, and the next answers `recorded` in 3 ms or fails with recordFailure
const client = {
  multi() {
    const chain = {
      ttl: () => chain,
      hget: () => chain,
      exec: (callback: (e: null, replies: unknown[]) => void) => callback(null, [-2, null]),
    };
    return chain;
  },
  eval(...args: unknown[]): void {
    const callback = args.at(-1) as (e: Error | null, reply?: unknown) => void;
    if (!claimed) {
      claimed = true;
      callback(null, ['started']);
      return;
    }
    clock += 3;
    callback(recordFailure, recordFailure ? undefined : recorded);
  },
};
mock.module('../../external/redis', () => ({ createRedisClient: () => client }));
const { default: fetchBundle }: typeof import('../fetchBundle') = require('../fetchBundle');

const name = 'fixture';
const version = '1.0.0';

function build(failure?: Error): () => Promise<never[]> {
  return async () => {
    clock += 100;
    if (failure) {
      throw failure;
    }
    return [];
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

describe('the log line that ends a build', () => {
  beforeEach(() => {
    clock = 1000;
    claimed = false;
    recordFailure = null;
    recorded = 1;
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
      buildPackage: build(new UnsupportedSpecifierError(name, 'dependency', 'file:./local')),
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
      extra: expect.objectContaining({ handle: 'fixture@1.0.0' }),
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
    hash: `${name}@${version}`,
    versionSnackager: false,
    answerBy: clock + 50_000,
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
    claimed = false;
    recordFailure = null;
    recorded = 1;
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
      handle: `${name}@${version}`,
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

  it('treats a 403 as a platform that is not built yet, reading the body to free the connection', async () => {
    const missing = new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    fetch.mockImplementation(async () => missing);
    buildPackage.mockImplementation(async () => []);
    publishBundle.mockImplementation(async () => {});

    expect(await fetchBundle(options())).toEqual({ name, version, pending: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(missing.bodyUsed).toBe(true);
    expect(buildPackage).toHaveBeenCalledTimes(1);
  });

  it('does not ask again after an error other than a timeout or a failed connection', async () => {
    const failure = new Error('Unexpected failure');
    fetch.mockImplementation(reject(failure));

    await expect(fetchBundle(options())).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
