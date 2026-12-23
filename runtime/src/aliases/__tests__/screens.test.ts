import { createRequire } from 'module';

// Loading a second copy registers RNSScreen twice before the Snack can start.
it.each(['expo-router', '@react-navigation/drawer'])(
  '%s resolves the same react-native-screens as the runtime',
  (consumer) => {
    const runtime = createRequire(__filename);
    const navigation = createRequire(runtime.resolve(consumer));
    expect(navigation.resolve('react-native-screens')).toBe(
      runtime.resolve('react-native-screens'),
    );
  },
);
