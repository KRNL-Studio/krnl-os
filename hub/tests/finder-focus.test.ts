// @vitest-environment happy-dom
// Where the keys go once Find has closed (src/components/ui/finder.tsx).
import { act, createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle } from '../src/components/ui/dialog';
import { Finder, FinderDialog } from '../src/components/ui/finder';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
/** How long Find takes to fade. Its window is there until this is called. */
let faded: () => void;

/** A page with a message box, Find, and a window that a row in Find opens. */
function Page() {
  const [find, setFind] = useState(false);
  const [about, setAbout] = useState(false);
  const row = { id: 'about', label: 'About', icon: null, run: () => setAbout(true) };
  return h(
    'main',
    null,
    h('textarea', { onKeyDown: (e: { key: string }) => e.key === 'k' && setFind(true) }),
    h(FinderDialog, { open: find, onOpenChange: setFind, title: 'Find', children: h(Finder, { value: '', onValueChange: () => {}, placeholder: 'Find', rows: [row], close: () => setFind(false) }) }),
    h(Dialog, { open: about, onOpenChange: setAbout }, h(DialogContent, null, h(DialogTitle, null, 'About this app'))),
  );
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const fade = new Promise<void>((done) => (faded = done));
  Element.prototype.getAnimations = function () {
    return this.matches('.finder') ? [{ finished: fade, pending: false, playState: 'running' } as unknown as Animation] : [];
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(h(Page)));
  box().focus();
  await press('k');
  await vi.waitFor(() => expect(document.activeElement).toBe(field()));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

const box = () => document.querySelector('textarea')!;
const field = () => document.querySelector<HTMLElement>('.finder input');
const about = () => [...document.querySelectorAll('[role="dialog"]')].find((d) => d.textContent?.includes('About this app'));
const press = (key: string) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
const gone = () =>
  vi.waitFor(async () => {
    await act(async () => faded());
    expect(document.querySelector('.finder')).toBeNull();
  });

// Found by the review of "Check for updates": the window was open, the message box behind it had the keys, and Enter sent what was in it.
test('a window that a row opens keeps the keys when Find has gone', async () => {
  await press('Enter');
  await vi.waitFor(() => expect(about()?.contains(document.activeElement)).toBe(true));
  expect(document.querySelector('.finder')).not.toBeNull();
  await gone();
  expect(about()?.contains(document.activeElement)).toBe(true);
});

test('Escape in Find gives the keys back to where they were', async () => {
  await press('Escape');
  await gone();
  expect(document.activeElement).toBe(box());
});
