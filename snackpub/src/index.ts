import { Server as Engine, type WebSocketData } from '@socket.io/bun-engine';
import { createAdapter } from '@socket.io/redis-adapter';
import process from 'node:process';
import { createClient } from 'redis';
import { Server, Socket } from 'socket.io';

import { getRemoteAddress, handleHttpRequest } from './http';
import RateLimiter, { type RedisClient } from './RateLimiter';

const debug = require('debug')('snackpub');

const DEFAULT_PORT = 3013;
const REDIS_RECONNECT_MAX_RETRIES = 60;
const REDIS_RECONNECT_RETRY_DELAY_MS = 1000;
const TERMINATE_DISCONNECT_DELAY_MS = 3000;

export interface ServerToClientEvents {
  message: (data: { channel: string; message: object; sender: string }) => void;
  joinChannel: (data: { channel: string; sender: string }) => void;
  leaveChannel: (data: { channel: string; sender: string }) => void;
  terminate: (reason: string) => void;
}

export interface ClientToServerEvents {
  message: (data: { channel: string; message: object; sender: string }) => void;
  subscribeChannel: (data: { channel: string; sender: string }) => void;
  unsubscribeChannel: (data: { channel: string; sender: string }) => void;
}

export interface SocketData {
  deviceId: string;
}

type SnackpubIO = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;
type SnackpubSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export interface SnackpubServerOptions {
  port?: number;
  host?: string;
  redisURL?: string;
  nodeEnv?: 'production' | 'development';
  redisReconnectMaxRetries?: number;
  redisReconnectRetryDelayMs?: number;
  terminateDisconnectDelayMs?: number;
  createRedisClient?: (options: Parameters<typeof createClient>[0]) => RedisClient;
}

export interface SnackpubServer {
  server: Bun.Server<WebSocketData>;
  io: SnackpubIO;
  redisClients: RedisClient[];
  port: number;
  closeAsync: () => Promise<void>;
}

export async function startServerAsync(
  options: SnackpubServerOptions = {},
): Promise<SnackpubServer> {
  const port = options.port ?? DEFAULT_PORT;
  const redisURL = options.redisURL;
  const redisReconnectMaxRetries = options.redisReconnectMaxRetries ?? REDIS_RECONNECT_MAX_RETRIES;
  const redisReconnectRetryDelayMs =
    options.redisReconnectRetryDelayMs ?? REDIS_RECONNECT_RETRY_DELAY_MS;
  const terminateDisconnectDelayMs =
    options.terminateDisconnectDelayMs ?? TERMINATE_DISCONNECT_DELAY_MS;
  const createRedisClient = options.createRedisClient ?? createClient;

  if (options.nodeEnv === 'production' && !redisURL) {
    throw new Error('Redis must be configured');
  }

  const redisClients: RedisClient[] = [];
  const engine = new Engine({ path: '/socket.io/' });
  const io: SnackpubIO = new Server({ serveClient: false });

  // Capture Bun's socket IP in fetch() before server.upgrade(req) detaches the request from its socket
  const requestAddresses = new WeakMap<Request, string>();
  const peerAddresses = new WeakMap<object, string>();
  engine.on('connection', (conn, req) => {
    const ip = requestAddresses.get(req);
    if (ip) {
      peerAddresses.set(conn.request, ip);
    }
  });
  io.bind(engine);

  let server: Bun.Server<WebSocketData> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  const closeAsync = (): Promise<void> => {
    // Share one shutdown promise so concurrent signals and Redis failures close once
    shutdownPromise ??= shutdownAsync(io, server, redisClients);
    return shutdownPromise;
  };

  const engineHandler = engine.handler();
  const isReady = (): boolean => redisClients.every((client) => client.isReady);

  try {
    const redisClient = redisURL
      ? await connectRedisAsync({
          io,
          redisURL,
          redisClients,
          createRedisClient,
          reconnectMaxRetries: redisReconnectMaxRetries,
          reconnectRetryDelayMs: redisReconnectRetryDelayMs,
          closeAsync,
        })
      : null;

    registerSocketHandlers({
      io,
      redisClient,
      peerAddresses,
      terminateDisconnectDelayMs,
    });

    server = Bun.serve<WebSocketData>({
      port,
      hostname: options.host,
      idleTimeout: engineHandler.idleTimeout,
      maxRequestBodySize: engineHandler.maxRequestBodySize,
      websocket: engineHandler.websocket,
      fetch(req, bunServer) {
        const url = URL.parse(req.url);
        if (!url) {
          return new Response(null, { status: 400 });
        }
        const { pathname } = url;
        if (pathname === '/socket.io/' || pathname === '/socket.io') {
          if (!url.searchParams.get('sid')) {
            const ip = bunServer.requestIP(req)?.address;
            if (ip) {
              requestAddresses.set(req, ip);
            }
          }
          return engine.handleRequest(req, bunServer);
        }
        return handleHttpRequest(req, url, isReady);
      },
    });
  } catch (e) {
    await closeAsync();
    throw e;
  }

  return {
    server,
    io,
    redisClients,
    port: server.port ?? port,
    closeAsync,
  };
}

async function connectRedisAsync(params: {
  io: SnackpubIO;
  redisURL: string;
  redisClients: RedisClient[];
  createRedisClient: NonNullable<SnackpubServerOptions['createRedisClient']>;
  reconnectMaxRetries: number;
  reconnectRetryDelayMs: number;
  closeAsync: () => Promise<void>;
}): Promise<RedisClient> {
  const {
    io,
    redisURL,
    redisClients,
    createRedisClient,
    reconnectMaxRetries,
    reconnectRetryDelayMs,
    closeAsync,
  } = params;

  const redisClient = createRedisClient({
    url: redisURL,
    socket: {
      reconnectStrategy: (retries: number) => {
        if (retries >= reconnectMaxRetries) {
          void closeAsync().catch((e) => {
            debug('Error during shutdown after Redis reconnect exhaustion', e);
          });
          return false;
        }
        return reconnectRetryDelayMs;
      },
    },
  });
  // Register each client before connecting so a failed startup closes it
  registerRedisClientErrorHandlers(redisClient, redisURL, reconnectRetryDelayMs);
  redisClients.push(redisClient);
  await redisClient.connect();

  const redisSubscriptionClient = redisClient.duplicate();
  registerRedisClientErrorHandlers(redisSubscriptionClient, redisURL, reconnectRetryDelayMs);
  redisClients.push(redisSubscriptionClient);
  await redisSubscriptionClient.connect();

  io.adapter(createAdapter(redisClient, redisSubscriptionClient, { key: 'snackpub' }));
  console.log('[RedisAdapter] Using redis adapter.');

  return redisClient;
}

function registerSocketHandlers(params: {
  io: SnackpubIO;
  redisClient: RedisClient | null;
  peerAddresses: WeakMap<object, string>;
  terminateDisconnectDelayMs: number;
}): void {
  const { io, redisClient, peerAddresses, terminateDisconnectDelayMs } = params;
  const rateLimiter = redisClient ? new RateLimiter(redisClient) : null;
  const broadcastTo = (socket: SnackpubSocket, channel: string): ReturnType<SnackpubSocket['to']> =>
    // Skip RedisAdapter.publish() while Redis is disconnected so unawaited publishes never reject
    redisClient && !redisClient.isReady ? socket.local.to(channel) : socket.to(channel);

  io.on('connection', (socket) => {
    const remoteAddress =
      getRemoteAddress(socket.request.headers, peerAddresses.get(socket.request)) ?? 'UNKNOWN';
    console.log(`New connection from ${remoteAddress}`);

    let terminated = false;
    const terminate = (reason: string): void => {
      if (terminated) {
        return;
      }
      terminated = true;
      terminateSocket(socket, reason, terminateDisconnectDelayMs);
    };

    // Register listeners synchronously and serialize per-socket events behind the connection
    // rate-limit check so early subscribeChannel/message packets are never dropped or reordered
    let eventQueue: Promise<void> = rateLimiter
      ? checkRateLimitAsync(
          () => rateLimiter.hasExceededRemoteAddressRateAsync(remoteAddress),
          'connection',
        ).then((exceeded) => {
          if (exceeded && socket.connected) {
            terminate('Too many requests.');
          }
        })
      : Promise.resolve();

    const enqueueEvent = (
      handler: () => void,
      rateCheck?: {
        operation: string;
        reason: string;
        check: (limiter: RateLimiter) => Promise<boolean>;
      },
    ): void => {
      if (terminated || !socket.connected) {
        return;
      }
      eventQueue = eventQueue.then(async () => {
        if (terminated || !socket.connected) {
          return;
        }
        try {
          if (
            rateLimiter &&
            rateCheck &&
            (await checkRateLimitAsync(() => rateCheck.check(rateLimiter), rateCheck.operation))
          ) {
            terminate(rateCheck.reason);
            return;
          }
          if (terminated || !socket.connected) {
            return;
          }
          handler();
        } catch (e) {
          debug('Socket event handler error', e);
        }
      });
    };

    socket.on('message', (data) => {
      if (!isValidChannelPayload(data)) {
        return;
      }
      enqueueEvent(
        () => {
          const { channel, message, sender } = data;
          broadcastTo(socket, channel).emit('message', { channel, message, sender });
        },
        {
          operation: 'message',
          reason: 'Too many messages.',
          check: (limiter) => limiter.hasExceededMessagesRateAsync(remoteAddress, socket.id),
        },
      );
    });

    socket.on('subscribeChannel', (data) => {
      if (!isValidChannelPayload(data)) {
        return;
      }
      debug('onSubscribeChannel', data);
      enqueueEvent(
        () => {
          const { channel, sender } = data;
          socket.join(channel);
          socket.data.deviceId = sender;
          debug('joinChannel', { channel, sender });
          broadcastTo(socket, channel).emit('joinChannel', { channel, sender });
        },
        {
          operation: 'subscribeChannel',
          reason: 'Too many channels.',
          check: (limiter) => limiter.hasExceededChannelsRateAsync(remoteAddress, socket.id),
        },
      );
    });

    socket.on('unsubscribeChannel', (data) => {
      if (!isValidChannelPayload(data)) {
        return;
      }
      enqueueEvent(() => {
        debug('onUnsubscribeChannel', data);
        const { channel, sender } = data;
        socket.leave(channel);
        debug('leaveChannel', { channel, sender });
        broadcastTo(socket, channel).emit('leaveChannel', { channel, sender });
      });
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
        broadcastTo(socket, channel).emit('leaveChannel', { channel, sender });
      }
    });
  });
}

function registerShutdownHandlers(closeAsync: () => Promise<void>): void {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    process.once(signal, (receivedSignal) => {
      console.log(
        `Received ${receivedSignal}; the HTTP server is shutting down and draining existing connections`,
      );
      void closeAsync().catch((e) => {
        console.error('Error during shutdown', e);
        process.exit(1);
      });
    });
  }
}

function registerRedisClientErrorHandlers(
  redisClient: RedisClient,
  redisURL: string,
  retryDelayMs: number,
): void {
  redisClient.on('error', (e) => {
    // node-redis emits errors even while reconnecting; reconnectStrategy governs shutdown
    debug('Redis client error', e);
  });
  redisClient.on('reconnecting', () => {
    debug(`Reconnecting to Redis server in ${retryDelayMs}ms - redisURL[${redisURL}]`);
  });
}

async function shutdownAsync(
  io: SnackpubIO,
  server: Bun.Server<WebSocketData> | null,
  redisClients: RedisClient[],
): Promise<void> {
  // io.close() synchronously disconnects Socket.IO clients (firing disconnecting/leaveChannel) and closes the engine
  io.close();
  if (server) {
    await server.stop(true);
  }
  await Promise.all(redisClients.map(closeRedisClientAsync));
}

async function closeRedisClientAsync(redisClient: RedisClient): Promise<void> {
  if (!redisClient.isOpen) {
    return;
  }
  if (redisClient.isReady) {
    try {
      await redisClient.quit();
      return;
    } catch (e) {
      debug('Redis quit error during shutdown', e);
    }
  }
  if (redisClient.isOpen) {
    try {
      await redisClient.disconnect();
    } catch (e) {
      debug('Redis disconnect error during shutdown', e);
    }
  }
}

async function checkRateLimitAsync(
  check: () => Promise<boolean>,
  operation: string,
): Promise<boolean> {
  try {
    return await check();
  } catch (e) {
    // Fail open on transient Redis errors so reconnectStrategy can recover without crashing pods
    debug(`RateLimiter error during ${operation}`, e);
    return false;
  }
}

function isValidChannelPayload(data: unknown): data is { channel: string } {
  return (
    data != null &&
    typeof data === 'object' &&
    'channel' in data &&
    typeof (data as { channel: unknown }).channel === 'string' &&
    (data as { channel: string }).channel.length > 0
  );
}

function terminateSocket(socket: SnackpubSocket, reason: string, disconnectDelayMs: number): void {
  socket.emit('terminate', reason);
  if (!socket.connected) {
    return;
  }

  // Force-disconnect clients that ignore the terminate message after the grace window
  const timer = setTimeout(() => {
    if (socket.connected) {
      socket.disconnect(true);
    }
  }, disconnectDelayMs);
  socket.once('disconnect', () => clearTimeout(timer));
}

if (import.meta.main) {
  startServerAsync({
    port: Bun.env.PORT ? parseInt(Bun.env.PORT, 10) : undefined,
    redisURL: Bun.env.REDIS_URL,
    nodeEnv: Bun.env.NODE_ENV as 'production' | 'development' | undefined,
  })
    .then((server) => {
      registerShutdownHandlers(server.closeAsync);
    })
    .catch((e) => {
      console.error('Uncaught Error', e);
      process.exit(1);
    });
}
