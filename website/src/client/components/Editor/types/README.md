# Vendored types

Some libraries are bundled inside the Runtime, without their types. This means we have to manually add them to Monaco.

## Existing types

- `react-native-skia/lib/module/web` and `@shopify/react-native-skia/lib/module/web` (the old name) → See `runtime/src/NativeModules/ReactNativeSkia.tsx`.
