import http from 'node:http';

import {
  BuildLimitError,
  PackageNotFoundError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
  type ContainerBuildResult,
  type ContainerBuildSpec,
} from '@snack-bundler/shared';

import { bundlePackage } from './bundler/bundlePackage.js';
import { GatewayNpmClient } from './vfs/npmResolver.js';

const PORT = Number(process.env.PORT ?? '8080');
const NPM_PROXY_URL = process.env.NPM_PROXY_URL ?? 'http://npm-proxy.internal';
const ARTIFACT_SINK_URL = process.env.ARTIFACT_SINK_URL ?? 'http://artifact-sink.internal';
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;

    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BODY_BYTES) {
        req.destroy(new Error('Request body exceeds 2 MiB limit'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as T);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function uploadArtifactsToSink(
  sinkBaseUrl: string,
  filesByPlatform: Record<string, Record<string, Uint8Array>>,
): Promise<Record<string, string[]>> {
  const uploaded: Record<string, string[]> = {};
  const tasks: Promise<void>[] = [];

  for (const [platform, files] of Object.entries(filesByPlatform)) {
    uploaded[platform] = [];
    for (const [relPath, bytes] of Object.entries(files)) {
      uploaded[platform]!.push(relPath);
      tasks.push(
        (async () => {
          const url = `${sinkBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(platform)}/${relPath}`;
          const res = await fetch(url, {
            method: 'PUT',
            body: Buffer.from(bytes),
            headers: {
              'content-type': relPath.endsWith('.js')
                ? 'application/javascript; charset=utf-8'
                : 'application/octet-stream',
            },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(
              `ArtifactUploadGateway rejected ${platform}/${relPath}: HTTP ${res.status} ${text}`,
            );
          }
        })(),
      );
    }
  }

  await Promise.all(tasks);
  return uploaded;
}

function classifyError(err: unknown): {
  errorName: Extract<ContainerBuildResult, { ok: false }>['errorName'];
  message: string;
} {
  if (err instanceof PackageNotFoundError) {
    return { errorName: 'PackageNotFoundError', message: err.message };
  }
  if (err instanceof UnsupportedVersionPackageError) {
    return { errorName: 'UnsupportedVersionPackageError', message: err.message };
  }
  if (err instanceof UnbundleablePackageError) {
    return { errorName: 'UnbundleablePackageError', message: err.message };
  }
  if (err instanceof BuildLimitError) {
    return { errorName: 'BuildLimitError', message: err.message };
  }
  return {
    errorName: 'Error',
    message: err instanceof Error ? err.message : String(err),
  };
}

export function createBundlerServer(options?: {
  npmProxyUrl?: string;
  artifactSinkUrl?: string;
}): http.Server {
  const npmProxyUrl = options?.npmProxyUrl ?? NPM_PROXY_URL;
  const artifactSinkUrl = options?.artifactSinkUrl ?? ARTIFACT_SINK_URL;

  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('OK');
      return;
    }

    if (req.method === 'POST' && req.url === '/bundle') {
      const totalStart = performance.now();
      try {
        const spec = await readJsonBody<ContainerBuildSpec>(req);
        const client = new GatewayNpmClient(npmProxyUrl);

        const built = await bundlePackage({
          pkg: spec.pkg,
          deep: spec.deep,
          platforms: spec.platforms,
          externalDependencies: spec.externalDependencies,
          assetBaseUrl: spec.assetBaseUrl,
          sdkVersion: spec.sdkVersion,
          client,
        });

        const uploadStart = performance.now();
        const uploadedFiles = await uploadArtifactsToSink(artifactSinkUrl, built.files);
        const uploadMs = Math.round(performance.now() - uploadStart);

        const payload: ContainerBuildResult = {
          ok: true,
          platformsBuilt: built.platformsBuilt,
          files: uploadedFiles,
          timings: {
            resolveMs: built.timings.resolveMs,
            bundleMs: built.timings.bundleMs,
            uploadMs,
            totalMs: Math.round(performance.now() - totalStart),
          },
        };

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        const { errorName, message } = classifyError(err);
        const payload: ContainerBuildResult = { ok: false, errorName, message };
        const status =
          errorName === 'PackageNotFoundError'
            ? 404
            : errorName === 'UnsupportedVersionPackageError' ||
                errorName === 'UnbundleablePackageError' ||
                errorName === 'BuildLimitError'
              ? 422
              : 500;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });
}

// Start HTTP server when executed directly as the Container entrypoint
const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('/server.js') || process.argv[1].endsWith('/server.ts'));

if (isMain) {
  const server = createBundlerServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(JSON.stringify({ level: 'info', msg: 'snack-bundler container ready', port: PORT }));
  });
}
