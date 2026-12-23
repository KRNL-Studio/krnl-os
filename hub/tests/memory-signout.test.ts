// @vitest-environment happy-dom
/* Signing out on purpose forgets what was being written in About me and in the decisions (src/memory/kept.ts), and nothing that was
   still on its way at that moment is written down again. */
import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/export/staging', () => ({ forgetExports: vi.fn(async () => {}) }));

const PREFIX = 'atlas.unsaved.memory.';
const left = () => Object.keys(sessionStorage);
let kept: typeof import('../src/memory/kept');
let forgetPerson: () => Promise<void>;
beforeEach(async () => {
  sessionStorage.clear();
  localStorage.clear();
  vi.resetModules();
  kept = await import('../src/memory/kept');
  ({ forgetPerson } = await import('../src/auth/forget'));
});

test('half-written lines, refused ones and decisions all go, and nothing else does', async () => {
  sessionStorage.setItem('other', 'stays');
  kept.unsaved('about.u1.x').set('In Leeds');
  kept.unsaved('about.u1+').set('Half a thou');
  kept.unsaved('about.u1+refused').set('One', 'no');
  kept.keep('me1.p1', '{"what":"Tickets are free"}');
  expect(left()).toHaveLength(5);
  await forgetPerson();
  expect(left()).toEqual(['other']);
});

test('an answer that comes back afterwards writes nothing down, and nobody finds the words again', async () => {
  const line = kept.unsaved('about.u1.x');
  line.set('In Leeds');
  let refuse = (_: Error) => {};
  const save = line.during(new Promise((_, no) => (refuse = no))).catch(() => line.set(line.now.text, 'The network is away'));
  expect(kept.unsaved('about.u1.x')).toBe(line);
  await forgetPerson();
  expect(kept.unsaved('about.u1.x').now.text).toBeNull();
  refuse(new Error('no'));
  await save;
  line.move('about.u1.y');
  // Nor does a form that is still on the page.
  kept.keep('me1.p1', '{"what":"Tickets"}');
  expect(left()).toEqual([]);
});

test('a tab beside this one forgets its own too', async () => {
  // Every tab has its own copy, so the one that signs out tells the others by a time, and by nothing typed.
  await forgetPerson();
  const [told] = Object.keys(localStorage).filter((key) => /memory/i.test(key));
  expect(localStorage.getItem(told)).toMatch(/^\d+$/);
  vi.resetModules();
  const beside = await import('../src/memory/kept');
  beside.unsaved('about.u1.x').set('In Leeds');
  window.dispatchEvent(new StorageEvent('storage', { key: 'something else' }));
  expect(left()).toEqual([`${PREFIX}about.u1.x`]);
  window.dispatchEvent(new StorageEvent('storage', { key: told }));
  expect(left()).toEqual([]);
});
