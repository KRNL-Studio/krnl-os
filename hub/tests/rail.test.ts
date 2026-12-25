// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import {
  initial,
  moveRail,
  railChoice,
  readRail,
  saveRail,
  watchRail,
} from '../src/shell/railChoice';

afterEach(() => localStorage.clear());

test('the links start in the order drawn, and the rest of the places wait to be asked for', () => {
  const choice = railChoice(null, [...initial, 'boards', 'connections']);
  expect(choice.order).toEqual(['today', 'inbox', 'my-issues', 'docs', 'chat', 'agents', 'boards', 'connections']);
  expect(choice.hidden).toEqual(['boards', 'connections']);
});

test('a choice saved before there was a Today keeps its order, with Today first', () => {
  const raw = JSON.stringify({ order: ['chat', 'inbox'], hidden: ['docs'] });
  expect(railChoice(raw, initial).order.slice(0, 3)).toEqual(['today', 'chat', 'inbox']);
  const moved = JSON.stringify({ order: ['chat', 'today'], hidden: [] });
  expect(railChoice(moved, initial).order.slice(0, 2)).toEqual(['chat', 'today']);
});

test('Apps came after a saved choice, so it waits to be asked for, and stays once it was', () => {
  const places = ['today', 'docs', 'apps', 'chat', 'p/new'];
  const before = JSON.stringify({ order: ['today', 'chat', 'docs'], hidden: ['docs'] });
  expect(railChoice(before, places)).toEqual({ order: ['today', 'chat', 'docs', 'apps', 'p/new'], hidden: ['docs', 'apps'] });
  const chosen = JSON.stringify({ order: ['today', 'apps', 'chat', 'docs'], hidden: [] });
  expect(railChoice(chosen, places).hidden).toEqual([]);
});

test('moving and hiding links persists per member and workspace and updates other views', () => {
  const changed = vi.fn();
  const stop = watchRail(changed);
  const next = moveRail({ order: initial, hidden: ['docs'] }, 'chat', 'today');
  expect(next.order.slice(0, 2)).toEqual(['chat', 'today']);
  expect(saveRail('w', 'one', next)).toBe(true);
  stop();
  expect(changed).toHaveBeenCalledOnce();
  expect(railChoice(readRail('w', 'one'), initial)).toEqual(next);
  expect(readRail('w', 'two')).toBeNull();
  expect(readRail('other', 'one')).toBeNull();
});

test('bad storage, duplicates and revoked access cannot add links', () => {
  expect(railChoice('{', initial).order).toEqual(initial);
  const raw = JSON.stringify({ order: ['chat', 'agents', 'chat'], hidden: ['agents'] });
  expect(railChoice(raw, ['inbox', 'chat'])).toEqual({ order: ['chat', 'inbox'], hidden: [] });
});

test('projects can move within their group and a new project appears beside existing ones', () => {
  const choice = railChoice(null, [...initial, 'p/a', 'p/b']);
  expect(choice.hidden).toEqual([]);
  const moved = moveRail(choice, 'p/b', 'p/a');
  expect(moved.order.slice(-2)).toEqual(['p/b', 'p/a']);
  expect(moveRail(choice, 'p/b', 'docs')).toBe(choice);
  const raw = JSON.stringify({ ...moved, hidden: ['p/b'] });
  const next = railChoice(raw, [...initial, 'p/a', 'p/b', 'p/c']);
  expect(next.order.slice(-3)).toEqual(['p/b', 'p/a', 'p/c']);
  expect(next.hidden).toEqual(['p/b']);
});
