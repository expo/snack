import { ResolveOptions } from 'webpack';

import AssetResolver from './AssetResolver';

export default function getResolverConfig(platform: string): ResolveOptions {
  return {
    plugins: [new AssetResolver({ platform })],
    mainFields: getMainFields(platform),
    extensions: createPlatformExtensions(platform),
  };
}

export function getMainFields(platform: string): string[] {
  return [...(platform !== 'web' ? ['react-native'] : []), 'browser', 'module', 'main'];
}

export function useNativeExports(request: string): boolean {
  // Keep Firestore on the same files as saved bundles so the modular and compat APIs share
  // classes. Firebase 13.5.1 also maps the native pipelines entry to a file without Pipeline.
  return !/^@firebase\/firestore(?:-compat)?(?:\/|$)/.test(request);
}

// See @expo/metro-config extensions - through EXPO_DEBUG=true npx expo start
const EXTENSIONS_LANGUAGE = ['ts', 'tsx', 'mjs', 'js', 'jsx', 'json', 'cjs'];
const EXTENSIONS_PLATFORM = {
  web: ['web', ''],
  ios: ['ios', 'native', ''],
  android: ['android', 'native', ''],
};

function createPlatformExtensions(platform: string) {
  const extensions: string[] = [];

  for (const platformExt of EXTENSIONS_PLATFORM[platform] ?? ['']) {
    for (const langExt of EXTENSIONS_LANGUAGE) {
      extensions.push(platformExt ? `.${platformExt}.${langExt}` : `.${langExt}`);
    }
  }

  return extensions;
}
