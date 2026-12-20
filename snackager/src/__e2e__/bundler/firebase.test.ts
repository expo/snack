import { expect, it } from 'bun:test';

import { runBundle } from '../../utils/__tests__/helpers/fixturePackage';
import { bundleAsync } from '../bundleAsync';

it('loads the empty root of firebase@13.5.1, which exports only subpaths', async () => {
  const bundle = await bundleAsync('firebase@13.5.1', undefined, true);
  for (const platform of ['ios', 'android', 'web']) {
    expect(runBundle(bundle.files[platform]['bundle.js'].code!).firebase).toEqual({});
  }
});

it('uses the same Firestore classes in the modular and compat APIs in either import order', async () => {
  const bundles: Record<string, string> = {};
  for (const name of ['app', 'compat/app', 'firestore', 'compat/firestore']) {
    const bundle = await bundleAsync(`firebase/${name}@13.5.1`, ['web'], true);
    const { code, externals } = bundle.files.web['bundle.js'];
    if (name === 'firestore') {
      expect(externals).toEqual(['firebase/app']);
      expect(code).not.toContain('No Firebase App');
    }
    bundles[`firebase/${name}`] = code!;
  }

  for (const services of [
    ['firebase/firestore', 'firebase/compat/firestore'],
    ['firebase/compat/firestore', 'firebase/firestore'],
  ]) {
    const modules: Record<string, any> = {};
    for (const name of ['firebase/app', 'firebase/compat/app', ...services]) {
      modules[name] = runBundle(bundles[name], modules)[name];
    }
    const firebase = modules['firebase/compat/app'].default;
    firebase.initializeApp({ projectId: 'project' });
    const { doc, getFirestore } = modules['firebase/firestore'];
    expect(doc(getFirestore(), 'users/1').path).toBe('users/1');
    expect(firebase.firestore().doc('users/1').path).toBe('users/1');
  }
});
