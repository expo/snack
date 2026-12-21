import { describe, expect, it, mock } from 'bun:test';
import type http from 'node:http';

import { createHttpEndpointsListener } from '../HttpEndpoints';
import type { NullableRedisClientType, RedisClientType } from '../types';

function invoke(
  redisClients: NullableRedisClientType[],
  req: { method?: string; url?: string },
): { status: number | undefined; body: string | undefined } {
  const writeHead = mock();
  const end = mock();
  const listener = createHttpEndpointsListener(redisClients);
  listener(
    {
      method: 'method' in req ? req.method : 'GET',
      url: req.url ?? '/',
    } as http.IncomingMessage,
    { writeHead, end } as unknown as http.ServerResponse,
  );
  return {
    status: writeHead.mock.calls[0]?.[0],
    body: end.mock.calls[0]?.[0],
  };
}

describe('createHttpEndpointsListener', () => {
  it('enforces read-only methods and routes liveness, readiness, and 404 responses', () => {
    const client = (isReady: boolean): RedisClientType => ({ isReady }) as RedisClientType;

    // Rejects non-read methods even on health paths
    for (const method of ['DELETE', 'POST', 'PUT']) {
      expect(invoke([], { method, url: '/status/live' })).toEqual({ status: 405, body: undefined });
    }

    // Allows GET, OPTIONS, and missing method
    for (const method of ['GET', 'OPTIONS', undefined]) {
      expect(invoke([], { method, url: '/status/live' })).toEqual({ status: 200, body: 'Live' });
    }

    // Readiness reflects every non-null Redis client
    for (const clients of [[], [null, null], [client(true), null], [client(true), client(true)]]) {
      expect(invoke(clients, { url: '/status/ready' })).toEqual({ status: 200, body: 'Ready' });
    }
    expect(invoke([client(true), client(false), client(true)], { url: '/status/ready' })).toEqual({
      status: 503,
      body: 'Unready',
    });

    // Unmatched paths return 404
    expect(invoke([], { url: '/unknown' })).toEqual({ status: 404, body: undefined });
  });
});
