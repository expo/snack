import { expect, it } from 'bun:test';

import { bundleAsync, normalizeBundleSize } from '../bundleAsync';

it('bundles packages with json imports', async () => {
  const bundle = await bundleAsync('react-native-svg@12.1.1');
  expect(normalizeBundleSize(bundle)).toMatchSnapshot();
});

it('bundles packages with codegen specs using the `CodegenTypes` namespace', async () => {
  const bundle = await bundleAsync('react-native-svg@15.16.0');
  expect(normalizeBundleSize(bundle)).toMatchSnapshot();
});
