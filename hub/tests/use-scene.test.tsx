// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { onScene, scene, type Project } from '../src/world/stage';
import { useScene } from '../src/world/useScene';

const HOME = null;
const MADE: Project = { name: 'Q', colour: 'indigo' };
const Page = ({ project }: { project?: Project }) => (useScene({ project, shape: project ? undefined : 'mark' }), null);
const Shell = ({ project, page }: { project: Project | null; page?: React.ReactNode }) => (
  useScene({ project, shape: 'heart' }, true),
  page
);

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

test('a page that opens in the same moment as the shell still has its own wish', async () => {
  await act(() => root.render(<Shell project={HOME} page={<Page project={MADE} />} />));
  expect(scene()).toMatchObject({ project: MADE, shape: 'heart' });
});

test('the shell changes its wish under the page, and has the print back when the page closes', async () => {
  const other: Project = { name: 'Launch', colour: 'purple' };
  await act(() => root.render(<Shell project={HOME} page={<Page project={MADE} />} />));
  await act(() => root.render(<Shell project={other} page={<Page project={MADE} />} />));
  expect(scene().project).toBe(MADE);
  await act(() => root.render(<Shell project={other} />));
  expect(scene()).toMatchObject({ project: other, shape: 'heart' });
});

test('going from one page to the next paints the ground once, before anything is seen', async () => {
  const [first, second]: Project[] = [MADE, { name: 'R', colour: 'teal' }];
  await act(() => root.render(<Page key="1" project={first} />));
  const seen: unknown[] = [];
  const stop = onScene(() => seen.push(scene().project));
  await act(() => root.render(<Page key="2" project={second} />));
  stop();
  expect(seen).toEqual([second]);
});
