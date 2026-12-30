import type { IncomingMessage, Server } from 'http';
import type { Socket } from 'net';

// Counted in the shutdown budget in deploy/base/deployment.yaml
const CLOSE_TIMEOUT_MS = 2_000;
const configuredServers = new WeakSet<Server>();

type NodeHttpServer = Server & {
  maxRequestsPerSocket: number;
};

/**
 * Closes each connection in stages after its response so clients reconnect instead of holding idle
 * sockets open. New requests are still accepted until the server closes. Calling this again on the
 * same server is harmless.
 */
export function endConnectionsAfterNextResponse(server: Server): void {
  if (configuredServers.has(server)) {
    return;
  }
  configuredServers.add(server);
  // Make Node ignore HTTP/1.1 requests sent after we announce the close
  (server as NodeHttpServer).maxRequestsPerSocket = 1;

  server.prependListener('request', (request, response) => {
    // Set `shouldKeepAlive` to false because Koa clears headers on errors. Node calls
    // `socket.destroySoon()` from `resOnFinish` for the final response (`lib/_http_server.js`).
    response.shouldKeepAlive = false;
    (request.socket as Socket & { destroySoon: () => void }).destroySoon = (): void => {
      closeInStages(request);
    };
  });
}

/**
 * Closes our side of the connection and gives the client time to close its side. When we respond
 * before the whole request body arrives, closing both sides at once can reset the connection, and
 * the client can lose the response: https://www.rfc-editor.org/rfc/rfc9112.html#section-9.6
 */
function closeInStages(request: IncomingMessage): void {
  const { socket } = request;
  if (socket.destroyed) {
    return;
  }
  socket.end();
  // Discard the rest of the body, which a handler may have left paused or piped to a paused stream.
  // Closing a socket that has unread data resets the connection.
  request.unpipe();
  request.resume();
  const timeout = setTimeout(() => {
    socket.destroy();
  }, CLOSE_TIMEOUT_MS);
  socket.once('close', () => {
    clearTimeout(timeout);
  });
}

/**
 * Stops accepting connections and resolves once every open connection has closed.
 */
export async function closeServerAsync(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    // Ignore `ERR_SERVER_NOT_RUNNING`, which occurs if the server never listened or already closed
    server.close(() => {
      resolve();
    });
  });
}
