import type { RedisClientType } from './types';

interface RateLimiterOptions {
  maxOperations: number;
  intervalSeconds: number;
}

export default class RateLimiter {
  constructor(private readonly redisClient: RedisClientType) {}

  public hasExceededRemoteAddressRateAsync(
    remoteAddress: string,
    options: RateLimiterOptions = { maxOperations: 30, intervalSeconds: 60 },
  ): Promise<boolean> {
    return this.hasExceededKeyAsync(remoteAddress, `remoteAddr:${remoteAddress}`, options);
  }

  public async hasExceededMessagesRateAsync(
    remoteAddress: string,
    socketId: string,
    options?: {
      dosPrevention?: RateLimiterOptions;
      fairUsage?: RateLimiterOptions;
    },
  ): Promise<boolean> {
    const optsDosPrevention = options?.dosPrevention ?? { maxOperations: 600, intervalSeconds: 1 };
    const optsFairUsage = options?.fairUsage ?? { maxOperations: 6000, intervalSeconds: 60 };

    const results = await Promise.all([
      this.hasExceededKeyAsync(
        remoteAddress,
        `messagesDosPrevention:${socketId}`,
        optsDosPrevention,
      ),
      this.hasExceededKeyAsync(remoteAddress, `messagesFairUsage:${socketId}`, optsFairUsage),
    ]);

    return results.some(Boolean);
  }

  public hasExceededChannelsRateAsync(
    remoteAddress: string,
    socketId: string,
    options: RateLimiterOptions = { maxOperations: 30, intervalSeconds: 60 },
  ): Promise<boolean> {
    return this.hasExceededKeyAsync(remoteAddress, `channels:${socketId}`, options);
  }

  private async hasExceededKeyAsync(
    remoteAddress: string,
    key: string,
    options: RateLimiterOptions,
  ): Promise<boolean> {
    const { intervalSeconds } = options;
    const redisKey = this.createRedisKey(key, intervalSeconds);
    const [operations] = await this.redisClient
      .multi()
      .incr(redisKey)
      .expire(redisKey, intervalSeconds)
      .exec();

    const operationsInt = parseInt(operations?.toString() ?? '0', 10);
    if (operationsInt === options.maxOperations + 1) {
      // Log only once when crossing the limit
      console.log(
        `[RateLimiter] exceeding limits - remoteAddress[${remoteAddress}] redisKey[${redisKey}]`,
      );
    }
    return operationsInt > options.maxOperations;
  }

  private createRedisKey(key: string, intervalSeconds: number): string {
    // Fixed-window bucket so hits do not extend the expiration window
    const intervalIndex = Math.floor(Date.now() / 1000 / intervalSeconds);
    return `snackpub:rate:${key}:${intervalIndex}`;
  }
}
