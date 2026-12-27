import type { Platform } from './types.js';

export const SUPPORTED_PLATFORMS: readonly Platform[] = ['ios', 'android', 'web'];

const LANGUAGE_EXTENSIONS = ['ts', 'tsx', 'mjs', 'js', 'jsx', 'json', 'cjs'] as const;

const PLATFORM_PREFIXES: Record<Platform, readonly string[]> = {
  web: ['web', ''],
  ios: ['ios', 'native', ''],
  android: ['android', 'native', ''],
};

/**
 * Ordered file extensions matching `@expo/metro-config` and Snackager's
 * platform resolution precedence.
 */
export function createPlatformExtensions(platform: Platform): string[] {
  const extensions: string[] = [];
  for (const platformExt of PLATFORM_PREFIXES[platform]) {
    for (const langExt of LANGUAGE_EXTENSIONS) {
      extensions.push(platformExt ? `.${platformExt}.${langExt}` : `.${langExt}`);
    }
  }
  return extensions;
}

export function getMainFields(platform: Platform): string[] {
  return platform === 'web'
    ? ['browser', 'module', 'main']
    : ['react-native', 'browser', 'module', 'main'];
}

export function getExportsConditions(platform: Platform): string[] {
  return platform === 'web'
    ? ['web', 'browser', 'import', 'require', 'default']
    : [platform, 'react-native', 'browser', 'import', 'require', 'default'];
}
