import type { Env } from './env.js';

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
};

/**
 * Serve immutable bundles and assets directly from R2 (`BUNDLES_BUCKET`),
 * including HTTP 302 redirects for `@latest` aliases.
 *
 * Matches Snack Runtime's fetch pattern:
 *   GET <origin>/cdn/<handle>-<platform>/bundle.js
 *   GET <origin>/cdn/<handle>-<platform>/assets/<filename>
 *   (or direct `/<handle>-<platform>/bundle.js` when mounted on a dedicated CDN hostname)
 */
export async function handleCdnRequest(
  request: Request,
  env: Env,
  rawObjectKey: string,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });
  }

  let objectKey: string;
  try {
    objectKey = decodeURIComponent(rawObjectKey).replace(/^\/+/, '');
  } catch {
    return new Response('Bad Request', { status: 400, headers: CORS_HEADERS });
  }

  if (!objectKey || objectKey.includes('..') || objectKey.includes('\\') || objectKey.includes('\0')) {
    return new Response('Invalid object key', { status: 400, headers: CORS_HEADERS });
  }

  // Handle HEAD separately for fast cache probes
  if (request.method === 'HEAD') {
    const head = await env.BUNDLES_BUCKET.head(objectKey);
    if (!head) {
      return new Response(null, { status: 404, headers: CORS_HEADERS });
    }
    if (head.customMetadata?.redirectTo) {
      const origin = new URL(request.url).origin;
      return new Response(null, {
        status: 302,
        headers: {
          ...CORS_HEADERS,
          location: `${origin}/cdn/${head.customMetadata.redirectTo}`,
          'cache-control': 'no-cache',
        },
      });
    }
    const headers = new Headers(CORS_HEADERS);
    head.writeHttpMetadata(headers);
    headers.set('etag', head.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const object = await env.BUNDLES_BUCKET.get(objectKey, {
    onlyIf: request.headers,
  });

  if (!object) {
    return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
  }

  // Handle `@latest` redirect markers
  if (object.customMetadata?.redirectTo) {
    const origin = new URL(request.url).origin;
    return new Response(null, {
      status: 302,
      headers: {
        ...CORS_HEADERS,
        location: `${origin}/cdn/${object.customMetadata.redirectTo}`,
        'cache-control': 'no-cache',
      },
    });
  }

  const headers = new Headers(CORS_HEADERS);
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'public, max-age=31536000, immutable');
  }

  // `onlyIf` conditional match returns an R2Object without `body`
  if (!('body' in object) || !object.body) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(object.body, { status: 200, headers });
}
