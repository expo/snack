import { DurableObject } from 'cloudflare:workers';

import type { ContainerBuildResult, ContainerBuildSpec } from '@snack-bundler/shared';

import type { Env, WorkerExports } from './env.js';

const CONTAINER_PORT = 8080;
const BUILD_TIMEOUT_MS = 60_000;
const READY_POLL_ATTEMPTS = 40;
const READY_POLL_INTERVAL_MS = 250;

/**
 * Single-use ephemeral microVM Durable Object wrapping the hardened bundler
 * container. Always starts with `enableInternet: false` and destroys the VM in
 * `finally` so no build can ever leak state or exfiltrate data.
 */
export class BundlerContainer extends DurableObject<Env> {
  async runBundle(spec: ContainerBuildSpec): Promise<ContainerBuildResult> {
    const container = this.ctx.container;
    if (!container) {
      return {
        ok: false,
        errorName: 'Error',
        message: 'Cloudflare Container binding is not enabled on this Durable Object',
      };
    }

    const exports = this.ctx.exports as unknown as WorkerExports;

    try {
      await container.interceptOutboundHttp('npm-proxy.internal', exports.NpmRegistryGateway());
      await container.interceptOutboundHttp(
        'artifact-sink.internal',
        exports.ArtifactUploadGateway({
          props: {
            handle: spec.handle,
            allowedPlatforms: spec.platforms,
            maxTotalBytes: 50 * 1024 * 1024,
            maxFiles: 500,
          },
        }),
      );

      container.start({
        enableInternet: false,
        env: {
          PORT: String(CONTAINER_PORT),
          NPM_PROXY_URL: 'http://npm-proxy.internal',
          ARTIFACT_SINK_URL: 'http://artifact-sink.internal',
        },
      });

      await container.setInactivityTimeout(BUILD_TIMEOUT_MS + 30_000);

      const port = container.getTcpPort(CONTAINER_PORT);
      await waitForContainerReady(port);

      const res = await port.fetch('http://container/bundle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(spec),
        signal: AbortSignal.timeout(BUILD_TIMEOUT_MS),
      });

      return (await res.json()) as ContainerBuildResult;
    } catch (err) {
      return {
        ok: false,
        errorName: 'Error',
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      await container.destroy().catch(() => {
        // Ignore teardown errors if container already exited
      });
    }
  }
}

async function waitForContainerReady(port: Fetcher): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < READY_POLL_ATTEMPTS; i++) {
    try {
      const res = await port.fetch('http://container/health', {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
  throw new Error(
    `Bundler container failed to become ready: ${lastError instanceof Error ? lastError.message : 'timeout'}`,
  );
}
