import { describe, expect, it } from 'bun:test';

import { handleHttpRequest } from '../HttpEndpoints';
import type { NullableRedisClientType, RedisClientType } from '../types';

async function invoke(
  redisClients: NullableRedisClientType[],
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  const url = new URL(path, 'http://snackpub.example');
  const res = handleHttpRequest(new Request(url.href, { method }), url, redisClients);
  return { status: res.status, body: await res.text() };
}

describe('handleHttpRequest', () => {
  it('enforces read-only methods and routes liveness, readiness, and 404 responses', async () => {
    const client = (isReady: boolean): RedisClientType => ({ isReady }) as RedisClientType;

    // Rejects non-read methods even on health paths
    for (const method of ['DELETE', 'POST', 'PUT']) {
      expect(await invoke([], '/status/live', method)).toEqual({ status: 405, body: '' });
    }

    // Allows GET and OPTIONS
    for (const method of ['GET', 'OPTIONS']) {
      expect(await invoke([], '/status/live', method)).toEqual({ status: 200, body: 'Live' });
    }

    // Readiness reflects every non-null Redis client
    for (const clients of [[], [null, null], [client(true), null], [client(true), client(true)]]) {
      expect(await invoke(clients, '/status/ready')).toEqual({ status: 200, body: 'Ready' });
    }
    expect(await invoke([client(true), client(false), client(true)], '/status/ready')).toEqual({
      status: 503,
      body: 'Unready',
    });

    // Unmatched paths return 404
    expect(await invoke([], '/unknown')).toEqual({ status: 404, body: '' });
  });
});
