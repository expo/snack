import type { Platform } from '@snack-bundler/shared';

import type { BundlerContainer } from './container.js';
import type { BuildCoordinator } from './coordinator.js';
import type { ArtifactUploadGateway, NpmRegistryGateway } from './gateways.js';

export type ArtifactUploadProps = {
  handle: string;
  allowedPlatforms: Platform[];
  maxTotalBytes: number;
  maxFiles: number;
};

export interface Env {
  BUNDLES_BUCKET: R2Bucket;
  NPM_CACHE_BUCKET: R2Bucket;
  BUILD_COORDINATOR: DurableObjectNamespace<BuildCoordinator>;
  BUNDLER_CONTAINER: DurableObjectNamespace<BundlerContainer>;
  APP_VERSION?: string;
  NPM_REGISTRY_URL?: string;
  EXPO_API_URL?: string;
  /** Optional override for the public CDN origin embedded in AssetRegistry URLs. */
  PUBLIC_CDN_ORIGIN?: string;
}

/**
 * Strongly typed `ctx.exports` shape for Cloudflare Workers loopback entrypoints.
 */
export interface WorkerExports {
  NpmRegistryGateway: {
    (opts?: { props?: Record<string, never> }): Fetcher<NpmRegistryGateway>;
  };
  ArtifactUploadGateway: {
    (opts: { props: ArtifactUploadProps }): Fetcher<ArtifactUploadGateway>;
  };
}
