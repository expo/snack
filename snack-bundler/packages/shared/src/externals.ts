/**
 * Modules provided implicitly by the Snack Runtime that should never be bundled
 * and should not prompt the user to install as peer dependencies.
 */
export const CORE_EXTERNALS: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-native',
  'react-native-web',
  'react-native-windows',
  'react-dom',
  'expo',
  'expo-modules-core',
  '@unimodules/core',
  '@unimodules/react-native-adapter',
  'unimodules-permissions-interface',
  'AssetRegistry',
  '@react-native/assets-registry/registry',
  'react-native-web/dist/modules/AssetRegistry',
  'react-native/Libraries/Image/AssetRegistry',
  'react-native/Libraries/Image/AssetSourceResolver',
  'react-native/Libraries/Image/resolveAssetSource',
  'react-native/Libraries/Core/ReactNativeVersion',
  'react-native/Libraries/BatchedBridge/BatchedBridge',
  'react-native/Libraries/ReactNative/AppContainer',
  'react-native/Libraries/Utilities/dismissKeyboard',
  'react-native/Libraries/Renderer/shims/ReactNative',
  'react-native/Libraries/Components/UnimplementedViews/UnimplementedView',
  'react-native/Libraries/Components/TextInput/TextInputState',
  'react-native/Libraries/Core/Devtools/parseErrorStack',
  'react-native/Libraries/Core/Devtools/symbolicateStackTrace',
  'react-native/Libraries/Core/Devtools/getDevServer',
  'react-native/Libraries/Utilities/PolyfillFunctions',
  'react-native-web/dist/modules/UnimplementedView',
  'react-native/Libraries/Utilities/codegenNativeCommands',
  'react-native/Libraries/NativeComponent/NativeComponentRegistry',
  'react-native/Libraries/Utilities/codegenNativeComponent',
  'react-native/Libraries/NativeComponent/ViewConfigIgnore',
  'react-native/Libraries/ReactNative/RendererProxy',
  'metro',
];

/**
 * Packages that must never be bundled inside another package; if referenced they
 * are externalized and surfaced as peer dependencies so the Snack Runtime loads
 * a single shared instance.
 */
export const PACKAGE_EXTERNALS: readonly string[] = [
  'react-native-gesture-handler',
  'react-native-maps',
  'react-native-reanimated',
  'react-native-worklets',
  'react-native-safe-area-context',
  'react-native-screens',
  'react-native-svg',
  'react-native-vector-icons',
  'lottie-react-native',
  'expo-ads-admob',
  'expo-ads-facebook',
  'expo-analytics-amplitude',
  'expo-app-auth',
  'expo-asset',
  'expo-av',
  'expo-background-fetch',
  'expo-barcode-scanner',
  'expo-blur',
  'expo-calendar',
  'expo-camera',
  'expo-constants',
  'expo-contacts',
  'expo-document-picker',
  'expo-face-detector',
  'expo-facebook',
  'expo-file-system',
  'expo-font',
  'expo-gl',
  'expo-google-sign-in',
  'expo-haptics',
  'expo-image-manipulator',
  'expo-image-picker',
  'expo-intent-launcher',
  'expo-keep-awake',
  'expo-linear-gradient',
  'expo-linking',
  'expo-local-authentication',
  'expo-localization',
  'expo-location',
  'expo-mail-composer',
  'expo-media-library',
  'expo-permissions',
  'expo-print',
  'expo-processing',
  'expo-secure-store',
  'expo-sharing',
  'expo-sms',
  'expo-speech',
  'expo-task-manager',
  'expo-web-browser',
  '@expo/vector-icons',
  '@react-navigation/native',
];

/** Dependencies ignored when reporting peer dependencies to Snack clients. */
export const IGNORED_DEPENDENCIES = new Set(['react-native-windows', 'metro']);

/** Peer dependencies hidden from the manifest so the website does not prompt for them. */
export const HIDDEN_PEER_DEPENDENCIES = new Set(['@babel/core', '@babel/runtime']);

const CORE_EXTERNALS_SET = new Set(CORE_EXTERNALS);
const PACKAGE_EXTERNALS_SET = new Set(PACKAGE_EXTERNALS);

const GESTURE_HANDLER_SUBPATH_RE = /^react-native-gesture-handler\/[^/]+$/;
const RN_VECTOR_ICONS_RE = /^react-native-vector-icons(\/.*)?$/;
const EXPO_VECTOR_ICONS_RE = /^@expo\/vector-icons(\/.*)?$/;

export function isCoreExternal(specifier: string): boolean {
  return CORE_EXTERNALS_SET.has(specifier);
}

export function isPackageExternal(specifier: string): boolean {
  return PACKAGE_EXTERNALS_SET.has(specifier);
}

export function isExternal(specifier: string): boolean {
  return CORE_EXTERNALS_SET.has(specifier) || PACKAGE_EXTERNALS_SET.has(specifier);
}

/**
 * Determine whether an import specifier inside a bundled package should be
 * marked external (`require("<specifier>")`) instead of bundled.
 */
export function isExternalImport(
  specifier: string,
  peerExternals: ReadonlySet<string>,
  options: { expoRouterPlugin?: boolean } = {},
): boolean {
  if (
    CORE_EXTERNALS_SET.has(specifier) ||
    PACKAGE_EXTERNALS_SET.has(specifier) ||
    peerExternals.has(specifier)
  ) {
    return true;
  }

  if (options.expoRouterPlugin && specifier.startsWith('module://app')) {
    return true;
  }

  if (GESTURE_HANDLER_SUBPATH_RE.test(specifier)) {
    return true;
  }

  if (RN_VECTOR_ICONS_RE.test(specifier) || EXPO_VECTOR_ICONS_RE.test(specifier)) {
    return true;
  }

  return false;
}
