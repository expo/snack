const cacheBusting: { version: number; packages: { [name: string]: number } } = {
  /**
   * Main version. Incrementing this causes all cached bundles
   * to be invalidated and rebuild when requested.
   * */
  version: 2,
  /**
   * Package specific invalidations.
   * Adding or updating a version causes all cached bundled
   * of the given package to be invalidated and rebuild when
   * requested.
   * */
  packages: {
    'react-native-calendars(/.*)?': 1,
    'react-native-reanimated': 3,
    moti: 3,
    '@motify/interactions': 3,
    '@motify/skeleton': 3,
    '@draftbit/ui': 1,
    '@shopify/react-native-skia': 3,
    '@expo-google-fonts/.*': 2,
    '@react-native-vector-icons/.*': 1,
    '@react-navigation/drawer': 3,
    'react-native-svg': 1,
    'firebase(/.*)?': 2,
    'viem(/.*)?': 1,
    'mermaid(/.*)?': 1,
  },
};

export default function getCachePrefix(name: string): string {
  const match = Object.keys(cacheBusting.packages).find((spec) =>
    new RegExp(`^${spec}$`).test(name),
  );
  const packageVersion = match ? cacheBusting.packages[match] : undefined;
  return `${cacheBusting.version}${packageVersion ? `-${packageVersion}` : ''}`;
}
