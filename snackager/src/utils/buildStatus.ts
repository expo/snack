import { randomUUID } from 'node:crypto';
import process from 'node:process';

import {
  CachedBuildError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../errors';
import type { RedisClient } from '../external/redis';

const pendingSeconds = 30 * 60;
const retrySeconds = 5 * 60;
const packageFailureSeconds = 24 * 60 * 60;

type Build = {
  statusKey: string;
  failureKey: string;
  owner: string;
  appVersion?: string;
};

type BuildRequest = {
  statusKey: string;
  handle: string;
  sdkVersion?: string;
  unavailable: string[];
  rebuild: boolean;
};

// Keep the existing pending key across deployments. Other replicas may still be building the same
// bundle while a new version rolls out. Ignore legacy entries without an expiry.
export async function isBuildPending(client: RedisClient, statusKey: string): Promise<boolean> {
  return new Promise((resolve) => {
    client
      .multi()
      .ttl(statusKey)
      .hget(statusKey, 'type')
      .exec((e, replies) => {
        // Allow an S3 hit if Redis is unavailable. A miss still requires a successful claim.
        resolve(!e && replies[0] >= 0 && replies[1] === 'pending');
      });
  });
}

// Wait until no build of statusKey is pending, checking every second, or until the deadline (in
// performance.now() milliseconds). Returns whether the build ended in time.
export async function waitForBuild(
  client: RedisClient,
  statusKey: string,
  deadline: number,
): Promise<boolean> {
  while (await isBuildPending(client, statusKey)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, remaining)));
  }
  return true;
}

// Check for a failure and claim the build in one operation. A competing request can finish
// between the initial status check and the last S3 response.
export async function startBuild(
  client: RedisClient,
  request: BuildRequest,
): Promise<Build | null> {
  const { statusKey, handle, sdkVersion, unavailable, rebuild } = request;
  const appVersion = process.env.APP_VERSION;
  // The S3 checks complete in arbitrary order, and different SDKs can resolve different dependencies
  const failureKey =
    'snackager/buildFailure/' +
    JSON.stringify([appVersion, handle, sdkVersion, [...unavailable].sort()]);
  const owner = randomUUID();
  const result = await new Promise<string[]>((resolve, reject) => {
    client.eval(
      START_BUILD,
      2,
      statusKey,
      failureKey,
      owner,
      pendingSeconds,
      rebuild ? '1' : '0',
      process.env.DEBUG_LOCAL_FILES ? '1' : '0',
      (e, reply) => (e ? reject(e) : resolve(reply)),
    );
  });
  if (result[0] === 'pending') {
    return null;
  }
  if (result[0] === 'error') {
    throw cachedError(result[1], result[2]);
  }
  return { statusKey, failureKey, owner, appVersion };
}

// How a build ended, as its completion log line reports it:
// - built: its files were uploaded and its result recorded
// - package-error: a failure that Snackager caches for a day, such as an unsupported dependency
//   version or a package it cannot bundle
// - retryable-error: a package error that Snackager retries after five minutes, which includes
//   failed dependency installs and SDK lookups
// - other-error: any other failure, or a result Redis did not record
export type BuildOutcome = 'built' | 'package-error' | 'retryable-error' | 'other-error';

// Record a build's result if the build still owns its claim, and report how it ended
export async function finishBuild(
  client: RedisClient,
  build: Build,
  error?: Error,
): Promise<BuildOutcome> {
  const { statusKey, failureKey, owner } = build;
  const packageError =
    error instanceof UnbundleablePackageError || error instanceof UnsupportedVersionPackageError;
  const cacheForDay =
    build.appVersion &&
    packageError &&
    !(error instanceof UnbundleablePackageError && error.retryable);
  const outcome: BuildOutcome = !error
    ? 'built'
    : cacheForDay
      ? 'package-error'
      : packageError
        ? 'retryable-error'
        : 'other-error';
  return new Promise((resolve, reject) => {
    client.eval(
      FINISH_BUILD,
      2,
      statusKey,
      failureKey,
      owner,
      error ? (cacheForDay ? packageFailureSeconds : retrySeconds) : 0,
      packageError ? error.name : '',
      error?.message ?? '',
      // The script answers 0 when the build's claim expired or another build replaced it
      (e, recorded) => (e ? reject(e) : resolve(recorded === 1 ? outcome : 'other-error')),
    );
  });
}

function cachedError(name: string, message: string): Error {
  switch (name) {
    case 'UnbundleablePackageError':
      return new UnbundleablePackageError(message);
    case 'UnsupportedVersionPackageError':
      return new UnsupportedVersionPackageError(message);
    default:
      return new CachedBuildError(message);
  }
}

const START_BUILD = `
  local status, failure = KEYS[1], KEYS[2]
  local owner, ttl, rebuild, debug = unpack(ARGV)
  if rebuild == '0' then
    if redis.call('TTL', status) >= 0 and redis.call('HGET', status, 'type') == 'pending' then
      return {'pending'}
    end
    if debug == '0' and redis.call('EXISTS', failure) == 1 then
      return redis.call('HMGET', failure, 'type', 'errorName', 'message')
    end
  end
  redis.call('DEL', status)
  redis.call('HSET', status, 'type', 'pending', 'owner', owner)
  redis.call('EXPIRE', status, ttl)
  return {'started'}
`;

// Only the current owner can publish a result. A timed-out build can finish after its replacement.
const FINISH_BUILD = `
  local status, failure = KEYS[1], KEYS[2]
  local owner, ttl, name, message = unpack(ARGV)
  if redis.call('HGET', status, 'owner') ~= owner then return 0 end
  redis.call('DEL', status, failure)
  if ttl ~= '0' then
    redis.call('HSET', failure, 'type', 'error', 'errorName', name, 'message', message)
    redis.call('EXPIRE', failure, ttl)
  end
  return 1
`;
