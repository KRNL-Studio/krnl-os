// @vitest-environment happy-dom
// On a Mac the page of a window nobody has seen for a while ends, and gives back the 150 to 250 MB it held. These pin when it may
// not, as something would be lost with it, and that it comes back as it was.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const remote = vi.hoisted(() => ({ on: false }));
vi.mock('../src/homes/active', () => ({ activeHomeIsRemote: () => remote.on }));

const MINUTE = 60_000;
const invoke = vi.fn(async (command: string): Promise<unknown> => command === 'window_sleep');
const bridge = { invoke } as never;
const reload = vi.fn();
let hidden = false;
/** A page's listeners go with it. Here the next test has the same document. */
type Options = boolean | AddEventListenerOptions;
type Listen = (type: string, fn: EventListenerOrEventListenerObject, options?: Options) => void;
const heard: (() => void)[] = [];

const load = async () => {
  vi.resetModules();
  return {
    ...(await import('../src/shell/sleep')),
    ...(await import('../src/lib/awake')),
    ...(await import('../src/lib/overSleep')),
  };
};
const look = (away: boolean) => {
  hidden = away;
  document.dispatchEvent(new Event('visibilitychange'));
};
const asked = (command: string) => invoke.mock.calls.filter(([c]) => c === command).length;
const page = (html: string) => (document.body.innerHTML = `<div id="root">${html}</div>`);

beforeEach(() => {
  vi.useFakeTimers({
    now: Date.UTC(2026, 11, 25),
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'requestAnimationFrame', 'performance'],
  });
  hidden = false;
  remote.on = false;
  invoke.mockClear();
  reload.mockClear();
  sessionStorage.clear();
  history.replaceState(null, '', '/w/w1/today');
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(location, 'reload').mockImplementation(reload);
  page('<main class="page"><h1>Today</h1></main>');
  for (const at of [document, window]) {
    const listen = at.addEventListener.bind(at) as Listen;
    vi.spyOn(at, 'addEventListener').mockImplementation(
      (type: string, fn: EventListenerOrEventListenerObject, options?: Options) => {
        heard.push(() => at.removeEventListener(type, fn, options));
        listen(type, fn, options);
      },
    );
  }
});

afterEach(() => {
  for (const stop of heard.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('a page nobody has seen for half an hour writes down where it was, says goodbye and sleeps', async () => {
  const { watchSleep } = await load();
  const goodbye = vi.fn();
  window.addEventListener('pagehide', goodbye);
  watchSleep(bridge);
  look(true);
  await vi.advanceTimersByTimeAsync(29 * MINUTE);
  expect(invoke).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(invoke.mock.calls.map(([c]) => c)).toEqual(['window_sleep', 'window_slept']);
  expect(goodbye).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem('krnl.asleep')!)).toMatchObject({ at: '/w/w1/today', places: [] });
  // The app answered, so the window was seen after all. The page has said goodbye and starts again.
  expect(reload).toHaveBeenCalledTimes(1);
  window.removeEventListener('pagehide', goodbye);
});

test('a window that is seen in time, or that the app says no for, keeps its page', async () => {
  const { watchSleep } = await load();
  watchSleep(bridge);
  look(true);
  await vi.advanceTimersByTimeAsync(29 * MINUTE);
  look(false);
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce(false);
  look(true);
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(asked('window_sleep')).toBe(1);
  expect(asked('window_slept')).toBe(0);
  expect(reload).not.toHaveBeenCalled();
});

test('while the Mac is short of memory a hidden page sleeps within a minute, and one on the screen does not', async () => {
  const { watchSleep } = await load();
  const short = () => window.dispatchEvent(new Event('krnl:memory-short'));
  watchSleep(bridge);
  short();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  look(true);
  await vi.advanceTimersByTimeAsync(MINUTE / 2);
  short();
  await vi.advanceTimersByTimeAsync(MINUTE / 4);
  expect(invoke).not.toHaveBeenCalled();
  // What keeps a page awake does so now as well, and it is asked again later.
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  document.body.append(dialog);
  await vi.advanceTimersByTimeAsync(MINUTE / 4);
  expect(invoke).not.toHaveBeenCalled();
  dialog.remove();
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(asked('window_slept')).toBe(1);
});

test('the next time a window is hidden it has its half hour again', async () => {
  const { watchSleep } = await load();
  watchSleep(bridge);
  look(true);
  window.dispatchEvent(new Event('krnl:memory-short'));
  look(false);
  look(true);
  await vi.advanceTimersByTimeAsync(29 * MINUTE);
  expect(invoke).not.toHaveBeenCalled();
});

test.each([
  ['an open dialog', '<div role="dialog" data-open></div>'],
  ['a panel beside the page', '<div role="dialog" data-modeless data-open></div>'],
  ['a question', '<div role="alertdialog"></div>'],
  ['an open menu', '<div role="menu"></div>'],
  ['things that are ticked', '<div class="selection-bar"></div>'],
  ['a notice with an undo', '<div data-sonner-toast></div>'],
  ['a page in the page', '<iframe title="A canvas" srcdoc=""></iframe>'],
  ['a page that is still coming', '<div data-slot="skeleton"></div>'],
])('%s keeps the page awake', async (_, html) => {
  const { maySleep } = await load();
  hidden = true;
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(maySleep()).toBe(true);
  document.querySelector('main')!.insertAdjacentHTML('beforeend', html);
  expect(maySleep()).toBe(false);
});

test('words the page does not write down by itself keep it awake, and words it does write down do not', async () => {
  page(
    '<main><input type="checkbox" value="on"><input class="a"><label data-kept><textarea class="b"></textarea></label></main>',
  );
  const { hearWriting, maySleep, watchSleep } = await load();
  hearWriting();
  hidden = true;
  const write = (at: string, text: string) => {
    const field = document.querySelector<HTMLInputElement>(at)!;
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  write('.b', 'Half a message');
  expect(maySleep()).toBe(true);
  // The watching begins once the page has settled, and somebody may be writing by then.
  write('.a', 'Half a name');
  watchSleep(bridge);
  expect(maySleep()).toBe(false);
  write('.a', '');
  expect(maySleep()).toBe(true);
});

test('a page that starts with an issue open sleeps, as its title is not what somebody has just written', async () => {
  page('<main><textarea data-title>Check the door</textarea></main>');
  const { hearWriting, maySleep, watchSleep } = await load();
  hearWriting();
  watchSleep(bridge);
  hidden = true;
  expect(maySleep()).toBe(true);
});

test('work keeps the page awake until a minute after its end, and so does what only its memory has', async () => {
  const { maySleep, awakeFor, holder } = await load();
  hidden = true;
  let sent = (_: string) => {};
  const upload = awakeFor(new Promise<string>((done) => (sent = done)));
  await vi.advanceTimersByTimeAsync(60 * MINUTE);
  expect(maySleep()).toBe(false);
  sent('there');
  expect(await upload).toBe('there');
  expect(maySleep()).toBe(false);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(maySleep()).toBe(true);
  const stay = holder();
  stay(true);
  stay(true);
  expect(maySleep()).toBe(false);
  stay(false);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(maySleep()).toBe(true);
});

test('work that fails lets go as well', async () => {
  const { awakeFor, working } = await load();
  await expect(awakeFor(Promise.reject(new Error('No answer')))).rejects.toThrow('No answer');
  expect(working()).toBe(false);
});

test('only pages that come back whole sleep, and only those this Mac serves', async () => {
  const { maySleep } = await load();
  hidden = true;
  const at = (path: string) => {
    history.replaceState(null, '', path);
    return maySleep();
  };
  for (const path of [
    '/w/w1/inbox',
    '/w/w1/chat/c1',
    '/w/w1/docs/d1',
    '/w/w1/p/p1',
    '/w/w1/p/p1/issues/i1',
    '/w/w1/projects',
  ])
    expect(at(path), path).toBe(true);
  for (const path of [
    '/',
    '/signin',
    '/w/w1/boards/b1',
    '/w/w1/databases/d1',
    '/w/w1/settings/general',
    '/w/w1/p/p1/boards',
    '/w/w1/apps/a1',
  ])
    expect(at(path), path).toBe(false);
  expect(at('/w/w1/today')).toBe(true);
  remote.on = true;
  expect(maySleep()).toBe(false);
});

test('what the address does not say is there again, once, and only on the same page', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const show = async () => {
    const sleeping = await load();
    let set = (_: string) => {};
    const View = () => {
      const [view, change] = sleeping.useOverSleep('inbox.view', 'all');
      set = change;
      return view;
    };
    const open = async () => {
      const root = createRoot(host);
      await act(async () => root.render(createElement(View)));
      return () => act(async () => root.unmount());
    };
    return { ...sleeping, open, set: (v: string) => act(async () => set(v)) };
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const before = await show();
  let close = await before.open();
  await before.set('done');
  before.writeDown({ places: [], print: false, words: 0 });
  await close();

  const after = await show();
  close = await after.open();
  expect(host.textContent).toBe('done');
  after.awake();
  await close();
  close = await after.open();
  expect(host.textContent).toBe('all');
  await close();

  before.writeDown({ places: [], print: false, words: 0 });
  history.replaceState(null, '', '/w/w1/inbox');
  expect((await load()).slept()).toBeNull();
  vi.unstubAllGlobals();
});

test('a page comes back to what was being read and written, and then tells the app once', async () => {
  // The layout happy-dom does not have: ten rows of 100 in a box of 300.
  const rows = (names: string[]) => names.map((name) => `<li data-row="${name}"></li>`).join('');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const list = this.parentElement!;
    const top = this.dataset.row ? [...list.children].indexOf(this) * 100 - list.scrollTop : 0;
    return { top, height: 100 } as DOMRect;
  });
  const names = 'abcdefghij'.split('');
  const html = (list: string[]) =>
    `<main><ul class="feed" style="overflow:auto">${rows(list)}</ul><textarea data-kept class="box">Half a message</textarea></main>`;
  page(html(names));
  const before = await load();
  document.querySelector('ul')!.scrollTop = 250;
  const box = document.querySelector('textarea')!;
  box.focus();
  box.setSelectionRange(4, 6);
  before.writeDown(before.standing());

  // It starts again empty, and by then two rows have come in at the top.
  page('');
  const { watchSleep } = await load();
  watchSleep(bridge);
  await vi.advanceTimersByTimeAsync(200);
  page('<main aria-busy="true">Issues</main>');
  await vi.advanceTimersByTimeAsync(200);
  expect(asked('window_woken')).toBe(0);
  page(`<h1 tabindex="-1">Launch</h1>${html(['y', 'z', ...names])}`);
  // As every page that opens does, for those who listen to it.
  document.querySelector('h1')!.focus();
  await vi.advanceTimersByTimeAsync(200);
  expect(document.querySelector('ul')!.scrollTop).toBe(450);
  const again = document.querySelector('textarea')!;
  expect(document.activeElement).toBe(again);
  expect([again.selectionStart, again.selectionEnd]).toEqual([4, 6]);
  expect(asked('window_woken')).toBe(1);
  expect(sessionStorage.getItem('krnl.asleep')).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(asked('window_woken')).toBe(1);
});

test('a page that was started again out of sight, and sleeps before anybody comes, still knows where it was', async () => {
  page('<main>Issues<ul class="feed"></ul></main>');
  const before = await load();
  document.querySelector('ul')!.scrollTop = 250;
  before.writeDown(before.standing());
  page('<main>Issues<ul class="feed"></ul></main>');
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  hidden = true;
  (await load()).watchSleep(bridge);
  document.querySelector('ul')!.scrollTop = 0;
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(asked('window_slept')).toBe(1);
  expect(JSON.parse(sessionStorage.getItem('krnl.asleep')!).places).toMatchObject([{ top: 250 }]);
});

test('a page that has only its first words is not back yet, and one that has fewer than it had is, once it stands still', async () => {
  const words = '<main><p>Friday 25 December</p><h1>It is all yours.</h1></main>';
  for (const [comes, wait] of [
    [words, 100],
    ['<main><p>Friday 25 December</p><h1>Hi.</h1></main>', 1000],
  ] as const) {
    page(words);
    const before = await load();
    before.writeDown(before.standing());
    invoke.mockClear();
    page('');
    const after = await load();
    const told = vi.fn();
    after.onAwake(told);
    after.watchSleep(bridge);
    page('<main><p>Friday 25 December</p></main>');
    await vi.advanceTimersByTimeAsync(300);
    expect(asked('window_woken')).toBe(0);
    expect(after.slept()).not.toBeNull();
    page(comes);
    await vi.advanceTimersByTimeAsync(wait);
    expect(asked('window_woken')).toBe(1);
    expect(after.slept()).toBeNull();
    expect(told).toHaveBeenCalledOnce();
  }
});

test('what was clicked has the keys again without a ring, and what was reached with the keys has its ring', async () => {
  const matches = HTMLElement.prototype.matches;
  const html = '<main>Issues<button class="tab">Issues</button></main>';
  for (const ring of [false, true]) {
    let shows = ring;
    vi.spyOn(HTMLElement.prototype, 'matches').mockImplementation(function (this: HTMLElement, selector: string) {
      return selector === ':focus-visible' ? shows : matches.call(this, selector);
    });
    page(html);
    const before = await load();
    before.watchSleep(bridge);
    document.querySelector('button')!.focus();
    // Nothing on a hidden page shows that it has the keys.
    shows = false;
    before.writeDown(before.standing());
    page(html);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    const after = await load();
    after.watchSleep(bridge);
    await vi.advanceTimersByTimeAsync(200);
    expect(document.activeElement).toBe(document.querySelector('button'));
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true, focusVisible: ring });
    // And the same once more, had the window not been looked at meanwhile.
    expect(after.standing().focus?.ring).toBe(ring);
    vi.restoreAllMocks();
  }
});

test('whoever touches the page first has it, and it is not moved again', async () => {
  page('<main><ul class="feed"></ul></main>');
  const before = await load();
  document.querySelector('ul')!.scrollTop = 250;
  before.writeDown(before.standing());
  page('<main aria-busy="true"><ul class="feed"></ul></main>');
  (await load()).watchSleep(bridge);
  window.dispatchEvent(new Event('wheel'));
  expect(asked('window_woken')).toBe(1);
  document.querySelector('ul')!.scrollTop = 0;
  document.querySelector('main')!.removeAttribute('aria-busy');
  await vi.advanceTimersByTimeAsync(5000);
  expect(document.querySelector('ul')!.scrollTop).toBe(0);
  expect(asked('window_woken')).toBe(1);
});

test('what somebody saves, runs, uploads or asks of the app holds the page, and what the page only reads does not', async () => {
  const answers: (() => void)[] = [];
  const said = () =>
    new Promise<Response>((done) =>
      answers.push(() => done(Response.json({ results: [{ status: 'success', value: 1 }] }))),
    );
  const { working } = await load();
  const { ConvexReactClient } = await import('../src/backend/client');
  const { nativeBridge } = await import('../src/homes/native');
  const transport = { homeId: 'local', remote: false, origin: '', realtime: () => null, fetch: said };
  const client = new ConvexReactClient('', { transport } as never);
  const native = { invoke: () => new Promise<void>((done) => answers.push(done)) };
  Object.assign(window, { __KRNL_LOCAL__: { windowLabel: 'main-0' }, __TAURI_INTERNALS__: native });
  const app = nativeBridge()!;

  const holds = async (work: () => Promise<unknown>) => {
    const done = work();
    await vi.advanceTimersByTimeAsync(10);
    const held = working();
    for (const answer of answers.splice(0)) answer();
    await done;
    await vi.advanceTimersByTimeAsync(10);
    expect(working()).toBe(false);
    return held;
  };
  expect(await holds(() => client.mutation('issues:create' as never, {} as never))).toBe(true);
  expect(await holds(() => client.action('knowledge:exportPage' as never, {} as never))).toBe(true);
  expect(await holds(() => client.fetch('/api/upload'))).toBe(true);
  expect(await holds(() => app.invoke('save_page_file_write'))).toBe(true);
  expect(await holds(() => client.query('issues:list' as never, {} as never))).toBe(false);
  expect(await holds(() => app.invoke('remote_home_socket_next'))).toBe(false);
  expect(await holds(() => app.invoke('window_sleep'))).toBe(false);

  await client.close();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
});
