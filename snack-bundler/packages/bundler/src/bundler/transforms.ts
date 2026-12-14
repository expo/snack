import { createRequire } from 'node:module';

import * as babel from '@babel/core';

const require = createRequire(import.meta.url);

// Resolve our own trusted, pinned Babel plugins once at startup.
// Package contents are strictly data — `babelrc: false, configFile: false` is always enforced.
const HERMES_PARSER_PLUGIN = require.resolve('babel-plugin-syntax-hermes-parser');
const FLOW_STRIP_PLUGIN = require.resolve('@babel/plugin-transform-flow-strip-types');

let cachedWorkletsPlugin: string | null | undefined;
function getWorkletsPluginPath(): string | null {
  if (cachedWorkletsPlugin !== undefined) return cachedWorkletsPlugin;
  try {
    cachedWorkletsPlugin = require.resolve('react-native-worklets/plugin');
  } catch {
    try {
      cachedWorkletsPlugin = require.resolve('react-native-reanimated/plugin');
    } catch {
      cachedWorkletsPlugin = null;
    }
  }
  return cachedWorkletsPlugin;
}

/**
 * Fast heuristic to detect Flow files before invoking Hermes parser.
 * Avoids Babel overhead for the ~95% of npm files that are plain JS/TS.
 */
const FLOW_PRAGMA_RE = /@flow\b|@noflow\b/;
const FLOW_SYNTAX_RE =
  /\b(?:opaque\s+type|declare\s+(?:module|class|function|var|type|opaque|export|interface)|import\s+typeof\s|export\s+type\s+\w+\s*=|interface\s+\w+\s*\{[^}]*\+?\w+\s*:)/;

export function likelyContainsFlow(code: string, ext: string): boolean {
  if (ext === 'ts' || ext === 'tsx') return false;
  if (FLOW_PRAGMA_RE.test(code.slice(0, 1024))) return true;
  return FLOW_SYNTAX_RE.test(code);
}

/**
 * Strip Flow type annotations using Meta's official Hermes parser + Babel's
 * Flow strip plugin on a raw in-memory string (zero disk reads, zero config discovery).
 */
export function stripFlowSyntax(code: string, filename: string): string {
  const result = babel.transformSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    sourceMaps: false,
    compact: false,
    plugins: [HERMES_PARSER_PLUGIN, FLOW_STRIP_PLUGIN],
  });
  return result?.code ?? code;
}

/**
 * Heuristic to detect whether a file in a Reanimated/Worklets-enabled package
 * contains worklet directives or animated hooks that need the worklets Babel pass.
 */
const WORKLET_HINT_RE =
  /['"]worklet['"]|\b(?:useAnimatedStyle|useAnimatedProps|useDerivedValue|useAnimatedReaction|useAnimatedScrollHandler|useAnimatedGestureHandler|useAnimatedKeyboard|useAnimatedSensor|useFrameCallback|useWorkletCallback|runOnUI|runOnJS|scheduleOnUI|scheduleOnRN|createWorklet|makeShareable|withTiming|withSpring|withDecay|withDelay|withRepeat|withSequence)\b/;

export function likelyNeedsWorkletsTransform(code: string): boolean {
  return WORKLET_HINT_RE.test(code);
}

/**
 * Run Snackager's pinned `react-native-worklets/plugin` on an in-memory string.
 * Supports JS, JSX, TS, TSX, and Flow syntax safely with zero config file loading.
 */
export function applyWorkletsTransform(
  code: string,
  filename: string,
  options: { isTypeScript: boolean; virtualRootPrefix?: string },
): string {
  const workletsPlugin = getWorkletsPluginPath();
  if (!workletsPlugin) return code;

  const plugins: babel.PluginItem[] = [];
  const presets: babel.PluginItem[] = [];

  if (options.isTypeScript) {
    presets.push([
      require.resolve('@babel/preset-typescript'),
      { isTSX: filename.endsWith('.tsx'), allExtensions: true },
    ]);
  } else if (likelyContainsFlow(code, 'js')) {
    plugins.push(HERMES_PARSER_PLUGIN, FLOW_STRIP_PLUGIN);
  }

  plugins.push(workletsPlugin);

  const result = babel.transformSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    sourceMaps: false,
    compact: false,
    parserOpts: options.isTypeScript
      ? { plugins: ['jsx', 'typescript'] }
      : { plugins: ['jsx'] },
    presets,
    plugins,
  });

  let transformed = result?.code ?? code;
  if (options.virtualRootPrefix) {
    transformed = transformed.split(options.virtualRootPrefix).join('');
  }
  return transformed;
}

const DEFAULT_ROUTER_ENV: Record<string, string> = {
  EXPO_ROUTER_APP_ROOT: 'module://app',
  EXPO_ROUTER_IMPORT_MODE: 'sync',
  EXPO_PROJECT_ROOT: '/',
};

/**
 * Self-contained pure AST transform equivalent to `snack-require-context`'s
 * `require.context(...)` virtual module plugin (for `expo-router`).
 */
export function applyRequireContextTransform(code: string, filename: string): string {
  if (!code.includes('require.context')) return code;

  const plugin = ({ types: t }: typeof babel): babel.PluginObj => ({
    name: 'snack-bundler-require-context',
    visitor: {
      CallExpression(callPath) {
        const { callee, arguments: args } = callPath.node;
        if (
          !t.isMemberExpression(callee) ||
          !t.isIdentifier(callee.object, { name: 'require' }) ||
          !t.isIdentifier(callee.property, { name: 'context' }) ||
          callPath.scope.hasOwnBinding('require') ||
          args.length < 1
        ) {
          return;
        }

        const readStringOrEnv = (node: (typeof args)[number] | undefined): string | undefined => {
          if (!node) return undefined;
          if (t.isStringLiteral(node)) return node.value;
          if (
            t.isMemberExpression(node) &&
            t.isMemberExpression(node.object) &&
            t.isIdentifier(node.object.object, { name: 'process' }) &&
            t.isIdentifier(node.object.property, { name: 'env' }) &&
            t.isIdentifier(node.property)
          ) {
            return DEFAULT_ROUTER_ENV[node.property.name] ?? '';
          }
          return undefined;
        };

        const directory = readStringOrEnv(args[0]);
        if (!directory || !/^module:\/{1,2}|\.\//.test(directory)) return;

        const isRecursive = t.isBooleanLiteral(args[1]) ? args[1].value : true;
        const matching = t.isRegExpLiteral(args[2]) ? args[2].pattern : '^\\./.*$';
        const mode = readStringOrEnv(args[3]) === 'async' ? 'async' : 'sync';

        const encodedQuery = new URLSearchParams({
          ctx: Buffer.from(
            JSON.stringify({ directory, isRecursive, matching, mode }),
            'utf8',
          ).toString('base64'),
        }).toString();

        callPath.replaceWith(
          t.callExpression(t.identifier('require'), [
            t.stringLiteral(`${directory}?${encodedQuery}`),
          ]),
        );
      },
    },
  });

  const result = babel.transformSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    sourceMaps: false,
    compact: false,
    parserOpts: { plugins: ['jsx', 'typescript'] },
    plugins: [plugin],
  });
  return result?.code ?? code;
}
