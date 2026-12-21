import { expect, it } from 'bun:test';

import getBundleInfo from '../getBundleInfo';

it('returns buffer size only for .map file', () => {
  const content = Buffer.from('android-bundle-mapping');
  expect(getBundleInfo('index.android.js.map', content)).toEqual({
    size: content.length,
  });
});

it('returns info for simple .js file', () => {
  const content = Buffer.from(`console.log('android-bundle-code')`);
  expect(getBundleInfo('index.android.js', content)).toMatchObject({
    size: content.length,
    externals: [],
  });
});

it('lists scoped and unscoped imports once in sorted order', () => {
  const code = 'require("path"); require("@expo/spawn-async"); require("path");';
  expect(getBundleInfo('code.js', Buffer.from(code), true)).toEqual({
    code,
    size: code.length,
    externals: ['@expo/spawn-async', 'path'],
  });
});
