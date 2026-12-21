import semver from 'semver';

export type FirebaseBundle = {
  version: string;
  subpath: string;
  externals: Record<string, string[]>;
};

export function getFirebaseBundle(
  name: string,
  version: string,
  deep?: string | null,
): FirebaseBundle | undefined {
  if (name !== 'firebase' || !deep || deep.endsWith('.json') || semver.major(version) < 9) {
    return undefined;
  }

  // Take each registry of apps from the bundle of the entry point that re-exports it, so that every
  // Firebase bundle in a Snack registers with the same one
  const externals: FirebaseBundle['externals'] = {};
  if (deep !== 'app') {
    externals['@firebase/app'] = ['firebase/app'];
  }
  if (deep.startsWith('compat/') && deep !== 'compat/app') {
    externals['@firebase/app-compat'] = ['firebase/compat/app', 'default'];
  }
  return { version, subpath: deep, externals };
}
