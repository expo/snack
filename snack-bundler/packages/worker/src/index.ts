import {
  InvalidRequestError,
  PackageNotFoundError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
  buildHandle,
  findVersion,
  parseRequest,
  resolveDependencies,
  type BundleRequest,
  type BundleResolved,
  type RegistryMetadata,
} from '@snack-bundler/shared';

import { handleCdnRequest } from './cdn.js';
import type { CoordinateRequest } from './coordinator.js';
import type { Env } from './env.js';

export { BundlerContainer } from './container.js';
export { BuildCoordinator } from './coordinator.js';
export { ArtifactUploadGateway, NpmRegistryGateway } from './gateways.js';

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
};

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
    },
  });
}

async function fetchNpmMetadata(
  req: BundleRequest,
  env: Env,
): Promise<RegistryMetadata> {
  const registryBase = (env.NPM_REGISTRY_URL ?? 'https://registry.npmjs.org').replace(/\/$/, '');
  const encodedPath = req.scope
    ? `@${encodeURIComponent(`${req.scope}/${req.id}`)}`
    : encodeURIComponent(req.id);
  const url = `${registryBase}/${encodedPath}`;

  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
    },
    cf: req.bypassMetadataCache
      ? { cacheTtl: 0 }
      : { cacheEverything: true, cacheTtl: 3600 },
  });

  if (res.status === 404) {
    throw new PackageNotFoundError(`Package "${req.qualified}" not found in the registry`);
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch metadata for "${req.qualified}": HTTP ${res.status}`);
  }
  return (await res.json()) as RegistryMetadata;
}

function formatErrorResponse(errorName: string, message: string): Response {
  if (errorName === 'PackageNotFoundError') {
    return textResponse(
      `${message}. The package name may be misspelled, the version may not exist, or the package may have been unpublished.`,
      404,
    );
  }
  if (errorName === 'UnbundleablePackageError' || errorName === 'BuildLimitError') {
    return textResponse(
      `${message}. This package cannot be bundled for the Snack runtime.`,
      422,
    );
  }
  if (errorName === 'UnsupportedVersionPackageError') {
    return textResponse(message, 422);
  }
  return textResponse(message, 500);
}

async function handleBundleRoute(request: Request, env: Env, url: URL): Promise<Response> {
  let parsed: BundleRequest;
  try {
    const suffix = url.pathname.slice('/bundle'.length) + url.search;
    parsed = parseRequest(suffix);
  } catch (err) {
    return textResponse(err instanceof Error ? err.message : 'Bad request', 400);
  }

  try {
    const meta = await fetchNpmMetadata(parsed, env);
    const { version, isLatest } = findVersion(parsed.qualified, meta, parsed.tag);
    const { pkg, dependencies, hash, latestHash } = resolveDependencies(
      meta,
      version,
      isLatest,
      parsed.deep,
    );

    const fullName = parsed.deep ? `${pkg.name}/${parsed.deep}` : pkg.name;
    const handle = buildHandle(fullName, hash);
    const latestHandle = latestHash ? buildHandle(fullName, latestHash) : null;

    // Fast-path R2 cache check (bypasses Durable Object completely on cache hits)
    const missingPlatforms = (
      await Promise.all(
        parsed.platforms.map(async (platform) => {
          const done = await env.BUNDLES_BUCKET.head(`${handle}-${platform}/.done`);
          return done ? null : platform;
        }),
      )
    ).filter((p): p is NonNullable<typeof p> => p !== null);

    if (missingPlatforms.length === 0) {
      const resolved: BundleResolved = {
        name: fullName,
        hash,
        handle,
        version: pkg.version,
        dependencies,
      };
      return jsonResponse(resolved, 200, {
        'cache-control': 'public, max-age=300',
      });
    }

    // Cache miss -> route to deterministic BuildCoordinator Durable Object for single-flight build
    const coordinatorKey = `${handle}:${[...parsed.platforms].sort().join(',')}`;
    const coordinatorId = env.BUILD_COORDINATOR.idFromName(coordinatorKey);
    const coordinator = env.BUILD_COORDINATOR.get(coordinatorId);

    const cdnOrigin = (env.PUBLIC_CDN_ORIGIN ?? url.origin).replace(/\/$/, '');
    const assetBaseUrl = `${cdnOrigin}/cdn/${encodeURIComponent(handle)}`;

    const coordReq: CoordinateRequest = {
      pkg,
      fullName,
      version: pkg.version,
      deep: parsed.deep,
      platforms: parsed.platforms,
      dependencies,
      hash,
      handle,
      latestHandle,
      assetBaseUrl,
      sdkVersion: parsed.sdkVersion,
    };

    const result = await coordinator.coordinate(coordReq);
    if (result.kind === 'error') {
      return formatErrorResponse(result.errorName, result.message);
    }

    return jsonResponse(result.body, 200, {
      'cache-control': 'no-store',
    });
  } catch (err) {
    if (err instanceof InvalidRequestError) {
      return textResponse(err.message, 400);
    }
    if (
      err instanceof PackageNotFoundError ||
      err instanceof UnbundleablePackageError ||
      err instanceof UnsupportedVersionPackageError
    ) {
      return formatErrorResponse(err.name, err.message);
    }
    return textResponse(err instanceof Error ? err.message : 'Internal Server Error', 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === '/status') {
      return textResponse('OK', 200);
    }

    if (url.pathname === '/version') {
      return jsonResponse({ version: env.APP_VERSION ?? 'development' }, 200);
    }

    if (url.pathname.startsWith('/bundle/')) {
      return handleBundleRoute(request, env, url);
    }

    // Direct R2 bundle/asset serving at `/cdn/<handle>-<platform>/bundle.js`
    if (url.pathname.startsWith('/cdn/')) {
      return handleCdnRequest(request, env, url.pathname.slice('/cdn/'.length));
    }

    // Also allow Snack Runtime's direct `${url}/${handle}-${Platform.OS}/bundle.js` pattern
    if (url.pathname.startsWith('/snack-bundler-')) {
      return handleCdnRequest(request, env, url.pathname.slice(1));
    }

    return textResponse('Not Found', 404);
  },
} satisfies ExportedHandler<Env>;
