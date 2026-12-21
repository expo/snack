import type { createClient } from 'redis';

export type RedisClient = ReturnType<typeof createClient>;

export interface RateLimitWindow {
  maxOperations: number;
  intervalSeconds: number;
}

export default class RateLimiter {
  constructor(private readonly redisClient: RedisClient) {}

  public hasExceededRemoteAddressRateAsync(
    remoteAddress: string,
    options: RateLimitWindow = { maxOperations: 30, intervalSeconds: 60 },
  ): Promise<boolean> {
    return this.hasExceededLimitsAsync(remoteAddress, [
      { key: `remoteAddr:${remoteAddress}`, options },
    ]);
  }

  public hasExceededMessagesRateAsync(
    remoteAddress: string,
    socketId: string,
    options?: {
      dosPrevention?: RateLimitWindow;
      fairUsage?: RateLimitWindow;
    },
  ): Promise<boolean> {
    return this.hasExceededLimitsAsync(remoteAddress, [
      {
        key: `messagesDosPrevention:${socketId}`,
        options: options?.dosPrevention ?? { maxOperations: 600, intervalSeconds: 1 },
      },
      {
        key: `messagesFairUsage:${socketId}`,
        options: options?.fairUsage ?? { maxOperations: 6000, intervalSeconds: 60 },
      },
    ]);
  }

  public hasExceededChannelsRateAsync(
    remoteAddress: string,
    socketId: string,
    options: RateLimitWindow = { maxOperations: 30, intervalSeconds: 60 },
  ): Promise<boolean> {
    return this.hasExceededLimitsAsync(remoteAddress, [{ key: `channels:${socketId}`, options }]);
  }

  private async hasExceededLimitsAsync(
    remoteAddress: string,
    checks: { key: string; options: RateLimitWindow }[],
  ): Promise<boolean> {
    const multi = this.redisClient.multi();
    const entries = checks.map(({ key, options }) => {
      const redisKey = createRedisKey(key, options.intervalSeconds);
      multi.incr(redisKey).expire(redisKey, options.intervalSeconds);
      return { redisKey, maxOperations: options.maxOperations };
    });

    const replies = await multi.exec();
    let exceeded = false;
    for (let i = 0; i < entries.length; i++) {
      const count = parseInt(replies[i * 2]?.toString() ?? '0', 10);
      if (count === entries[i].maxOperations + 1) {
        // Log only once when crossing the limit
        console.log(
          `[RateLimiter] exceeding limits - remoteAddress[${remoteAddress}] redisKey[${entries[i].redisKey}]`,
        );
      }
      if (count > entries[i].maxOperations) {
        exceeded = true;
      }
    }
    return exceeded;
  }
}

function createRedisKey(key: string, intervalSeconds: number): string {
  // Fixed-window bucket so hits do not extend the expiration window
  const intervalIndex = Math.floor(Date.now() / 1000 / intervalSeconds);
  return `snackpub:rate:${key}:${intervalIndex}`;
}
