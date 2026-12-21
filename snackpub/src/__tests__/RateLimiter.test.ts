import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import RateLimiter, { type RedisClient } from '../RateLimiter';

const FROZEN_NOW_MS = 1_700_000_000_000;
const BUCKET_1S = Math.floor(FROZEN_NOW_MS / 1000 / 1);
const BUCKET_30S = Math.floor(FROZEN_NOW_MS / 1000 / 30);
const BUCKET_60S = Math.floor(FROZEN_NOW_MS / 1000 / 60);

function createInMemoryCounterRedis(nextReply?: () => number | null): {
  client: RedisClient;
  ttls: Map<string, number>;
  multiExecCalls: number;
} {
  const counts = new Map<string, number>();
  const ttls = new Map<string, number>();
  const state = { multiExecCalls: 0 };

  const client = {
    multi: () => {
      const ops: { type: 'incr' | 'expire'; key: string; seconds?: number }[] = [];
      const chain = {
        incr: (key: string) => {
          ops.push({ type: 'incr', key });
          return chain;
        },
        expire: (key: string, seconds: number) => {
          ops.push({ type: 'expire', key, seconds });
          return chain;
        },
        exec: async () => {
          state.multiExecCalls += 1;
          return ops.map((op) => {
            if (op.type === 'incr') {
              const next = nextReply ? nextReply() : (counts.get(op.key) ?? 0) + 1;
              if (next != null) {
                counts.set(op.key, next);
              }
              return next;
            }
            ttls.set(op.key, op.seconds ?? 0);
            return true;
          });
        },
      };
      return chain;
    },
  } as unknown as RedisClient;

  return {
    client,
    ttls,
    get multiExecCalls() {
      return state.multiExecCalls;
    },
  };
}

describe('RateLimiter', () => {
  let dateNowSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dateNowSpy = spyOn(Date, 'now').mockReturnValue(FROZEN_NOW_MS);
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('enforces remote-address, channel, and message limits in single MULTI batches, sets exact bucket keys/TTLs, and logs only on first overflow', async () => {
    const fake = createInMemoryCounterRedis();
    const limiter = new RateLimiter(fake.client);

    // Remote-address limit: false up to maxOperations, true after, logs only on maxOperations + 1
    const addrResults: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      addrResults.push(
        await limiter.hasExceededRemoteAddressRateAsync('192.0.2.1', {
          maxOperations: 2,
          intervalSeconds: 60,
        }),
      );
    }
    expect(addrResults).toEqual([false, false, true, true]);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0]?.[0])).toContain(
      `remoteAddress[192.0.2.1] redisKey[snackpub:rate:remoteAddr:192.0.2.1:${BUCKET_60S}]`,
    );

    // Channel limit
    const chanOpts = { maxOperations: 1, intervalSeconds: 30 };
    expect(await limiter.hasExceededChannelsRateAsync('192.0.2.1', 'sock-1', chanOpts)).toBe(false);
    expect(await limiter.hasExceededChannelsRateAsync('192.0.2.1', 'sock-1', chanOpts)).toBe(true);
    expect(fake.ttls.get(`snackpub:rate:channels:sock-1:${BUCKET_30S}`)).toBe(30);

    // Message dosPrevention and fairUsage windows execute in one MULTI and trigger independently
    const beforeExecs = fake.multiExecCalls;
    const optsDos = {
      dosPrevention: { maxOperations: 1, intervalSeconds: 1 },
      fairUsage: { maxOperations: 10, intervalSeconds: 60 },
    };
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.2', 'sock-a', optsDos)).toBe(false);
    expect(fake.multiExecCalls).toBe(beforeExecs + 1);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.2', 'sock-a', optsDos)).toBe(true);

    const optsFair = {
      dosPrevention: { maxOperations: 10, intervalSeconds: 1 },
      fairUsage: { maxOperations: 1, intervalSeconds: 60 },
    };
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.3', 'sock-b', optsFair)).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.3', 'sock-b', optsFair)).toBe(true);

    // Simultaneous overflow logs both windows without short-circuiting
    logSpy.mockClear();
    const optsBoth = {
      dosPrevention: { maxOperations: 1, intervalSeconds: 1 },
      fairUsage: { maxOperations: 1, intervalSeconds: 60 },
    };
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.4', 'sock-c', optsBoth)).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.4', 'sock-c', optsBoth)).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(2);
    const overflowLogs = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(overflowLogs).toContain(`messagesDosPrevention:sock-c:${BUCKET_1S}`);
    expect(overflowLogs).toContain(`messagesFairUsage:sock-c:${BUCKET_60S}`);

    // Default options write exact fixed-window keys and TTLs; null Redis replies coalesce to 0
    expect(await limiter.hasExceededRemoteAddressRateAsync('192.0.2.9')).toBe(false);
    expect(await limiter.hasExceededChannelsRateAsync('192.0.2.9', 'sock-d')).toBe(false);
    expect(await limiter.hasExceededMessagesRateAsync('192.0.2.9', 'sock-d')).toBe(false);
    expect(fake.ttls.get(`snackpub:rate:remoteAddr:192.0.2.9:${BUCKET_60S}`)).toBe(60);
    expect(fake.ttls.get(`snackpub:rate:channels:sock-d:${BUCKET_60S}`)).toBe(60);
    expect(fake.ttls.get(`snackpub:rate:messagesDosPrevention:sock-d:${BUCKET_1S}`)).toBe(1);
    expect(fake.ttls.get(`snackpub:rate:messagesFairUsage:sock-d:${BUCKET_60S}`)).toBe(60);

    const { client: nullClient } = createInMemoryCounterRedis(() => null);
    expect(await new RateLimiter(nullClient).hasExceededRemoteAddressRateAsync('192.0.2.10')).toBe(
      false,
    );
  });
});
