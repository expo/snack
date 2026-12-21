import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import RateLimiter from '../RateLimiter';
import type { RedisClientType } from '../types';

function createInMemoryCounterRedis(nextReply?: () => number | null): {
  client: RedisClientType;
  ttls: Map<string, number>;
} {
  const counts = new Map<string, number>();
  const ttls = new Map<string, number>();

  const client = {
    multi: () => {
      let targetKey = '';
      let targetTtl = 0;
      const chain = {
        incr: (key: string) => {
          targetKey = key;
          return chain;
        },
        expire: (_key: string, seconds: number) => {
          targetTtl = seconds;
          return chain;
        },
        exec: async () => {
          const next = nextReply ? nextReply() : (counts.get(targetKey) ?? 0) + 1;
          if (next != null) {
            counts.set(targetKey, next);
          }
          ttls.set(targetKey, targetTtl);
          return [next, 1];
        },
      };
      return chain;
    },
  } as unknown as RedisClientType;

  return { client, ttls };
}

describe('RateLimiter', () => {
  let dateNowSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dateNowSpy = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('enforces remote-address, channel, and message limits, sets TTLs, and logs only on first overflow', async () => {
    const { client, ttls } = createInMemoryCounterRedis();
    const limiter = new RateLimiter(client);

    // Remote-address limit: false up to maxOperations, true after, logs only on maxOperations + 1
    expect(
      await limiter.hasExceededRemoteAddressRateAsync('192.0.2.1', {
        maxOperations: 2,
        intervalSeconds: 60,
      }),
    ).toBe(false);
    expect(
      await limiter.hasExceededRemoteAddressRateAsync('192.0.2.1', {
        maxOperations: 2,
        intervalSeconds: 60,
      }),
    ).toBe(false);
    expect(
      await limiter.hasExceededRemoteAddressRateAsync('192.0.2.1', {
        maxOperations: 2,
        intervalSeconds: 60,
      }),
    ).toBe(true);
    expect(
      await limiter.hasExceededRemoteAddressRateAsync('192.0.2.1', {
        maxOperations: 2,
        intervalSeconds: 60,
      }),
    ).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0]?.[0])).toContain('remoteAddress[192.0.2.1]');

    // Channel limit
    expect(
      await limiter.hasExceededChannelsRateAsync('192.0.2.1', 'sock-1', {
        maxOperations: 1,
        intervalSeconds: 30,
      }),
    ).toBe(false);
    expect(
      await limiter.hasExceededChannelsRateAsync('192.0.2.1', 'sock-1', {
        maxOperations: 1,
        intervalSeconds: 30,
      }),
    ).toBe(true);

    // Message dosPrevention and fairUsage windows trigger independently
    const optsDos = {
      dosPrevention: { maxOperations: 1, intervalSeconds: 1 },
      fairUsage: { maxOperations: 10, intervalSeconds: 60 },
    };
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.2', 'sock-a', optsDos)).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.2', 'sock-a', optsDos)).toBe(true);

    const optsFair = {
      dosPrevention: { maxOperations: 10, intervalSeconds: 1 },
      fairUsage: { maxOperations: 1, intervalSeconds: 60 },
    };
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.3', 'sock-b', optsFair)).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.3', 'sock-b', optsFair)).toBe(true);

    // Default options set expected TTLs and null Redis replies coalesce to 0
    expect(await limiter.hasExceededRemoteAddressRateAsync('192.0.2.9')).toBe(false);
    expect(await limiter.hasExceededChannelsRateAsync('192.0.2.9', 'sock-d')).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.9', 'sock-d')).toBe(false);

    const keys = [...ttls.entries()];
    expect(
      keys.some(([k, ttl]) => k.startsWith('snackpub:rate:remoteAddr:192.0.2.9:') && ttl === 60),
    ).toBe(true);
    expect(
      keys.some(([k, ttl]) => k.startsWith('snackpub:rate:channels:sock-d:') && ttl === 60),
    ).toBe(true);
    expect(
      keys.some(
        ([k, ttl]) => k.startsWith('snackpub:rate:messagesDosPrevention:sock-d:') && ttl === 1,
      ),
    ).toBe(true);
    expect(
      keys.some(
        ([k, ttl]) => k.startsWith('snackpub:rate:messagesFairUsage:sock-d:') && ttl === 60,
      ),
    ).toBe(true);

    const { client: nullClient } = createInMemoryCounterRedis(() => null);
    expect(await new RateLimiter(nullClient).hasExceededRemoteAddressRateAsync('192.0.2.10')).toBe(
      false,
    );
  });
});
