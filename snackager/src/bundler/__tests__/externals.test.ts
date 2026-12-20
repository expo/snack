import { expect, it } from 'bun:test';

import { isExternal } from '../externals';

it('treats core and package externals as external and nothing else', () => {
  expect(isExternal('react-native')).toBe(true);
  expect(isExternal('react-native/Libraries/Image/AssetRegistry')).toBe(true);
  expect(isExternal('react-native-reanimated')).toBe(true);
  expect(isExternal('@expo/vector-icons')).toBe(true);
  expect(isExternal('react-native-reanimated/lib/module')).toBe(false);
  expect(isExternal('prop-types')).toBe(false);
});
