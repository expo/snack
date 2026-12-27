import { isValidSdkVersion } from './parseRequest';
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
    if (!isValidSdkVersion(sdkVersion)) {
      throw new Error('Expected a supported major SDK version or UNVERSIONED.');
    }
    const response = await fetch(`${config.api.url}/v2/sdks/${sdkVersion}/native-modules`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Native module lookup returned HTTP ${response.status}.`);
    }
    const { data } = (await response.json()) as NativeModulesResponse;
    // Unreleased SDKs, and SDK 32 and older, answer HTTP 200 with an empty list. Fail the lookup
    // so SDK-dependent packages do not publish wrong versions under that SDK's handle.
    if (!data.length && sdkVersion !== 'UNVERSIONED') {
      throw new Error(`The API lists no native modules for SDK ${sdkVersion}.`);
    }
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
