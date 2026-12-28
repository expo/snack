import { expect, it } from 'bun:test';

import makeConfig from '../makeConfig';

it.each([false, true])(
  'marks gesture handler and vector icon subpaths as externals (Expo Router %p)',
  async (expoRouterPlugin) => {
    const external = externalsFunction(expoRouterPlugin);
    expect(await external('react-native-gesture-handler/DrawerLayout')).toBe(
      'commonjs react-native-gesture-handler/DrawerLayout',
    );
    expect(await external('react-native-vector-icons/MaterialIcons')).toBe(
      'commonjs react-native-vector-icons/MaterialIcons',
    );
    expect(await external('@expo/vector-icons/Ionicons')).toBe(
      'commonjs @expo/vector-icons/Ionicons',
    );
    expect(await external('@react-native-vector-icons/common')).toBeUndefined();
    expect(
      await external('/node_modules/@react-native-vector-icons/feather/lib/module/index.js'),
    ).toBeUndefined();
    expect(await external('react-native-gesture-handler/lib/module/index')).toBeUndefined();
    expect(await external('module://app?ctx=eyJyIjp0cnVlfQ')).toBe(
      expoRouterPlugin ? 'commonjs module://app?ctx=eyJyIjp0cnVlfQ' : undefined,
    );
    expect(await external('./module://app')).toBeUndefined();
    expect(await external(undefined)).toBeUndefined();
  },
);

function externalsFunction(expoRouterPlugin: boolean): (request?: string) => Promise<unknown> {
  const { externals } = makeConfig({
    root: __dirname,
    entry: './index.js',
    platform: 'ios',
    externals: [],
    output: { path: '/ios', filename: 'bundle.js', library: 'fixture' },
    assets: { path: '/ios/assets', publicPath: '/assets' },
    expoRouterPlugin,
  });
  const external = Array.isArray(externals) && externals.find((item) => typeof item === 'function');
  if (!external) {
    throw new Error('Expected the webpack configuration to include an externals function.');
  }
  return (request) =>
    new Promise((resolve, reject) =>
      external({ request }, (error, result) => (error ? reject(error) : resolve(result))),
    );
}
