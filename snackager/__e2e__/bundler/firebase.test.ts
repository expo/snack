import { beforeAll, expect, it } from 'bun:test';

import { runBundle } from '../../builder/src/utils/__tests__/helpers/fixturePackage';
import { bundleAsync } from '../bundleAsync';

let app: Awaited<ReturnType<typeof bundleAsync>>;

beforeAll(async () => {
  app = await bundleAsync('firebase/app@13.5.1', undefined, true);
});

it('loads the empty root of firebase@13.5.1, which exports only subpaths', async () => {
  const bundle = await bundleAsync('firebase@13.5.1', undefined, true);
  for (const platform of ['ios', 'android', 'web']) {
    expect(runBundle(bundle.files[platform]['bundle.js'].code!).firebase).toEqual({});
  }
});

it('shares Firestore classes with saved bundles in either import order', async () => {
  const compat = await bundleAsync('firebase/compat/app@13.5.1', ['ios', 'web'], true);
  const firestore = await bundleAsync('firebase/firestore@13.5.1', ['ios', 'web'], true);
  const compatFirestore = await bundleAsync(
    'firebase/compat/firestore@13.5.1',
    ['ios', 'web'],
    true,
  );
  expect(firestore.files.web['bundle.js'].externals).toEqual(['firebase/app']);
  expect(firestore.files.web['bundle.js'].code).not.toContain('No Firebase App');

  // Use web bundles to stand in for saved native bundles built from the browser files
  for (const [modularPlatform, compatPlatform] of [
    ['web', 'web'],
    ['web', 'ios'],
    ['ios', 'web'],
    ['ios', 'ios'],
  ]) {
    const modularCode = firestore.files[modularPlatform]['bundle.js'].code!;
    const compatCode = compatFirestore.files[compatPlatform]['bundle.js'].code!;
    for (const services of [
      [modularCode, compatCode],
      [compatCode, modularCode],
    ]) {
      const modules = runBundle(app.files[modularPlatform]['bundle.js'].code!);
      for (const code of [compat.files[compatPlatform]['bundle.js'].code!, ...services]) {
        Object.assign(modules, runBundle(code, modules));
      }
      const firebase = modules['firebase/compat/app'].default;
      firebase.initializeApp({ projectId: 'project' });
      const { doc, getFirestore } = modules['firebase/firestore'];
      expect(doc(getFirestore(), 'users/1').path).toBe('users/1');
      expect(firebase.firestore().doc('users/1').path).toBe('users/1');
    }
  }
});

it('exports Pipeline from firebase/firestore/pipelines on native', async () => {
  const pipelines = await bundleAsync('firebase/firestore/pipelines@13.5.1', ['ios'], true);
  const modules = runBundle(app.files.ios['bundle.js'].code!);
  const { Pipeline } = runBundle(pipelines.files.ios['bundle.js'].code!, modules)[
    'firebase/firestore/pipelines'
  ];
  expect(typeof Pipeline).toBe('function');
});

it('bundles the React Native build of firebase/auth@13.5.1 on iOS and Android', async () => {
  const auth = await bundleAsync('firebase/auth@13.5.1', undefined, true);
  for (const platform of ['ios', 'android', 'web']) {
    const modules = runBundle(app.files[platform]['bundle.js'].code!);
    const { getReactNativePersistence } = runBundle(
      auth.files[platform]['bundle.js'].code!,
      modules,
    )['firebase/auth'];
    expect(typeof getReactNativePersistence).toBe(platform === 'web' ? 'undefined' : 'function');
  }
});
