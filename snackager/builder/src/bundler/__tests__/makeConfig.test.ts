import { transformSync } from '@babel/core';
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

it('leaves the outer binding of an export getter in place when naming functions', () => {
  const rule = config(false).module!.rules![1] as {
    use: { options: Record<string, unknown> };
  };
  const { cacheDirectory, cacheCompression, ...options } = rule.use.options;
  const result = transformSync(
    'let live = 1; module.exports = { live: () => live, alias: () => live, id: (id) => id }; live++;',
    { ...options, filename: 'index.js', compact: true },
  );
  expect(result?.code).toContain('live:function(){return live;}');
  expect(result?.code).toContain('alias:function alias(){return live;}');
  expect(result?.code).toContain('id:function id(');
});

function config(expoRouterPlugin: boolean): ReturnType<typeof makeConfig> {
  return makeConfig({
    root: __dirname,
    entry: './index.js',
    platform: 'ios',
    externals: [],
    output: { path: '/ios', filename: 'bundle.js', library: 'fixture' },
    assets: { path: '/ios/assets', publicPath: '/assets' },
    expoRouterPlugin,
  });
}

function externalsFunction(expoRouterPlugin: boolean): (request?: string) => Promise<unknown> {
  const { externals } = config(expoRouterPlugin);
  const external = Array.isArray(externals) && externals.find((item) => typeof item === 'function');
  if (!external) {
    throw new Error('Expected the webpack configuration to include an externals function.');
  }
  return (request) =>
    new Promise((resolve, reject) =>
      external({ request }, (error, result) => (error ? reject(error) : resolve(result))),
    );
}
