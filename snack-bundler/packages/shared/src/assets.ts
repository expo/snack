import type { Platform } from './types.js';

export const IMAGE_ASSET_EXTENSIONS = new Set([
  'bmp',
  'gif',
  'jpg',
  'jpeg',
  'png',
  'psd',
  'svg',
  'tiff',
  'webp',
]);

export const FONT_ASSET_EXTENSIONS = new Set(['ttf', 'otf']);

export const BUNDLED_ASSET_EXTENSIONS = new Set([
  'bmp',
  'gif',
  'jpg',
  'jpeg',
  'png',
  'svg',
  'webp',
  'mp4',
  'ttf',
  'otf',
]);

export const RESOLVABLE_ASSET_EXTENSIONS = new Set([
  ...BUNDLED_ASSET_EXTENSIONS,
  'psd',
  'm4v',
  'aac',
  'aiff',
  'caf',
  'm4a',
  'mp3',
  'wav',
  'html',
  'pdf',
]);

export type CollectedAssetVariant = {
  platform: string | undefined;
  name: string;
};

export type CollectedAssets = Record<string, CollectedAssetVariant>;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getExtension(filePath: string): string {
  const lastSlash = filePath.lastIndexOf('/');
  const base = lastSlash === -1 ? filePath : filePath.slice(lastSlash + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

export function isBundledAssetPath(filePath: string): boolean {
  return BUNDLED_ASSET_EXTENSIONS.has(getExtension(filePath));
}

export function isResolvableAssetPath(filePath: string): boolean {
  return RESOLVABLE_ASSET_EXTENSIONS.has(getExtension(filePath));
}

export function isFontExtension(ext: string): boolean {
  return FONT_ASSET_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * Strip scale (`@2x`) and platform (`.ios`/`.android`/`.native`/`.web`) suffixes
 * from an asset filename to obtain its canonical base name.
 */
export function stripAssetSuffixes(baseName: string, type: string, platform: Platform): string {
  const platformPattern = platform === 'web' ? 'web' : `${platform}|native`;
  const suffix = new RegExp(
    `(@\\d+(?:\\.\\d+)?x)?(\\.(?:${platformPattern}))?\\.${escapeRegex(type)}$`,
    'i',
  );
  return baseName.replace(suffix, '');
}

/**
 * Collect all scale & platform matching asset variants from a directory listing.
 * Matches Snackager / React Native Metro's priority rules:
 *   exact platform (`.ios`/`.android`/`.web`) > `.native` > generic
 */
export function collectAssetVariants(
  dirEntries: readonly string[],
  options: { name: string; type: string; platform: Platform },
): CollectedAssets {
  const { name, type, platform } = options;
  const suffix = `(\\.(${platform === 'web' ? 'web' : `${platform}|native`}))?\\.${escapeRegex(type)}$`;
  const regex = IMAGE_ASSET_EXTENSIONS.has(type.toLowerCase())
    ? new RegExp(`^${escapeRegex(name)}(@\\d+(?:\\.\\d+)?x)?${suffix}`, 'i')
    : new RegExp(`^${escapeRegex(name)}${suffix}`, 'i');

  const acc: CollectedAssets = {};

  for (const entry of dirEntries) {
    const match = regex.exec(entry);
    if (!match) continue;

    const scale = IMAGE_ASSET_EXTENSIONS.has(type.toLowerCase()) ? (match[1] ?? '@1x') : '@1x';
    const plat = IMAGE_ASSET_EXTENSIONS.has(type.toLowerCase()) ? match[3] : match[2];

    const existing = acc[scale];
    if (existing) {
      // Exact platform has highest priority
      if (existing.platform === platform) continue;
      // `.native` beats generic on native platforms
      if (platform !== 'web' && existing.platform === 'native' && !plat) continue;
      // Same priority -> keep first
      if (existing.platform === plat) continue;
    }

    acc[scale] = { platform: plat, name: entry };
  }

  return acc;
}

/**
 * Format deterministic, safe asset filename stem matching Snackager's
 * `assetLoader.ts` naming convention.
 */
export function formatAssetLongName(relativeDir: string, baseName: string): string {
  return `${relativeDir.replace(/\//g, '_')}_${baseName}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
}
