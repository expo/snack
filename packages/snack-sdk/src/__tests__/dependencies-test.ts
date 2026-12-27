import '../__mocks__/fetch-mock-server';
import { defaultSdkVersion, newestSdkVersion, oldestSdkVersion, SDKVersion } from 'snack-content';

import Snack from './snack-sdk';

// A set of SDK versions to test against.
// When upgrading SDK version, make sure to update this list.
const sdkVersions: Record<'prev' | 'current' | 'next', SDKVersion> = {
  prev: oldestSdkVersion,
  current: defaultSdkVersion,
  next: newestSdkVersion,
};

describe('dependencies', () => {
  it('resolves dependency', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: {
        'expo-firebase-analytics': { version: '~7.1.1' },
      },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies).toMatchSnapshot();
  });

  it('resolves multiple dependencies', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: {
        'expo-font': { version: '~10.0.4' },
        '@react-navigation/native': { version: '5.1.1' },
        'react-native-paper': { version: '3.10.1' },
      },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(3);
    expect(state.dependencies).toMatchSnapshot();
  });

  it('ignores resolved dependencies', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: {
        'expo-firebase-analytics': {
          version: '8.1.0',
          handle: 'snackager-1/expo-firebase-analytics@8.1.0',
        },
      },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies).toMatchSnapshot();
  });

  it('does not resolve preloaded modules', async () => {
    const snack = new Snack({
      dependencies: {
        'expo-font': {
          version: '8.1.0',
        },
      },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies['expo-font'].handle).toBeUndefined();
  });

  it('adds dependencies', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
    });
    snack.updateDependencies({
      'expo-font': { version: '8.1.0' },
      '@react-navigation/native': { version: '5.1.1' },
      'react-native-paper': { version: '3.10.1' },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(3);
    expect(state.dependencies).toMatchSnapshot();
  });

  it('removes dependencies', async () => {
    const snack = new Snack({});
    snack.updateDependencies({
      'expo-font': { version: '8.1.0' },
      '@react-navigation/native': { version: '5.1.1' },
      'react-native-paper': { version: '3.10.1' },
    });
    snack.updateDependencies({
      'expo-font': null,
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(2);
    expect(state.dependencies).toMatchSnapshot();
  });

  it('loads peer dependencies', async () => {
    const snack = new Snack({});
    snack.updateDependencies({
      firestorter: { version: '2.0.1' },
    });
    const state = await snack.getStateAsync();
    expect(state.dependencies.firestorter.peerDependencies).toMatchSnapshot();
    expect(Object.keys(state.missingDependencies).length).toBe(1);
    expect(state.missingDependencies.mobx).toBeDefined();
    expect(state.missingDependencies).toMatchSnapshot();
  });

  it('fails on invalid dependency name', async () => {
    const snack = new Snack({});
    const name = '+-/.';
    snack.updateDependencies({
      [name]: { version: '1.0.0' },
    });
    const state = snack.getState();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeDefined();
    expect(state.dependencies[name].error).toMatchSnapshot();
  });

  it('fails on incomplete scoped names', async () => {
    const snack = new Snack({});
    const name = '@scopeonly';
    snack.updateDependencies({
      [name]: { version: '1.0.0' },
    });
    const state = snack.getState();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeDefined();
    expect(state.dependencies[name].error).toMatchSnapshot();
  });

  it('succeeds on dependency name with subpath', async () => {
    const snack = new Snack({});
    const name = 'react-native-gesture-handler/DrawerLayout';
    snack.updateDependencies({
      [name]: { version: '1.6.0' },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeUndefined();
    expect(state.dependencies).toMatchSnapshot();
  });

  it('succeeds on scoped dependency name with subpath', async () => {
    const snack = new Snack({});
    const name = '@expo/vector-icons/FontAwesome.ttf';
    snack.updateDependencies({
      [name]: { version: '1.6.0' },
    });
    const state = snack.getState();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeUndefined();
  });

  it('fails on invalid dependency version', async () => {
    const snack = new Snack({});
    const name = 'expo';
    snack.updateDependencies({
      [name]: { version: '-- 2 4' },
    });
    const state = snack.getState();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeDefined();
    expect(state.dependencies[name].error).toMatchSnapshot();
  });

  it('fails on unknown dependency', async () => {
    const snack = new Snack({});
    const name = 'dsfljdslfjkldsjdsjfkldsklfjkldsfjkldsfldsjfkldsklfjdklsdjskl__nevernienooit';
    snack.updateDependencies({
      [name]: { version: '1.0.0' },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeDefined();
  });

  it('retries when clearing error', async () => {
    const name = 'dsfljdslfjkldsjdsjfkldsklfjkldsfjkldsfldsjfkldsklfjdklsdjskl__nevernienooit';
    const snack = new Snack({
      dependencies: {
        [name]: { version: '1.0.0' },
      },
    });
    await snack.getStateAsync();
    snack.updateDependencies({
      [name]: { version: '1.0.0' },
    });
    const state = await snack.getStateAsync();
    expect(Object.keys(state.dependencies).length).toBe(1);
    expect(state.dependencies[name].error).toBeDefined();
  });

  it('resolves * for unlisted package', async () => {
    const snack = new Snack({});
    snack.updateDependencies({
      firestorter: { version: '*' },
    });
    const state = await snack.getStateAsync();
    expect(state.dependencies.firestorter.version).toBe('*');
    expect(state.dependencies.firestorter.wantedVersion).toBeUndefined();
    expect(state.dependencies.firestorter.handle).toBeDefined();
  });

  it('resolves * to wanted version', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
    });
    snack.updateDependencies({
      'expo-constants': { version: '*' },
    });
    const state = await snack.getStateAsync();
    expect(state.dependencies).toMatchSnapshot();
  });

  it('does not resolve * when disabled', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      disabled: true,
    });
    snack.updateDependencies({
      'expo-constants': { version: '*' },
    });
    const state = await snack.getStateAsync();
    expect(state.dependencies).toMatchSnapshot();
  });

  it('resolves * after enabling', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      disabled: true,
    });
    snack.updateDependencies({
      'expo-constants': { version: '*' },
    });
    await snack.getStateAsync();
    snack.setDisabled(false);
    const state = await snack.getStateAsync();
    expect(state.dependencies).toMatchSnapshot();
  });

  it('updates preloaded module version when changing SDK version', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: { 'expo-av': { version: '*' } },
    });
    const state1 = await snack.getStateAsync();
    expect(state1.dependencies).toMatchSnapshot();
    snack.setSDKVersion(sdkVersions.prev);
    const state2 = await snack.getStateAsync();
    expect(state2.dependencies).toMatchSnapshot();
    expect(state1).not.toMatchObject(state2);
  });

  it('reports missing peer dependencies', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: {
        '@react-navigation/stack': {
          handle: 'snackager-1/@react-navigation~stack@5.10.0',
          version: '^5.9.0',
          peerDependencies: {
            'react-native': '*',
            '@react-navigation/native': '5.0.6',
            'react-native-screens': '^2.0.0',
            'react-native-gesture-handler': '^1.0.0',
            'react-native-safe-area-context': '^0.6.0',
            '@react-native-community/masked-view': '^0.1.0',
          },
        },
        '@react-navigation/drawer': {
          handle: 'snackager-1/@react-navigation~drawer@5.10.0',
          version: '^5.9.0',
          peerDependencies: {
            'react-native': '*',
            '@react-navigation/native': '5.0.5',
            'react-native-screens': '^2.0.0',
            'react-native-reanimated': '^1.0.0',
            'react-native-gesture-handler': '^1.0.0',
            'react-native-safe-area-context': '^0.7.0',
          },
        },
      },
    });
    const state = await snack.getStateAsync();
    expect(state.missingDependencies).toMatchSnapshot();
  });

  it('does not ask for a Google Fonts package that only its own subpaths list as a peer', async () => {
    const inter = { '@expo-google-fonts/inter': '0.4.1' };
    const dependencies = {
      '@expo-google-fonts/inter/400Regular': {
        version: '0.4.1',
        handle: 'inter-400Regular-handle',
        peerDependencies: inter,
      },
      'firebase/auth': {
        version: '9.0.0',
        handle: 'firebase-auth-handle',
        peerDependencies: { firebase: '9.0.0' },
      },
    };
    const snack = new Snack({ dependencies });
    expect(Object.keys((await snack.getStateAsync()).missingDependencies)).toEqual(['firebase']);

    const themed = { version: '1.0.0', handle: 'themed-text-handle', peerDependencies: inter };
    const other = new Snack({ dependencies: { ...dependencies, 'themed-text': themed } });
    expect((await other.getStateAsync()).missingDependencies).toMatchObject({
      '@expo-google-fonts/inter': { dependents: ['themed-text'], wantedVersion: '0.4.1' },
    });
  });

  it('re-resolves dependencies for the new SDK version when changing SDK version', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const bundleCalls: string[] = [];
    fetchMock.mockImplementation(async (url: string, options: Request) => {
      if (url.includes('/bundle/')) {
        bundleCalls.push(url);
        const sdk = new URL(url).searchParams.get('sdkVersion');
        return {
          status: 200,
          json: async () => ({
            name: 'firestorter',
            version: '2.0.1',
            hash: `firestorter-${sdk}@2.0.1`,
            handle: `snackager-2/firestorter-${sdk}@2.0.1`,
            dependencies: { mobx: '^4.0.0' },
          }),
        };
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: sdkVersions.prev,
        dependencies: {
          firestorter: { version: '2.0.1' },
          'bad-spec': { version: '-- 2 4' },
        },
      });
      const state1 = await snack.getStateAsync();
      expect(state1.dependencies.firestorter.handle).toBe(
        `snackager-2/firestorter-${sdkVersions.prev}@2.0.1`,
      );
      expect(state1.dependencies['bad-spec'].error).toBeDefined();

      snack.setSDKVersion(sdkVersions.current);
      expect(snack.getState().dependencies.firestorter.handle).toBeUndefined();
      expect(snack.getState().missingDependencies).toEqual({});
      expect(snack.getState().dependencies['bad-spec'].error).toBeDefined();
      const state2 = await snack.getStateAsync();
      expect(state2.dependencies.firestorter.handle).toBe(
        `snackager-2/firestorter-${sdkVersions.current}@2.0.1`,
      );
      expect(Object.keys(state2.missingDependencies)).toEqual(['mobx']);
      expect(state2.dependencies['bad-spec'].error).toBeDefined();
      expect(bundleCalls).toHaveLength(2);
      expect(bundleCalls[0]).toContain(`sdkVersion=${sdkVersions.prev}`);
      expect(bundleCalls[1]).toContain(`sdkVersion=${sdkVersions.current}`);
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('keeps saved dependency versions and handles when opening a saved Snack', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const bundleCalls: string[] = [];
    fetchMock.mockImplementation(async (url: string, options: Request) => {
      if (url.includes('/bundle/')) {
        bundleCalls.push(url);
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        disabled: true,
        dependencies: {
          'expo-av': {
            version: '~13.10.3',
            wantedVersion: '~13.10.3',
            handle: 'snackager-1/expo-av@13.10.3',
          },
        },
      });
      snack.setDisabled(false);
      const state = await snack.getStateAsync();
      expect(state.dependencies['expo-av']).toMatchObject({
        version: '~13.10.3',
        wantedVersion: '~13.10.5',
        handle: 'snackager-1/expo-av@13.10.3',
      });
      expect(state.unsaved).toBe(false);
      expect(bundleCalls).toHaveLength(0);
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('waits for new SDK wanted versions before resolving an auto-versioned dependency', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const bundleCalls: string[] = [];
    fetchMock.mockImplementation(async (url: string, options: Request) => {
      if (url.includes('/bundle/')) {
        bundleCalls.push(url);
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        dependencies: { 'expo-av': { version: '*' } },
      });
      const state1 = await snack.getStateAsync();
      expect(state1.dependencies['expo-av'].version).toBe('~13.10.5');
      expect(bundleCalls).toHaveLength(1);

      snack.setSDKVersion('51.0.0');
      const state2 = await snack.getStateAsync();
      expect(state2.dependencies['expo-av']).toMatchObject({
        version: '~14.0.7',
        wantedVersion: '~14.0.7',
        handle: 'snackager-1/expo-av@14.0.7',
      });
      expect(bundleCalls).toHaveLength(2);
      expect(bundleCalls[1]).toContain('/bundle/expo-av@~14.0.7?');
      expect(bundleCalls[1]).toContain('sdkVersion=51.0.0');
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('moves a recommendation accepted during an SDK switch to the new SDK version', async () => {
    const snack = new Snack({
      sdkVersion: '50.0.0',
      dependencies: { 'expo-av': { version: '~13.0.1' } },
    });
    await snack.getStateAsync();
    snack.setSDKVersion('51.0.0');
    snack.updateDependencies({ 'expo-av': { version: '~13.10.5' } });
    const state = await snack.getStateAsync();
    expect(state.dependencies['expo-av']).toMatchObject({
      version: '~14.0.7',
      wantedVersion: '~14.0.7',
      handle: 'snackager-1/expo-av@14.0.7',
    });
  });

  it('ignores a late wanted-versions failure from an earlier switch back to the same SDK', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const wantedResolvers: {
      resolve: (value: any) => void;
      reject: (e: any) => void;
    }[] = [];
    fetchMock.mockImplementation((url: string, options: Request) => {
      if (url.includes('bundledNativeModules.json')) {
        return new Promise((resolve, reject) => {
          wantedResolvers.push({ resolve, reject });
        });
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        dependencies: { 'expo-av': { version: '*' } },
      });
      wantedResolvers[0].resolve({ json: async () => ({ 'expo-av': '~13.10.5' }) });
      await snack.getStateAsync();

      snack.setSDKVersion('51.0.0');
      snack.setSDKVersion('50.0.0');
      snack.setSDKVersion('51.0.0');
      // 50.0.0 is served from cache on the switch back, so only the two 51.0.0 fetches run
      expect(wantedResolvers).toHaveLength(3);

      // Fail the replaced 51.0.0 request before the active 51.0.0 request succeeds
      wantedResolvers[1].reject(new Error('stale SDK 51 network failure'));
      await Promise.resolve();
      await Promise.resolve();
      wantedResolvers[2].resolve({
        json: async () => ({ 'expo-av': '~14.0.7' }),
      });
      const state = await snack.getStateAsync();
      expect(state.dependencies['expo-av']).toMatchObject({
        version: '~14.0.7',
        handle: 'snackager-1/expo-av@14.0.7',
      });
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('waits in getStateAsync until a dependency finishes resolving after an overlapping SDK switch', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    let releaseFirstBundle!: () => void;
    const firstBundleBlocked = new Promise<void>((resolve) => {
      releaseFirstBundle = resolve;
    });
    let releaseSecondWanted!: () => void;
    const secondWantedBlocked = new Promise<void>((resolve) => {
      releaseSecondWanted = resolve;
    });

    fetchMock.mockImplementation(async (url: string, options: Request) => {
      if (url.includes('/v2/versions/latest')) {
        return { json: async () => ({ data: { sdkVersions: {} } }) };
      }
      if (url.includes('50.0.0/bundledNativeModules.json')) {
        return { json: async () => ({ 'expo-av': '~13.10.5' }) };
      }
      if (url.includes('51.0.0/bundledNativeModules.json')) {
        await secondWantedBlocked;
        return { json: async () => ({ 'expo-av': '~14.0.7' }) };
      }
      if (url.includes('/bundle/')) {
        const sdk = new URL(url).searchParams.get('sdkVersion');
        if (url.includes('/bundle/firestorter@2.0.1?') && sdk === '50.0.0') {
          await firstBundleBlocked;
        }
        const match = /\/bundle\/([^?]+)/.exec(url)!;
        const spec = match[1];
        const idx = spec.lastIndexOf('@');
        const name = spec.slice(0, idx);
        const version = spec.slice(idx + 1);
        return {
          status: 200,
          json: async () => ({
            name,
            version,
            handle: `snackager-2/${name}-${sdk}@${version}`,
            dependencies: {},
          }),
        };
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        dependencies: {
          firestorter: { version: '2.0.1' },
          'expo-av': { version: '*' },
        },
      });
      await new Promise<void>((resolve) => {
        const unsubscribe = snack.addStateListener((state) => {
          if (state.wantedDependencyVersions) {
            unsubscribe();
            resolve();
          }
        });
      });

      // Enter getStateAsync once SDK 50 wanted versions are settled, so it suspends on
      // dependencyResolver, then switch to SDK 51 while SDK 51 wanted versions are still blocked
      let settled = false;
      const pendingState = snack.getStateAsync().then((state) => {
        settled = true;
        return state;
      });
      await Promise.resolve();
      snack.setSDKVersion('51.0.0');
      releaseFirstBundle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);

      releaseSecondWanted();
      const state = await pendingState;
      expect(state.sdkVersion).toBe('51.0.0');
      expect(state.dependencies['expo-av']).toMatchObject({
        version: '~14.0.7',
        handle: 'snackager-2/expo-av-51.0.0@~14.0.7',
      });
      expect(state.dependencies.firestorter.handle).toBe('snackager-2/firestorter-51.0.0@2.0.1');
    } finally {
      releaseFirstBundle();
      releaseSecondWanted();
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('backs off and times out in getStateAsync when state keeps changing', async () => {
    jest.useFakeTimers();
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: Request) => {
      if (url.includes('/v2/versions/latest')) {
        return { json: async () => ({ data: { sdkVersions: {} } }) };
      }
      if (url.includes('bundledNativeModules.json')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error('offline');
      }
      if (url.includes('/bundle/')) {
        return {
          status: 200,
          json: async () => ({
            name: 'expo-av',
            version: '*',
            handle: 'handle',
            dependencies: {},
          }),
        };
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        dependencies: { 'expo-av': { version: '*' } },
      });
      const timer = setInterval(() => {
        snack.setSDKVersion(snack.getState().sdkVersion === '50.0.0' ? '51.0.0' : '50.0.0');
      }, 30);

      const caught = snack.getStateAsync().catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      clearInterval(timer);

      const error = await caught;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/Timed out waiting for Snack state to stabilize/);
    } finally {
      fetchMock.mockImplementation(defaultImpl);
      jest.useRealTimers();
    }
  });

  it('ignores stale responses from earlier SDK versions after switching SDKs rapidly', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const resolvers: { sdk: string; resolve: (value: any) => void }[] = [];
    fetchMock.mockImplementation((url: string, options: Request) => {
      if (url.includes('/bundle/')) {
        const sdk = new URL(url).searchParams.get('sdkVersion')!;
        return new Promise((resolve) => {
          resolvers.push({ sdk, resolve });
        });
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: sdkVersions.prev,
        dependencies: {
          firestorter: { version: '2.0.1' },
        },
      });
      // Switch prev -> current -> prev while earlier requests are still in flight
      snack.setSDKVersion(sdkVersions.current);
      snack.setSDKVersion(sdkVersions.prev);

      expect(resolvers.map((r) => r.sdk)).toEqual([
        sdkVersions.prev,
        sdkVersions.current,
        sdkVersions.prev,
      ]);

      // Settle both canceled earlier requests BEFORE the active one to verify they neither
      // overwrite state nor clear the active request's slot
      resolvers[0].resolve({
        status: 200,
        json: async () => ({
          name: 'firestorter',
          version: '2.0.1',
          handle: 'stale-first-prev-handle',
          dependencies: {},
        }),
      });
      resolvers[1].resolve({
        status: 500,
        text: async () => 'stale error from current SDK',
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(snack.getState().dependencies.firestorter.handle).toBeUndefined();
      expect(snack.getState().dependencies.firestorter.error).toBeUndefined();

      resolvers[2].resolve({
        status: 200,
        json: async () => ({
          name: 'firestorter',
          version: '2.0.1',
          handle: 'active-prev-handle',
          dependencies: {},
        }),
      });
      const finalState = await snack.getStateAsync();
      expect(finalState.dependencies.firestorter).toMatchObject({
        handle: 'active-prev-handle',
      });
      expect(finalState.dependencies.firestorter.error).toBeUndefined();
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('reuses cached wanted versions and resolved handles without fetching when switching SDKs back', async () => {
    const fetchMock = globalThis.fetch as jest.Mock;
    const defaultImpl = fetchMock.getMockImplementation()!;
    const fetchedUrls: string[] = [];
    fetchMock.mockImplementation(async (url: string, options: Request) => {
      fetchedUrls.push(url);
      if (url.includes('/v2/versions/latest')) {
        return { json: async () => ({ data: { sdkVersions: {} } }) };
      }
      if (url.includes('50.0.0/bundledNativeModules.json')) {
        return { json: async () => ({ 'expo-av': '~13.10.5' }) };
      }
      if (url.includes('51.0.0/bundledNativeModules.json')) {
        return { json: async () => ({ 'expo-av': '~14.0.7' }) };
      }
      if (url.includes('/bundle/')) {
        const sdk = new URL(url).searchParams.get('sdkVersion');
        const spec = /\/bundle\/([^?]+)/.exec(url)![1];
        const idx = spec.lastIndexOf('@');
        const name = spec.slice(0, idx);
        const version = spec.slice(idx + 1);
        return {
          status: 200,
          json: async () => ({
            name,
            version,
            handle: `snackager-2/${name}-${sdk}@${version}`,
            dependencies: name === 'firestorter' ? { mobx: '^4.0.0' } : {},
          }),
        };
      }
      return defaultImpl(url, options);
    });

    try {
      const snack = new Snack({
        sdkVersion: '50.0.0',
        dependencies: {
          firestorter: { version: '2.0.1' },
          'expo-av': { version: '*' },
        },
      });
      await snack.getStateAsync();

      snack.setSDKVersion('51.0.0');
      const state51 = await snack.getStateAsync();
      expect(state51.dependencies.firestorter.handle).toBe('snackager-2/firestorter-51.0.0@2.0.1');
      expect(state51.dependencies['expo-av'].handle).toBe('snackager-2/expo-av-51.0.0@~14.0.7');
      expect(Object.keys(state51.missingDependencies)).toEqual(['mobx']);

      // Switching back to 50 and again to 51 makes zero network requests
      fetchedUrls.length = 0;
      snack.setSDKVersion('50.0.0');
      const backTo50 = await snack.getStateAsync();
      expect(backTo50.dependencies.firestorter.handle).toBe('snackager-2/firestorter-50.0.0@2.0.1');
      expect(backTo50.dependencies['expo-av']).toMatchObject({
        version: '~13.10.5',
        handle: 'snackager-2/expo-av-50.0.0@~13.10.5',
      });
      expect(Object.keys(backTo50.missingDependencies)).toEqual(['mobx']);

      snack.setSDKVersion('51.0.0');
      const backTo51 = await snack.getStateAsync();
      expect(backTo51.dependencies.firestorter.handle).toBe('snackager-2/firestorter-51.0.0@2.0.1');
      expect(backTo51.dependencies['expo-av']).toMatchObject({
        version: '~14.0.7',
        handle: 'snackager-2/expo-av-51.0.0@~14.0.7',
      });
      expect(fetchedUrls).toEqual([]);
    } finally {
      fetchMock.mockImplementation(defaultImpl);
    }
  });

  it('fetches wanted versions again after switching SDKs back with no dependencies', async () => {
    const snack = new Snack({
      sdkVersion: sdkVersions.current,
      dependencies: {
        'expo-constants': { version: '*' },
      },
    });
    const state1 = await snack.getStateAsync();
    const expectedVersion = state1.dependencies['expo-constants'].version;
    expect(expectedVersion).not.toBe('*');

    snack.updateDependencies({ 'expo-constants': null });
    snack.setSDKVersion(sdkVersions.prev);
    snack.setSDKVersion(sdkVersions.current);
    snack.updateDependencies({ 'expo-constants': { version: '*' } });
    const state2 = await snack.getStateAsync();
    expect(state2.dependencies['expo-constants'].version).toBe(expectedVersion);
  });
});
