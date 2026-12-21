import { expect, it } from 'bun:test';
import type { FileCoverageData } from 'istanbul-lib-coverage';
import vm from 'node:vm';

import { instrument } from '../../scripts/instrument';

it('counts both outcomes of short circuits and loop predicates', () => {
  const filename = require.resolve('./fixtures/coverage');
  const { code, coverage } = instrument(filename);
  const context = vm.createContext({ module: { exports: {} } });
  new vm.Script(new Bun.Transpiler({ loader: 'ts' }).transformSync(code)).runInContext(context);

  expect(Object.values(coverage.b)).toEqual(Array.from({ length: 7 }, () => [0, 0]));
  const hits: FileCoverageData = context.__coverage__[filename];
  const { read, initialize, label, drain } = context.module.exports;
  expect(
    read({
      count: 7,
      next(this: { count: number }): number {
        return this.count;
      },
    }),
  ).toBe(7);
  expect(initialize({ count: 1 })).toBe(1);
  expect(label({ count: 1 }, true)).toBe('set');
  drain([]);
  for (const outcomes of Object.values(hits.b)) {
    expect([...outcomes].sort()).toEqual([0, 1]);
  }

  read();
  read({ count: 0 });
  expect(initialize({})).toBe(0);
  expect(label(undefined, true)).toBe('empty');
  drain([1]);
  for (const outcomes of Object.values(hits.b)) {
    expect(outcomes.every((count) => count > 0)).toBe(true);
  }
});
