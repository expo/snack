import { expect, it } from 'bun:test';

import { runBundle } from '../../builder/src/utils/__tests__/helpers/fixturePackage';
import { bundleAsync } from '../bundleAsync';

it('bundles the Infinity icon in lucide-react-native with noxcturnal', async () => {
  // The Infinity icon shadows a global, which the Babel path's Hermes parser rejects.
  const bundle = await bundleAsync('lucide-react-native@1.96.0', undefined, true, {
    noxcturnal: true,
  });
  for (const platform of ['ios', 'android', 'web']) {
    const icons = runBundle(bundle.files[platform]['bundle.js'].code!, {
      react: require('react'),
      'react-native-svg': {},
    })[bundle.name];
    expect(icons.Infinity.displayName).toBe('Infinity');
    expect(icons.LucideInfinity).toBe(icons.Infinity);
  }
});
