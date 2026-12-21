import config from '../config';
import logger from '../../../shared/logger';

type Versions = Record<string, string>;
type NativeModulesResponse = { data: { npmPackage: string; versionRange: string }[] };

const cache = new Map<string, { expires: number; versions: Versions }>();

// A failed lookup only matters if the package actually needs a version from this SDK.
export async function nativeModules(sdkVersion?: string): Promise<Versions | null | undefined> {
  if (!sdkVersion) {
    return undefined;
  }
  const cached = cache.get(sdkVersion);
  if (cached && cached.expires > Date.now()) {
    return cached.versions;
  }
  try {
    if (sdkVersion !== 'UNVERSIONED' && !/^\d+\.\d+\.\d+$/.test(sdkVersion)) {
      throw new Error('Expected a numeric SDK version or UNVERSIONED.');
    }
    const response = await fetch(`${config.api.url}/v2/sdks/${sdkVersion}/native-modules`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Native module lookup returned HTTP ${response.status}.`);
    }
    const { data } = (await response.json()) as NativeModulesResponse;
    const versions: Versions = Object.create(null);
    for (const { npmPackage, versionRange } of data) {
      versions[npmPackage] = versionRange;
    }
    if (cache.size >= 64) {
      cache.delete(cache.keys().next().value!);
    }
    cache.set(sdkVersion, { versions, expires: Date.now() + 3_600_000 });
    return versions;
  } catch (e) {
    logger.warn({ e, sdkVersion }, 'SDK native module versions unavailable');
    return null;
  }
}
