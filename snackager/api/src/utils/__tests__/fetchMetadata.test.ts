import { describe, expect, it, mock } from 'bun:test';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import { PackageNotFoundError } from '../../../../shared/errors';
import fetchMetadata, { fetchManifest } from '../fetchMetadata';

const registry = 'https://registry.yarnpkg.com';

// A registry whose answers the test releases one at a time, in the order they were asked for
function stalledRegistry(): { started: string[]; answer(status?: number): void } {
  const started: string[] = [];
  const pending: ((response: Response) => void)[] = [];
  spyOnFetch().mockImplementation(
    (url) =>
      new Promise((resolve) => {
        started.push(String(url).split('/').pop()!);
        pending.push(resolve);
      }),
  );
  return {
    started,
    answer(status = 200) {
      pending.shift()!(Response.json({ name: 'fixture', versions: {} }, { status }));
    },
  };
}

// A Redis client that holds what is set in it and answers it to gets
function memoryRedis(): {
  client: never;
  values: Map<string, string>;
  set: ReturnType<typeof mock>;
} {
  const values = new Map<string, string>();
  const set = mock(async (key: string, value: string) => {
    values.set(key, value);
    return 'OK';
  });
  const get = async (key: string): Promise<string | null> => values.get(key) ?? null;
  return { client: { get, set } as never, values, set };
}

// Let queued fetches start, which takes a few turns of the microtask queue
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('fetchMetadata', () => {
  it('fetches at most 8 documents from the registry at once, and serves Redis hits meanwhile', async () => {
    const registryAnswers = stalledRegistry();
    const names = Array.from({ length: 10 }, (_, i) => `package-${i}`);
    const results = names.map((name) => fetchMetadata(name, { id: name }));
    await settle();
    expect(registryAnswers.started).toEqual(names.slice(0, 8));

    const redis = memoryRedis();
    const summary = { name: 'cached', versions: [], 'dist-tags': {} };
    redis.values.set('snackager/registrySummary/cached', JSON.stringify(summary));
    expect(await fetchMetadata('cached', { id: 'cached', redisClient: redis.client })).toEqual(
      summary,
    );

    // A failed fetch hands its slot to the next waiting one, so a fetch asked for right after waits
    registryAnswers.answer(404);
    await expect(results[0]).rejects.toBeInstanceOf(PackageNotFoundError);
    await settle();
    const late = fetchMetadata('late', { id: 'late' });
    await settle();
    expect(registryAnswers.started).toEqual(names.slice(0, 9));

    for (let i = 1; i <= names.length; i++) {
      registryAnswers.answer();
      await settle();
    }
    expect(await Promise.all([...results.slice(1), late])).toHaveLength(10);
    expect(registryAnswers.started).toEqual([...names, 'late']);
  });

  it("keeps only a package's dist-tags and version numbers, for an hour", async () => {
    const fetch = spyOnFetch().mockResolvedValue(
      Response.json({
        name: '@scope/fixture',
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '1.0.0': { name: '@scope/fixture', version: '1.0.0', dependencies: { a: '1' } },
          '2.0.0': { name: '@scope/fixture', version: '2.0.0', dist: { tarball: 'x' } },
        },
      }),
    );
    const redis = memoryRedis();
    const options = { scope: 'scope', id: 'fixture', redisClient: redis.client };

    const summary = {
      name: '@scope/fixture',
      'dist-tags': { latest: '2.0.0' },
      versions: ['1.0.0', '2.0.0'],
    };
    expect(await fetchMetadata('@scope/fixture', options)).toEqual(summary);
    expect(fetch.mock.calls[0][0]).toBe(`${registry}/@scope%2Ffixture`);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Accept')).toStartWith(
      'application/vnd.npm.install-v1+json',
    );
    expect(redis.set.mock.calls).toEqual([
      ['snackager/registrySummary/@scope%2Ffixture', JSON.stringify(summary), 'EX', 3600],
    ]);

    // Served from Redis afterwards, and refreshed when the request bypasses the cache
    expect(await fetchMetadata('@scope/fixture', options)).toEqual(summary);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(Response.json({ name: '@scope/fixture' }));
    expect(await fetchMetadata('@scope/fixture', { ...options, bypassCache: true })).toEqual({
      name: '@scope/fixture',
      'dist-tags': {},
      versions: [],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps only the fields Snackager reads from a version's manifest, for a week", async () => {
    const manifest = {
      name: '@scope/fixture',
      version: '1.2.3',
      dependencies: { a: '^1.0.0' },
      devDependencies: { b: '^2.0.0' },
      peerDependencies: { react: '*' },
      optionalDependencies: { c: '^3.0.0' },
    };
    const fetch = spyOnFetch().mockResolvedValue(
      Response.json({ ...manifest, readme: 'x'.repeat(1000), scripts: {}, dist: {} }),
    );
    const redis = memoryRedis();
    const options = { scope: 'scope', id: 'fixture', redisClient: redis.client };

    expect(await fetchManifest('@scope/fixture', '1.2.3', options)).toEqual(manifest);
    expect(fetch.mock.calls[0][0]).toBe(`${registry}/@scope%2Ffixture/1.2.3`);
    expect(redis.set.mock.calls).toEqual([
      ['snackager/registryManifest/@scope%2Ffixture@1.2.3', JSON.stringify(manifest), 'EX', 604800],
    ]);
    expect(await fetchManifest('@scope/fixture', '1.2.3', options)).toEqual(manifest);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves out the dependency sections a manifest lacks', async () => {
    spyOnFetch().mockResolvedValue(Response.json({ name: 'fixture', version: '1.0.0', main: 'x' }));
    expect(await fetchManifest('fixture', '1.0.0', { id: 'fixture' })).toStrictEqual({
      name: 'fixture',
      version: '1.0.0',
    });
  });

  it('asks the registry when Redis get or set fails without rejecting', async () => {
    const fetch = spyOnFetch().mockResolvedValue(Response.json({ name: 'fixture', versions: {} }));
    const set = mock().mockRejectedValue(new Error('Redis write failed'));
    const get = mock().mockRejectedValue(new Error('Redis unavailable'));
    expect(
      await fetchMetadata('fixture', { id: 'fixture', redisClient: { get, set } as never }),
    ).toEqual({ name: 'fixture', 'dist-tags': {}, versions: [] });
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('cancels the body of a failed answer, which frees its connection', async () => {
    const cancelled: number[] = [];
    const failure = (status: number): Response =>
      new Response(
        new ReadableStream({
          cancel(): void {
            cancelled.push(status);
          },
        }),
        { status },
      );
    spyOnFetch().mockResolvedValueOnce(failure(404)).mockResolvedValueOnce(failure(503));
    await expect(fetchMetadata('missing', { id: 'missing' })).rejects.toBeInstanceOf(
      PackageNotFoundError,
    );
    await expect(fetchMetadata('busy', { id: 'busy' })).rejects.toThrow('Failed to fetch "busy"');
    expect(cancelled).toEqual([404, 503]);
  });

  it('answers a missing package as not found and another registry failure as an error to retry', async () => {
    const fetch = spyOnFetch().mockResolvedValue(new Response(null, { status: 404 }));
    await expect(fetchMetadata('missing', { id: 'missing' })).rejects.toThrow(
      new PackageNotFoundError('Package "missing" not found in the registry'),
    );
    await expect(fetchManifest('missing', '1.0.0', { id: 'missing' })).rejects.toBeInstanceOf(
      PackageNotFoundError,
    );

    fetch.mockResolvedValue(new Response(null, { status: 503 }));
    const failure = fetchMetadata('busy', { id: 'busy' });
    await expect(failure).rejects.not.toBeInstanceOf(PackageNotFoundError);
    await expect(failure).rejects.toThrow(
      'Failed to fetch "busy" from the registry. Try again in a moment.',
    );
    await expect(failure).rejects.toMatchObject({
      cause: { message: expect.stringContaining('The registry answered HTTP 503') },
    });
  });

  it('skips Redis when asked to bypass the cache', async () => {
    const registryAnswers = stalledRegistry();
    const get = mock();
    const set = mock().mockResolvedValue('OK');
    const fetched = fetchMetadata('fresh', {
      id: 'fresh',
      bypassCache: true,
      redisClient: { get, set } as never,
    });
    await settle();
    registryAnswers.answer();
    expect(await fetched).toMatchObject({ name: 'fixture', versions: [] });
    expect(get).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
  });
});
