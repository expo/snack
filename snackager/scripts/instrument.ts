import { transformSync, types as t, type NodePath, type PluginObj } from '@babel/core';
import type { FileCoverageData } from 'istanbul-lib-coverage';
import { programVisitor } from 'istanbul-lib-instrument';
import fs from 'node:fs';
import path from 'node:path';

export const snackagerRoot = path.resolve(__dirname, '..');
export const sourceRoots = [
  path.join(snackagerRoot, 'api', 'src'),
  path.join(snackagerRoot, 'builder', 'src'),
  path.join(snackagerRoot, 'shared'),
];
export const extraSourceFiles = [path.join(snackagerRoot, 'cli.ts')];

export function isSource(filename: string): boolean {
  if (extraSourceFiles.includes(filename)) {
    return true;
  }
  const root = sourceRoots.find((candidate) => filename.startsWith(candidate + path.sep));
  if (!root) {
    return false;
  }
  const relative = filename.slice(root.length);
  return !/[/\\]__(?:tests|fixtures|integration-tests|mocks|e2e)__[/\\]|\.d\.ts$/.test(relative);
}

export function instrument(filename: string): { code: string; coverage: FileCoverageData } {
  let coverage!: FileCoverageData;
  const options = {
    filename,
    babelrc: false,
    configFile: false,
    assumptions: { noDocumentAll: true },
    parserOpts: { plugins: ['typescript' as const] },
    plugins: [
      require.resolve('@babel/plugin-proposal-logical-assignment-operators'),
      require.resolve('@babel/plugin-proposal-optional-chaining'),
      (): PluginObj => ({
        visitor: {
          Program: {
            exit(program): void {
              exposeConditions(program);
              const visitor = programVisitor(t, filename);
              visitor.enter(program);
              coverage = visitor.exit(program).fileCoverage;
            },
          },
        },
      }),
    ],
  };
  const result = transformSync(fs.readFileSync(filename, 'utf8'), options);
  return { code: result!.code!, coverage };
}

function exposeConditions(program: NodePath<t.Program>): void {
  let value: t.Identifier;
  program.traverse({
    Loop({ node }): void {
      // Istanbul counts the loop statement but omits the outcomes of its predicate
      if ('test' in node && node.test && !t.isBooleanLiteral(node.test)) {
        const test = node.test;
        node.test = t.conditionalExpression(test, t.booleanLiteral(true), t.booleanLiteral(false));
        node.test.loc = test.loc;
      }
    },
    LogicalExpression: {
      exit(expression): void {
        const { left, right, operator } = expression.node;
        // Save the left operand once. Only the short-circuit arm reads it, before any other code runs.
        value ??= program.scope.generateDeclaredUidIdentifier('value');
        const saved = t.assignmentExpression('=', t.cloneNode(value), left);
        const test = operator === '??' ? t.binaryExpression('!=', saved, t.nullLiteral()) : saved;
        const result =
          operator === '&&'
            ? t.conditionalExpression(test, right, t.cloneNode(value))
            : t.conditionalExpression(test, t.cloneNode(value), right);
        result.loc = expression.node.loc;
        expression.replaceWith(result);
      },
    },
    ConditionalExpression: {
      exit({ node }): void {
        // Istanbul skips nodes without a source location, including Babel's optional-chain checks
        if (!node.loc) {
          t.traverseFast(node, (child) => {
            node.loc ??= child.loc;
          });
        }
        node.consequent.loc ??= node.loc;
        node.alternate.loc ??= node.loc;
      },
    },
  });
}
