// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ArtChoice } from '../src/theme/contract';

const engine = vi.hoisted(() => ({ loaded: 0, goals: [] as { spot: { hush?: number } }[], drifts: undefined as boolean | undefined, disposed: 0, prepared: [] as string[] }));
vi.mock('../src/print/app/start', () => {
  engine.loaded++;
  return {
    start: () => ({
      set drifts(value: boolean) {
        engine.drifts = value;
      },
      set: (goal: (typeof engine.goals)[number]) => engine.goals.push(goal),
      shine: () => {},
      prepare: (shape: string) => engine.prepared.push(shape),
      dispose: () => engine.disposed++,
    }),
  };
});

import { LivingPrint } from '../src/world/LivingPrint';
import { ask, scene } from '../src/world/stage';
import { useScene } from '../src/world/useScene';
import { applyTheme, builtin, resolveTheme } from '../src/theme/resolver';

const wear = (id: string, art?: ArtChoice) => applyTheme(resolveTheme({ personal: { ...builtin(id), ...(art && { art }) }, systemDark: false }));
let root: Root;
let host: HTMLElement;
let page: ReturnType<typeof ask>;
const settled = async () => {
  await act(() => vi.dynamicImportSettled());
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Nothing is idle until a test says so.
  vi.stubGlobal('requestIdleCallback', () => 1);
  vi.stubGlobal('cancelIdleCallback', () => {});
  Object.assign(engine, { goals: [], drifts: undefined, disposed: 0, prepared: [] });
  page = ask({});
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  page.drop();
  wear('mixed');
  vi.unstubAllGlobals();
});
const last = () => engine.goals.at(-1)?.spot.hush;

it('gives a page its own way over the shell, though both open in the same moment and the page asks first', async () => {
  const mine = { name: 'Launch', colour: '#4f46e5' };
  const Page = ({ project }: { project: typeof mine | null }) => (useScene({ project }), null);
  const Shell = ({ project }: { project: typeof mine | null }) => (useScene({ project: null, art: true }, true), h(Page, { project }));
  await act(() => root.render(h(Shell, { project: mine })));
  expect(scene()).toMatchObject({ project: mine, art: true });
  await act(() => root.render(h(Shell, { project: null })));
  expect(scene().project).toBeNull();
});

// The order matters: the module is loaded once for the file, so the themes that must not load it come first.
it('loads nothing in a theme without art, wherever you go', async () => {
  wear('plain');
  await act(() => root.render(h(LivingPrint)));
  await act(() => page.change({ art: true }));
  await settled();
  expect(engine.loaded).toBe(0);
  expect(host.querySelector('.living')?.childElementCount).toBe(0);
});
it('leaves a working page plain at Quiet, and loads nothing until a page has the print', async () => {
  wear('mixed');
  await act(() => root.render(h(LivingPrint)));
  await settled();
  expect(engine.loaded).toBe(0);
  await act(() => page.change({ art: true }));
  await settled();
  expect(last()).not.toBe(1);
  await act(() => page.change({}));
  expect(last()).toBe(1);
});
it('moves by itself only at Full, where it is on every page', async () => {
  wear('mixed', { print: 'full' });
  await act(() => root.render(h(LivingPrint)));
  await settled();
  expect(last()).not.toBe(1);
  expect(engine.drifts).toBe(true);
  await act(() => wear('mixed'));
  expect(engine.drifts).toBe(false);
  expect(last()).toBe(1);
  // Turning the art off takes the canvas away at once.
  await act(() => wear('mixed', { print: 'off' }));
  expect(engine.disposed).toBe(1);
});
it('makes the prints of the places someone may go to next, whichever part of the page names them', async () => {
  wear('mixed');
  const [rail, today] = [['Orchard', 'Kiln'], ['Kiln', 'Harbour']];
  const Names = ({ soon }: { soon: string[] }) => (useScene({ art: true, soon }), null);
  await act(() => root.render(h('div', null, h(LivingPrint), h(Names, { soon: rail }), h(Names, { soon: today }))));
  await settled();
  expect(engine.prepared).toEqual(['mark', 'O', 'K', 'H']);
  // Another wish does not make them again.
  await act(() => page.change({ shape: 'heart' }));
  expect(engine.prepared).toHaveLength(4);
});
