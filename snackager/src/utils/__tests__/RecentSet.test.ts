import { expect, it } from 'bun:test';

import RecentSet from '../RecentSet';

it('drops the value used least recently once it holds more than its capacity', () => {
  const set = new RecentSet<string>(2);
  set.add('a');
  set.add('b');
  expect(set.has('a')).toBe(true);
  set.add('c');
  expect([set.has('a'), set.has('b'), set.has('c')]).toEqual([true, false, true]);
});

it('counts adding a value it holds as a use', () => {
  const set = new RecentSet<string>(2);
  set.add('a');
  set.add('b');
  set.add('a');
  set.add('c');
  expect([set.has('a'), set.has('b'), set.has('c')]).toEqual([true, false, true]);
});

it('holds nothing after it is cleared', () => {
  const set = new RecentSet<string>(2);
  set.add('a');
  set.clear();
  expect(set.has('a')).toBe(false);
});
