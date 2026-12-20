import { expect, it, mock } from 'bun:test';

const createClient = mock();
mock.module('redis', () => ({ default: { createClient } }));
mock.module('../../config', () => ({
  default: { redis: { url: 'rediss://127.0.0.1:6379' } },
}));
const { createRedisClient }: typeof import('../redis') = require('../redis');

it('passes the Redis URL and options, none by default, to the client factory', () => {
  const client = {} as import('redis').RedisClient;
  createClient.mockReturnValue(client);
  const options = { connect_timeout: 500 };
  expect(createRedisClient(options)).toBe(client);
  expect(createRedisClient()).toBe(client);
  expect(createClient.mock.calls).toEqual([
    ['rediss://127.0.0.1:6379', options],
    ['rediss://127.0.0.1:6379', {}],
  ]);
});
