import { randomUUID } from 'node:crypto';
import process from 'node:process';

import {
  CachedBuildError,
  isPackageError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../shared/errors';
import type { RedisClient } from '../external/redis';

const pendingSeconds = 30 * 60;
const retrySeconds = 5 * 60;
const packageFailureSeconds = 24 * 60 * 60;

export type Build = {
  statusKey: string;
  failureKey: string;
  owner: string;
  appVersion?: string;
};

type BuildRequest = {
  statusKey: string;
  failureHandle: string;
  platforms: string[];
  rebuild: boolean;
};

// Keep pending keys across deployments. Other replicas may still be building the same bundle while
// a new version rolls out. Ignore legacy entries without an expiry.
export async function isBuildPending(client: RedisClient, statusKey: string): Promise<boolean> {
  try {
    return (await client.send('EVAL', [IS_BUILD_PENDING, 1, statusKey])) === 1;
  } catch {
    // Allow an S3 hit if Redis is unavailable. A miss still requires a successful claim.
    return false;
  }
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
    await Bun.sleep(Math.min(1000, remaining));
  }
  return true;
}

// Check for a failure and claim the build in one operation. A competing request can finish
// between the initial status check and the last S3 response.
export async function startBuild(
  client: RedisClient,
  request: BuildRequest,
): Promise<Build | null> {
  const { statusKey, failureHandle, platforms, rebuild } = request;
  const appVersion = process.env.APP_VERSION;
  // Sort platforms so callers asking for the same set in any order share one failure entry;
  // failureHandle already encodes package, subpath, cache prefix, and SDK version
  const failureKey =
    'snackager/buildFailure/' + JSON.stringify([appVersion, failureHandle, [...platforms].sort()]);
  const owner = randomUUID();
  const result = (await client.send('EVAL', [
    START_BUILD,
    2,
    statusKey,
    failureKey,
    owner,
    pendingSeconds,
    rebuild ? '1' : '0',
    process.env.DEBUG_LOCAL_FILES ? '1' : '0',
  ])) as string[];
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

const failureSeconds: Record<BuildOutcome, number> = {
  built: 0,
  'package-error': packageFailureSeconds,
  'retryable-error': retrySeconds,
  'other-error': retrySeconds,
};

// Record a build's result if the build still owns its claim, and report how it ended
export async function finishBuild(
  client: RedisClient,
  build: Build,
  error?: Error,
): Promise<BuildOutcome> {
  const { statusKey, failureKey, owner } = build;
  const outcome = classifyBuildOutcome(error, build.appVersion);
  const recorded = await client.send('EVAL', [
    FINISH_BUILD,
    2,
    statusKey,
    failureKey,
    owner,
    failureSeconds[outcome],
    isPackageError(error) ? error.name : '',
    error?.message ?? '',
  ]);
  // The script answers 0 when the build's claim expired or another build replaced it
  return recorded === 1 ? outcome : 'other-error';
}

function classifyBuildOutcome(error: Error | undefined, appVersion?: string): BuildOutcome {
  if (!error) {
    return 'built';
  }
  if (!isPackageError(error)) {
    return 'other-error';
  }
  if (appVersion && !(error instanceof UnbundleablePackageError && error.retryable)) {
    return 'package-error';
  }
  return 'retryable-error';
}

function cachedError(name: string, message: string): Error {
  switch (name) {
    case 'UnbundleablePackageError':
      return new UnbundleablePackageError(message);
    case 'UnsupportedVersionPackageError':
      return new UnsupportedVersionPackageError(message);
    case 'PackageTooLargeError':
      return new PackageTooLargeError(message);
    default:
      return new CachedBuildError(message);
  }
}

const IS_BUILD_PENDING = `
  return redis.call('TTL', KEYS[1]) >= 0 and redis.call('HGET', KEYS[1], 'type') == 'pending' and 1 or 0
`;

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
