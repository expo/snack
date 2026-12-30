import { Context } from 'koa';
import fetch from 'node-fetch';
import { URL } from 'url';

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export function getHopByHopHeaders(
  connectionHeader: string | string[] | null | undefined
): Set<string> {
  const headers = new Set(HOP_BY_HOP_HEADERS);
  if (!connectionHeader) {
    return headers;
  }
  const values = Array.isArray(connectionHeader) ? connectionHeader : [connectionHeader];
  for (const value of values) {
    for (const token of value.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) {
        headers.add(normalized);
      }
    }
  }
  return headers;
}

export async function proxyWebPlayer(ctx: Context, url: URL, isLocalhost: boolean): Promise<void> {
  const hopByHopRequestHeaders = getHopByHopHeaders(ctx.request.headers.connection);
  const headers = { ...ctx.request.headers };
  delete headers.cookie;
  delete headers.host;
  for (const name of Object.keys(headers)) {
    if (hopByHopRequestHeaders.has(name.toLowerCase())) {
      delete headers[name];
    }
  }

  try {
    // Disable node-fetch auto-decompression so Content-Encoding and Content-Length stay aligned
    // when streaming the response body to Koa.
    const response = await fetch(url.toString(), {
      headers,
      method: ctx.request.method,
      compress: false,
    });

    const hopByHopResponseHeaders = getHopByHopHeaders(response.headers.get('connection'));
    response.headers.forEach((value, name) => {
      if (hopByHopResponseHeaders.has(name.toLowerCase())) {
        // Let Node choose how long to keep the downstream connection open.
        return;
      }
      ctx.set(name, value);
    });

    const stream = response.body;
    stream.on('error', () => {
      // Unhandled stream errors cause the app to crash.
      // Intercept it, but there is no need to log it
      // as this is already done in `app.on('error')`
    });
    ctx.body = stream;
    ctx.status = response.status;
  } catch (e) {
    if (isLocalhost && e.message.includes('ECONNREFUSED')) {
      ctx.body =
        'Local web-player is not running.\n\nStart it using "expo start" from the "snack/runtime" directory.';
      ctx.status = 200;
      return;
    }
    console.log(e);
    ctx.throw(e);
  }
}
