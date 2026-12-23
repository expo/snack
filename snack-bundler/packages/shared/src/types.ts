export type Platform = 'ios' | 'android' | 'web';

export type BundleRequest = {
  /** Full package name (e.g. `@react-navigation/native` or `lodash`). */
  qualified: string;
  /** Optional npm scope without leading `@`. */
  scope: string | null;
  /** Package name without scope. */
  id: string;
  /** Requested semver range, exact version, or dist-tag (defaults to `latest`). */
  tag: string;
  /** Optional subpath import (e.g. `DrawerLayout` in `react-native-gesture-handler/DrawerLayout`). */
  deep: string | null;
  /** Target React Native platforms to bundle. */
  platforms: Platform[];
  /** Bypass cached npm metadata lookup. */
  bypassMetadataCache: boolean;
  /** Optional Expo SDK version used to look up recommended native module versions. */
  sdkVersion?: string;
};

export type BundlePending = {
  name: string;
  version: string;
  pending: true;
};

export type BundleResolved = {
  name: string;
  hash: string;
  handle: string;
  version: string;
  /** Resolved peer / external dependencies the Snack client must also load. */
  dependencies: Record<string, string | null>;
};

export type BundleResponse = BundlePending | BundleResolved;

export type PackageManifest = {
  name: string;
  version: string;
  description?: string;
  main?: string;
  module?: string;
  browser?: string | Record<string, string | false>;
  'react-native'?: string | Record<string, string | false>;
  exports?: unknown;
  types?: string;
  typings?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  dist?: {
    shasum?: string;
    integrity?: string;
    tarball: string;
  };
};

export type RegistryMetadata = {
  name: string;
  versions: Record<string, PackageManifest>;
  'dist-tags': Record<string, string>;
};

export type ContainerBuildSpec = {
  /** Canonical package manifest from npm registry for the resolved version. */
  pkg: PackageManifest;
  /** Resolved exact version. */
  version: string;
  /** Optional deep subpath import. */
  deep: string | null;
  /** Target platforms still missing from R2 cache. */
  platforms: Platform[];
  /** Peer / external dependency map resolved from package.json. */
  externalDependencies: Record<string, string | null>;
  /** Versioned R2 handle (e.g. `snack-bundler-v1/lodash@4.17.21`). */
  handle: string;
  /** Base CDN URL where emitted assets will be served from (e.g. `https://.../cdn/<handle>`). */
  assetBaseUrl: string;
  /** Optional Expo SDK version for resolving undeclared bundled native modules. */
  sdkVersion?: string;
};

export type ContainerBuildResult =
  | {
      ok: true;
      /** Platforms built and uploaded via ArtifactUploadGateway. */
      platformsBuilt: Platform[];
      /** Uploaded artifact paths per platform (relative to `<handle>-<platform>/`). */
      files: Record<string, string[]>;
      /** Duration metrics in milliseconds. */
      timings: {
        resolveMs: number;
        bundleMs: number;
        uploadMs: number;
        totalMs: number;
      };
    }
  | {
      ok: false;
      errorName:
        | 'PackageNotFoundError'
        | 'UnsupportedVersionPackageError'
        | 'UnbundleablePackageError'
        | 'BuildLimitError'
        | 'Error';
      message: string;
    };
