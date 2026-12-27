import validate from 'validate-npm-package-name';

import { getCoreExternals } from '../../../shared/externals';

export type BundleRequest = {
  qualified: string;
  scope?: string | null;
  id: string;
  tag: string;
  deep?: string | null;
  platforms: string[];
  rebuild: boolean;
  bypassMetadataCache: boolean;
  versionSnackager: boolean;
  sdkVersion?: string;
};

// Revisit this cap when Expo SDK 201 is released. Bounding accepted major SDK versions keeps
// invalid sdkVersion query parameters from creating unbounded cache keys or builds without an API call.
const MAX_SDK_MAJOR = 200;

export function isValidSdkVersion(sdkVersion: string): boolean {
  if (sdkVersion === 'UNVERSIONED') {
    return true;
  }
  const match = /^([1-9]\d*)\.0\.0$/.exec(sdkVersion);
  return match !== null && Number(match[1]) <= MAX_SDK_MAJOR;
}

// parses a bundle request, resulting in these fields:
//
// example: `/@expo/configurator/submodule@^1.0.0?platforms=ios,android
//
// scope: '@expo'
// id:    'configurator'
// deep:  'submodule'
// tag:   '^1.0.0'
// platforms: ['ios', 'android', 'web]
//
// all are optional except the id
export default function parseRequest(url: string): BundleRequest {
  const match = /^\/(?:@([^/?]+)\/)?([^@/?]+)(?:\/([^@]+?))?(?:@(.+?))?(?:\?(.+))?$/.exec(url);

  if (!match) {
    throw new Error('Failed to parse request');
  }

  const scope = match[1]; // matches scope in `@scope/package`
  const id = match[2]; // matches id in `@user/id` or `package`
  const deep = match[3]; // matches deep path in `package/debounce` or `package/debounce@^3.4.0`
  const tag = match[4] || 'latest'; // matches version number in `package@^3.4.0`
  const qs = match[5]; // matches the query string

  if (deep !== undefined && !isNormalizedSubpath(deep)) {
    throw new Error(
      'Package subpaths must be normalized paths inside the package directory. Remove empty, ".", or ".." segments, including a trailing slash, and avoid backslashes, "#", or control characters.',
    );
  }

  const qualified = scope ? `@${scope}/${id}` : id;
  const validPackageResult = validate(qualified);
  const validPackage =
    validPackageResult.validForNewPackages || validPackageResult.validForOldPackages;

  if (!validPackage || [scope, id].some((part) => part === '.' || part === '..')) {
    throw new Error(`Module '${qualified}' is not a valid package name`);
  }

  // Prefix `?` so URLSearchParams strips our delimiter rather than a second `?` from the query
  const params = qs ? new URLSearchParams(`?${qs}`) : null;
  const deepQualified = `${qualified}${deep ? `/${deep}` : ''}`;

  if (getCoreExternals().includes(deepQualified)) {
    throw new Error(`Bundling core module '${deepQualified}' is prohibited`);
  }

  const platformParams = params?.getAll('platforms') ?? [];
  if (platformParams.length > 1) {
    throw new Error('Specify platforms once as a comma-separated list.');
  }
  const platformsValue = platformParams[0];
  const supportedPlatforms = ['ios', 'android', 'web'];
  const requested = new Set(
    platformsValue ? platformsValue.split(',').filter(Boolean) : supportedPlatforms,
  );
  const platforms = supportedPlatforms.filter((platform) => requested.has(platform));
  if (!platforms.length || platforms.length !== requested.size) {
    throw new Error('Supported platforms are ios, android, and web.');
  }

  const sdkVersionParams = params?.getAll('sdkVersion') ?? [];
  if (sdkVersionParams.length > 1) {
    throw new Error('Specify sdkVersion once.');
  }
  const sdkVersion = sdkVersionParams[0];
  if (sdkVersion !== undefined && !isValidSdkVersion(sdkVersion)) {
    throw new Error(
      'Unsupported sdkVersion. Use a major Expo SDK version such as 58.0.0, or UNVERSIONED.',
    );
  }

  return {
    qualified,
    scope,
    id,
    tag,
    deep,
    platforms,
    rebuild: Boolean(
      isSingleTrue(params, 'rebuild') &&
      (process.env.DEBUG_LOCAL_FILES || process.env.NODE_ENV === 'development'),
    ),
    bypassMetadataCache: isSingleTrue(params, 'bypassCache'),
    versionSnackager: isSingleTrue(params, 'version_snackager'),
    sdkVersion,
  };
}

function isNormalizedSubpath(deep: string): boolean {
  if (deep.includes('\\') || deep.includes('#')) {
    return false;
  }
  for (let i = 0; i < deep.length; i++) {
    const code = deep.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return deep.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isSingleTrue(params: URLSearchParams | null, key: string): boolean {
  const values = params?.getAll(key);
  return values?.length === 1 && values[0] === 'true';
}
