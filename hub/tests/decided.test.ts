// @vitest-environment happy-dom
/* The decisions as a person uses them: write one, change one and see the old one struck, correct one, and take one back. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Decision } from '../shared/api';
import { core } from './helpers/fakeCore';

let editable = true;
vi.mock('../src/backend/react', async () => (await import('./helpers/fakeCore')).fakeReact);
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1', name: 'Studio' }, me: { _id: 'me', name: 'Rohan' } }), useCan: () => editable }));
vi.mock('../src/shell/Regions', () => ({ IndexBack: () => null }));
const toasts: { said: string; undo?: () => void }[] = [];
vi.mock('sonner', () => {
  const toast = (said: string, more?: { action?: { onClick: () => void } }) => void toasts.push({ said, undo: more?.action?.onClick });
  return { toast: Object.assign(toast, { error: toast, success: toast }) };
});
const { Decided } = await import('../src/memory/Decided');

const decision = (id: string, what: string, more: Partial<Decision> = {}): Decision => ({
  id: id as never, what, why: 'It is cheaper', cut: false, projectId: 'p1' as never, decidedBy: 'Rohan', savedBy: 'Rohan', at: Date.now(), source: null, stands: true, replacedBy: null, revision: 3, path: `/w/w1/p/p1/docs/${id}`, ...more,
});
const list = (...decisions: Decision[]) => core.set('decisions:list', { decisions, more: false });
const now = () => (core.answers['decisions:list'] as { decisions: Decision[] }).decisions;

let root: Root;
let host: HTMLDivElement;
let where = '';
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sessionStorage.clear();
  toasts.length = 0;
  editable = true;
  core.reset();
  list();
  core.handle['decisions:create'] = ({ what, why, replaces }) => {
    const id = `n${now().length}`;
    const made = decision(id, what as string, { why: why as string });
    list(made, ...now().map((d) => (d.id === replaces ? { ...d, stands: false, replacedBy: { id: made.id, what: made.what, path: made.path } } : d)));
    return id;
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
function Where() {
  const { pathname, search } = useLocation();
  where = pathname + search;
  return null;
}
const open = (at = '/w/w1/p/p1/decided') =>
  act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [at] },
        createElement(Where),
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/w/:workspaceId/p/:projectId/decided', element: createElement(Decided) }),
          createElement(Route, { path: '/w/:workspaceId/decided', element: createElement(Decided) }),
          createElement(Route, { path: '*', element: null }),
        ),
      ),
    ),
  );
const rows = () => [...host.querySelectorAll<HTMLElement>('li.fact')];
const said = (at: number) => rows()[at].querySelector('.fact-said')!.textContent!.replace(/\s+/g, ' ').trim();
const field = (name: string, within: ParentNode = host) =>
  [...within.querySelectorAll<HTMLTextAreaElement>('textarea')].find((t) => (t.getAttribute('aria-label') ?? t.closest('label')?.textContent) === name)!;
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name);
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((i) => i.textContent?.includes(name));
const press = async (el: HTMLElement | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => el!.click());
};
const type = (el: HTMLTextAreaElement, text: string) =>
  act(async () => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const key = (el: HTMLElement, name: string) => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));

test('one is written with the keyboard alone, and a reason is asked for in words', async () => {
  await open();
  expect(host.textContent).toContain('Nothing decided yet.');
  await type(field('What was decided'), 'Tickets are free');
  await key(field('What was decided'), 'Enter');
  expect(document.activeElement).toBe(field('Why'));
  await key(field('Why'), 'Enter');
  expect(core.calls).toEqual([]);
  expect(host.querySelector('[role=alert]')?.textContent).toBe('Say why in a few words, so nobody has to ask again.');
  await type(field('Why'), 'The hall is free');
  await key(field('Why'), 'Enter');
  expect(core.made('decisions:create')).toEqual([{ workspaceId: 'w1', projectId: 'p1', what: 'Tickets are free', why: 'The hall is free', decidedBy: 'Rohan', replaces: undefined }]);
  expect(said(0)).toBe('You, just now. The hall is free');
  // Ready for the next one.
  expect(field('What was decided').value).toBe('');
  expect(document.activeElement).toBe(field('What was decided'));
});

test('a changed one stays, struck through, with what replaced it', async () => {
  list(decision('d1', 'Tickets cost four pounds'), decision('d2', 'Doors open at six'));
  await open();
  await press(button('Change', rows()[0]));
  expect(rows()[0].dataset.struck).toBe('now');
  await type(field('What was decided', rows()[0]), 'Tickets are free');
  await type(field('Why', rows()[0]), 'The hall is free');
  await press(button('Save the change'));
  expect(core.made('decisions:create')[0]).toMatchObject({ what: 'Tickets are free', replaces: 'd1' });
  expect(rows().map((r) => [r.querySelector('.fact-text')!.textContent, r.dataset.struck])).toEqual([['Tickets are free', undefined], ['Tickets cost four pounds', ''], ['Doors open at six', undefined]]); // prettier-ignore
  expect(said(1)).toBe('You, just now. Changed just now: Tickets are free');
  expect(button('Change', rows()[1])).toBeUndefined();
});

test('leaving the change alone leaves the decision standing, and the keyboard where it was', async () => {
  list(decision('d1', 'Tickets cost four pounds'));
  await open();
  await press(button('Change', rows()[0]));
  await type(field('What was decided', rows()[0]), 'Tickets');
  await key(field('What was decided', rows()[0]), 'Escape');
  expect(rows()[0].dataset.struck).toBeUndefined();
  expect(rows()[0].contains(document.activeElement)).toBe(true);
  expect(core.calls).toEqual([]);
});

test('what was being written is still there after a reload, and when the core refuses it', async () => {
  list(decision('d1', 'Tickets cost four pounds'));
  await open();
  await press(button('Change', rows()[0]));
  await type(field('What was decided', rows()[0]), 'Tickets are free');
  await act(async () => root.unmount());
  root = createRoot(host);
  await open();
  expect(field('What was decided', rows()[0]).value).toBe('Tickets are free');
  core.fail = 'The network is away';
  await type(field('Why', rows()[0]), 'The hall is free');
  await press(button('Save the change'));
  expect(rows()[0].querySelector('[role=alert]')?.textContent).toMatch(/^Not saved\./);
  expect(field('Why', rows()[0]).value).toBe('The hall is free');
});

test('while it is being saved its words cannot be changed, so none can go with it', async () => {
  await open();
  await type(field('What was decided'), 'Tickets are free');
  await type(field('Why'), 'The hall is free');
  let go = () => {};
  core.hold = new Promise((done) => (go = done));
  await key(field('Why'), 'Enter');
  expect(['What was decided', 'Why'].map((name) => field(name).readOnly)).toEqual([true, true]);
  await act(async () => {
    core.fail = 'The network is away';
    go();
  });
  expect(['What was decided', 'Why'].map((name) => [field(name).value, field(name).readOnly])).toEqual([['Tickets are free', false], ['The hall is free', false]]);
});

test('correcting the words sends only what changed, and leaves a long reason to its own page', async () => {
  list(decision('d1', 'Tickets cost for pounds'), decision('d2', 'Doors open at six', { why: 'One\n\nTwo', cut: true }));
  await open();
  const edit = async (at: number) => {
    await press(button(`More for ${now()[at].what}`));
    await press(item('Correct the words'));
  };
  await edit(0);
  await type(field('What was decided', rows()[0]), 'Tickets cost four pounds');
  await press(button('Save', rows()[0]));
  expect(core.made('decisions:update')).toEqual([{ id: 'd1', what: 'Tickets cost four pounds' }]);
  await edit(1);
  expect(field('Why', rows()[1])).toBeUndefined();
  expect(rows()[1].textContent).toContain('Change it on its page.');
});

test('one is archived with a way back, and a changed one can stand again', async () => {
  list(decision('d1', 'Tickets are free'), decision('d0', 'Tickets cost four pounds', { stands: false, replacedBy: { id: 'd1' as never, what: 'Tickets are free', path: '/x' } }));
  await open();
  await press(button('More for Tickets are free'));
  expect(item('It still stands')).toBeUndefined();
  await press(item('Archive'));
  expect(core.made('decisions:remove')).toEqual([{ id: 'd1' }]);
  expect(toasts[0].said).toBe('Decision archived');
  await act(async () => toasts[0].undo!());
  expect(core.made('docs:update')).toEqual([{ docId: 'd1', archived: false }]);
  await press(button('More for Tickets cost four pounds'));
  await press(item('It still stands'));
  expect(core.made('decisions:replace')).toEqual([{ id: 'd0', by: null }]);
});

test('says which AI noted it and where it was decided', async () => {
  list(
    decision('d1', 'One', { decidedBy: 'Priya', savedBy: 'claude-code@rog via Rohan', source: { kind: 'conversation', title: 'Planning' } }),
    decision('d2', 'Two', { source: { kind: 'issue', id: 'i1', title: 'WEB-9 Tickets', path: '/w/w1/p/p1/issues/i1' } }),
  );
  await open();
  expect(said(0)).toBe('Priya, just now. It is cheaperClaude Code noted it in “Planning”');
  expect(rows()[1].querySelector('a')?.getAttribute('href')).toBe('/w/w1/p/p1/issues/i1');
});

test('somebody who may only read sees no way to change one', async () => {
  editable = false;
  list(decision('d1', 'Tickets are free'));
  await open();
  expect(field('What was decided')).toBeUndefined();
  expect(button('Change')).toBeUndefined();
  await press(button('More for Tickets are free'));
  expect([...document.querySelectorAll('[role=menuitem]')].map((i) => i.textContent)).toEqual(['Open its page']);
});

test('a workspace that syncs says that it cannot take one, before anybody writes it', async () => {
  core.answers['decisions:list'] = { decisions: [decision('d1', 'Tickets are free')], more: false, syncs: true };
  await open();
  expect(host.textContent).toContain('Decisions cannot be written in one of those yet.');
  expect(field('What was decided')).toBeUndefined();
  expect(button('Change')).toBeUndefined();
});

test('the New menu lands in the empty line, and saving one tidies the address', async () => {
  await open('/w/w1/decided?new=1');
  expect(document.activeElement).toBe(field('What was decided'));
  await type(field('What was decided'), 'We write dates with the day first');
  await type(field('Why'), 'Half the staff read 04/05 as April');
  await press(button('Save'));
  expect(core.made('decisions:create')[0]).toMatchObject({ projectId: undefined });
  expect(where).toBe('/w/w1/decided');
});
