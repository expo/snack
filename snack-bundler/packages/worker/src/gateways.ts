import { WorkerEntrypoint } from 'cloudflare:workers';

import { isValidNpmPackageName, type Platform } from '@snack-bundler/shared';

import type { ArtifactUploadProps, Env } from './env.js';

const MAX_TARBALL_BYTES = 100 * 1024 * 1024;
const MAX_SINGLE_ARTIFACT_BYTES = 25 * 1024 * 1024;

/** Matches `/pkg/-/pkg-1.0.0.tgz` or `/@scope/pkg/-/pkg-1.0.0.tgz`. */
const VALID_TARBALL_PATH_RE =
  /^\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+\/-\/[a-z0-9._-]+\.tgz$/i;

/** Matches `bundle.js` or `assets/<safe-name>.<ext>`. Never allows `.done` or `..`. */
const VALID_ARTIFACT_REL_PATH_RE =
  /^(?:bundle\.js|assets\/[a-z0-9_@.-]+\.(?:bmp|gif|jpg|jpeg|png|svg|webp|mp4|ttf|otf))$/;

const CONTENT_TYPES: Record<string, string> = {
  js: 'application/javascript; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

function getSafeContentType(relPath: string): string {
  const dot = relPath.lastIndexOf('.');
  const ext = dot === -1 ? '' : relPath.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

export function validateTarballPathname(pathname: string): boolean {
  if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) {
    return false;
  }
  return VALID_TARBALL_PATH_RE.test(pathname);
}

export function validateArtifactRelativePath(relPath: string): boolean {
  if (relPath.includes('..') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  return VALID_ARTIFACT_REL_PATH_RE.test(relPath);
}

/**
 * Outbound HTTP gateway exposed to the airgapped BundlerContainer at
 * `http://npm-proxy.internal`. Enforces a strict upstream allowlist and caches
 * immutable npm tarballs in R2 (`NPM_CACHE_BUCKET`) for fast repeated builds.
 */
export class NpmRegistryGateway extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const url = new URL(request.url);
    const registryBase = (this.env.NPM_REGISTRY_URL ?? 'https://registry.npmjs.org').replace(
      /\/$/,
      '',
    );
    const expoApiBase = (this.env.EXPO_API_URL ?? 'https://api.expo.dev').replace(/\/$/, '');

    // 1. Abbreviated package metadata: GET /meta/<encodedPkgName>
    if (url.pathname.startsWith('/meta/')) {
      const encodedName = url.pathname.slice('/meta/'.length);
      let pkgName: string;
      try {
        pkgName = decodeURIComponent(encodedName);
      } catch {
        return new Response('Invalid package name encoding', { status: 400 });
      }
      if (!isValidNpmPackageName(pkgName)) {
        return new Response('Invalid package name', { status: 400 });
      }

      const upstreamPath = pkgName.startsWith('@')
        ? `@${encodeURIComponent(pkgName.slice(1))}`
        : encodeURIComponent(pkgName);
      const upstreamUrl = `${registryBase}/${upstreamPath}`;

      const upstream = await fetch(upstreamUrl, {
        headers: {
          Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
        },
        cf: {
          cacheEverything: true,
          cacheTtl: 3600,
        },
      });

      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
        },
      });
    }

    // 2. Immutable npm tarball: GET /tarball/<validatedNpmPath>
    if (url.pathname.startsWith('/tarball/')) {
      const tarballPath = url.pathname.slice('/tarball'.length);
      if (!validateTarballPathname(tarballPath)) {
        return new Response('Disallowed tarball path', { status: 403 });
      }

      const r2Key = `tarballs${tarballPath}`;
      const cached = await this.env.NPM_CACHE_BUCKET.get(r2Key);
      if (cached) {
        return new Response(cached.body, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }

      const upstream = await fetch(`${registryBase}${tarballPath}`);
      if (!upstream.ok || !upstream.body) {
        return new Response('Failed to fetch tarball', { status: upstream.status });
      }

      const contentLengthHeader = upstream.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > MAX_TARBALL_BYTES) {
          return new Response('Tarball exceeds 100 MiB limit', { status: 413 });
        }
      }

      // Tee stream so the container receives bytes immediately while R2 caches the tarball
      const [toContainer, toCache] = upstream.body.tee();
      this.ctx.waitUntil(
        this.env.NPM_CACHE_BUCKET.put(r2Key, toCache, {
          httpMetadata: { contentType: 'application/octet-stream' },
        }).catch(() => {
          // Best-effort cache write
        }),
      );

      return new Response(toContainer, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }

    // 3. Expo SDK bundled native module versions: GET /sdk-modules/<sdkVersion>
    if (url.pathname.startsWith('/sdk-modules/')) {
      const sdkVersion = url.pathname.slice('/sdk-modules/'.length);
      if (!/^\d+\.\d+\.\d+$/.test(sdkVersion)) {
        return new Response('Invalid sdkVersion', { status: 400 });
      }

      const upstream = await fetch(`${expoApiBase}/v2/sdks/${sdkVersion}/native-modules`, {
        cf: {
          cacheEverything: true,
          cacheTtl: 3600,
        },
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response('Forbidden outbound destination', { status: 403 });
  }
}

/**
 * Outbound HTTP sink exposed to the airgapped BundlerContainer at
 * `http://artifact-sink.internal`. Strictly scoped via `ctx.props` to a single
 * build handle and allowed platform list; cannot write `.done` or `@latest` keys.
 */
export class ArtifactUploadGateway extends WorkerEntrypoint<Env, ArtifactUploadProps> {
  private uploadedFiles = 0;
  private uploadedBytes = 0;

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== 'PUT') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const props = this.ctx.props;
    if (!props?.handle || !Array.isArray(props.allowedPlatforms)) {
      return new Response('Missing gateway scope props', { status: 500 });
    }

    const url = new URL(request.url);
    const trimmed = url.pathname.replace(/^\/+/, '');
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx <= 0) {
      return new Response('Expected /<platform>/<relativePath>', { status: 400 });
    }

    const platform = trimmed.slice(0, slashIdx) as Platform;
    const relPath = trimmed.slice(slashIdx + 1);

    if (!props.allowedPlatforms.includes(platform)) {
      return new Response(`Platform "${platform}" not permitted for this build`, { status: 403 });
    }
    if (!validateArtifactRelativePath(relPath)) {
      return new Response(`Disallowed artifact path "${relPath}"`, { status: 403 });
    }

    if (this.uploadedFiles + 1 > props.maxFiles) {
      return new Response('Exceeded maximum artifact file count', { status: 413 });
    }

    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_SINGLE_ARTIFACT_BYTES) {
      return new Response('Single artifact exceeds 25 MiB limit', { status: 413 });
    }
    if (this.uploadedBytes + body.byteLength > props.maxTotalBytes) {
      return new Response('Build exceeded total artifact size limit', { status: 413 });
    }

    this.uploadedFiles += 1;
    this.uploadedBytes += body.byteLength;

    const r2Key = `${props.handle}-${platform}/${relPath}`;
    await this.env.BUNDLES_BUCKET.put(r2Key, body, {
      httpMetadata: {
        contentType: getSafeContentType(relPath),
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });

    return new Response(JSON.stringify({ ok: true, key: r2Key, size: body.byteLength }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
}
