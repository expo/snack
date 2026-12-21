import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';
import { createClient } from 'redis';
import { Server, Socket } from 'socket.io';

import Env from './Env';
import { createHttpEndpointsListener } from './HttpEndpoints';
import { getRemoteAddress } from './NetworkUtils';
import RateLimiter from './RateLimiter';
import { bindRedisAdapterAsync } from './RedisAdapter';
import type {
  ClientToServerEvents,
  InterServerEvents,
  NullableRedisClientType,
  RedisClientType,
  ServerToClientEvents,
  SocketData,
} from './types';

const debug = require('debug')('snackpub');

const REDIS_RECONNECT_MAX_RETRIES = 60;
const REDIS_RECONNECT_RETRY_DELAY_MS = 1000;
const TERMINATE_DISCONNECT_DELAY_MS = 3000;

export interface SnackpubServerOptions {
  port?: number;
  host?: string;
  redisURL?: string;
  nodeEnv?: 'production' | 'development';
  redisReconnectMaxRetries?: number;
  redisReconnectRetryDelayMs?: number;
  terminateDisconnectDelayMs?: number;
  createRedisClient?: (options: Parameters<typeof createClient>[0]) => RedisClientType;
}

export interface SnackpubServer {
  httpServer: http.Server;
  io: Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
  redisClients: NullableRedisClientType[];
  port: number;
  closeAsync: () => Promise<void>;
}

export async function startServerAsync(
  options: SnackpubServerOptions = {},
): Promise<SnackpubServer> {
  const port = options.port ?? Env.port;
  const redisURL = options.redisURL;
  const nodeEnv = options.nodeEnv;
  const redisReconnectMaxRetries = options.redisReconnectMaxRetries ?? REDIS_RECONNECT_MAX_RETRIES;
  const redisReconnectRetryDelayMs =
    options.redisReconnectRetryDelayMs ?? REDIS_RECONNECT_RETRY_DELAY_MS;
  const terminateDisconnectDelayMs =
    options.terminateDisconnectDelayMs ?? TERMINATE_DISCONNECT_DELAY_MS;
  const createRedisClient = options.createRedisClient ?? createClient;

  if (nodeEnv === 'production') {
    assert(redisURL, 'Redis must be configured');
  }

  const redisClients: NullableRedisClientType[] = [null, null];
  const httpServer = http.createServer(createHttpEndpointsListener(redisClients));
  const io = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(
    httpServer,
    {
      serveClient: false,
    },
  );

  let shutdownPromise: Promise<void> | null = null;
  const closeAsync = (): Promise<void> => {
    // Share one shutdown promise so concurrent signals and Redis failures close once
    shutdownPromise ??= shutdownAsync(io, redisClients);
    return shutdownPromise;
  };

  let rateLimiter: RateLimiter | null = null;
  if (redisURL) {
    const redisClient = createRedisClient({
      url: redisURL,
      socket: {
        reconnectStrategy: (retries: number) => {
          if (retries >= redisReconnectMaxRetries) {
            void closeAsync();
            return false;
          }
          return redisReconnectRetryDelayMs;
        },
      },
    });
    await redisClient.connect();

    const redisSubscriptionClient = await bindRedisAdapterAsync(io, redisClient);
    redisClients[0] = redisClient;
    redisClients[1] = redisSubscriptionClient;
    rateLimiter = new RateLimiter(redisClient);
    registerRedisClientErrorHandlers(redisClients, redisURL, redisReconnectRetryDelayMs);
  }

  io.on('connection', async (socket) => {
    const remoteAddress = getRemoteAddress(socket.request) ?? 'UNKNOWN';
    console.log(`New connection from ${remoteAddress}`);

    if (await rateLimiter?.hasExceededRemoteAddressRateAsync(remoteAddress)) {
      terminateSocket(socket, 'Too many requests.', terminateDisconnectDelayMs);
    }

    socket.on('message', async (data) => {
      if (await rateLimiter?.hasExceededMessagesRateAsync(remoteAddress, socket.id)) {
        terminateSocket(socket, 'Too many messages.', terminateDisconnectDelayMs);
      }

      const { channel, message, sender } = data;
      socket.to(channel).emit('message', { channel, message, sender });
    });

    socket.on('subscribeChannel', async (data) => {
      debug('onSubscribeChannel', data);
      if (await rateLimiter?.hasExceededChannelsRateAsync(remoteAddress, socket.id)) {
        terminateSocket(socket, 'Too many channels.', terminateDisconnectDelayMs);
      }

      const { channel, sender } = data;
      socket.join(channel);
      socket.data.deviceId = sender;
      debug('joinChannel', { channel, sender });
      socket.to(channel).emit('joinChannel', { channel, sender });
    });

    socket.on('unsubscribeChannel', (data) => {
      debug('onUnsubscribeChannel', data);
      const { channel, sender } = data;
      socket.leave(channel);
      debug('leaveChannel', { channel, sender });
      socket.to(channel).emit('leaveChannel', { channel, sender });
    });

    socket.on('disconnecting', () => {
      const sender = socket.data.deviceId;
      if (!sender) {
        return;
      }
      for (const channel of socket.rooms) {
        if (channel === socket.id) {
          // Skip Socket.IO's implicit per-socket room when broadcasting leaveChannel
          continue;
        }
        debug('leaveChannel', { channel, sender });
        socket.to(channel).emit('leaveChannel', { channel, sender });
      }
    });
  });

  await listenAsync(httpServer, port, options.host);
  const address = httpServer.address() as AddressInfo | null;

  return {
    httpServer,
    io,
    redisClients,
    port: address?.port ?? port,
    closeAsync,
  };
}

function listenAsync(httpServer: http.Server, port: number, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
}

function registerShutdownHandlers(closeAsync: () => Promise<void>): void {
  const shutdownSignals: NodeJS.Signals[] = [
    'SIGHUP',
    'SIGINT',
    'SIGTERM',
    'SIGUSR2', // Nodemon restart signal
  ];

  for (const signal of shutdownSignals) {
    process.once(signal, (receivedSignal: NodeJS.Signals) => {
      console.log(
        `Received ${receivedSignal}; the HTTP server is shutting down and draining existing connections`,
      );
      void closeAsync();
    });
  }
}

function registerRedisClientErrorHandlers(
  redisClients: NullableRedisClientType[],
  redisURL: string | undefined,
  retryDelayMs: number,
): void {
  for (const redisClient of redisClients) {
    redisClient?.on('error', (e) => {
      // node-redis emits errors even while reconnecting; reconnectStrategy governs shutdown
      debug('Redis client error', e);
    });
    redisClient?.on('reconnecting', () => {
      debug(`Reconnecting to Redis server in ${retryDelayMs}ms - redisURL[${redisURL}]`);
    });
  }
}

async function shutdownAsync(
  server: Server,
  redisClients: NullableRedisClientType[],
): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close((e) => {
      if (e) {
        console.error('Failed to close server', e);
      }
      resolve();
    });
  });
  await Promise.all(redisClients.map((redisClient) => redisClient?.quit()));
}

function terminateSocket(
  socket: Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>,
  reason: string,
  disconnectDelayMs: number,
): void {
  let timeoutHandler: NodeJS.Timeout | null = null;
  socket.once('disconnect', () => {
    if (timeoutHandler != null) {
      clearTimeout(timeoutHandler);
      timeoutHandler = null;
    }
  });

  socket.emit('terminate', reason);

  // Force-disconnect clients that ignore the terminate message after the grace window
  timeoutHandler = setTimeout(() => {
    if (socket.connected) {
      socket.disconnect(true);
    }
  }, disconnectDelayMs);
}

if (require.main === module) {
  startServerAsync({
    port: Env.port,
    redisURL: Env.redisURL,
    nodeEnv: Env.nodeEnv,
  })
    .then((server) => {
      registerShutdownHandlers(server.closeAsync);
    })
    .catch((e) => {
      console.error('Uncaught Error', e);
      process.exit(1);
    });
}
