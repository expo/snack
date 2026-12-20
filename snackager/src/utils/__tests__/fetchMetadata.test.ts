import { describe, expect, it, mock } from 'bun:test';

import { PackageNotFoundError } from '../../errors';

const fetch = mock();
mock.module('node-fetch', () => ({ default: fetch }));
const { default: fetchMetadata }: typeof import('../fetchMetadata') = require('../fetchMetadata');

// A registry whose answers the test releases one at a time, in the order they were asked for
function stalledRegistry(): { started: string[]; answer(status?: number): void } {
  const started: string[] = [];
  const pending: ((response: Response) => void)[] = [];
  fetch.mockImplementation(
    (url: string) =>
      new Promise((resolve) => {
        started.push(url.split('/').pop()!);
        pending.push(resolve);
      }),
  );
  return {
    started,
    answer(status = 200) {
      pending.shift()!(new Response(JSON.stringify({ name: 'fixture', versions: {} }), { status }));
    },
  };
}

// Let queued fetches start, which takes a few turns of the microtask queue
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('fetchMetadata', () => {
  it('fetches at most 8 packages from the registry at once, and serves Redis hits meanwhile', async () => {
    const registry = stalledRegistry();
    const names = Array.from({ length: 10 }, (_, i) => `package-${i}`);
    const results = names.map((name) => fetchMetadata(name, { id: name }));
    await settle();
    expect(registry.started).toEqual(names.slice(0, 8));

    const cached = { name: 'cached', versions: {}, 'dist-tags': {} };
    const redisClient = {
      get: (_key: string, callback: (e: null, value: string) => void) =>
        callback(null, JSON.stringify(cached)),
    };
    expect(
      await fetchMetadata('cached', { id: 'cached', redisClient: redisClient as never }),
    ).toEqual(cached);

    // A failed fetch hands its slot to the next waiting one, so a fetch asked for right after waits
    registry.answer(404);
    await expect(results[0]).rejects.toBeInstanceOf(PackageNotFoundError);
    await settle();
    const late = fetchMetadata('late', { id: 'late' });
    await settle();
    expect(registry.started).toEqual(names.slice(0, 9));

    for (let i = 1; i <= names.length; i++) {
      registry.answer();
      await settle();
    }
    expect(await Promise.all([...results.slice(1), late])).toHaveLength(10);
    expect(registry.started).toEqual([...names, 'late']);
  });

  it('skips Redis when asked to bypass the cache', async () => {
    const registry = stalledRegistry();
    const get = mock();
    const set = mock();
    const fetched = fetchMetadata('fresh', {
      id: 'fresh',
      bypassCache: true,
      redisClient: { get, set } as never,
    });
    await settle();
    registry.answer();
    expect(await fetched).toMatchObject({ name: 'fixture' });
    expect(get).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
  });
});
