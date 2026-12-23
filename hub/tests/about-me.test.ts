// @vitest-environment happy-dom
/* About me as a person uses it: every line is a field, what is typed is never lost, and the page always says who can read it. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AboutChange, AboutLine, AboutMe as Page } from '../shared/api';
import { core } from './helpers/fakeCore';

vi.mock('../src/backend/react', async () => (await import('./helpers/fakeCore')).fakeReact);
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
const who = vi.hoisted(() => ({ userId: 'u1' }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1', name: 'Studio' }, me: { _id: 'me', name: 'Rohan', ...who } }) }));
vi.mock('../src/shell/Regions', () => ({ IndexBack: () => null }));
const toasts: { said: string; undo?: () => void }[] = [];
vi.mock('sonner', () => {
  const toast = (said: string, more?: { action?: { onClick: () => void } }) => void toasts.push({ said, undo: more?.action?.onClick });
  return { toast: Object.assign(toast, { error: toast, success: toast }) };
});
const { confirmAction } = vi.hoisted(() => ({ confirmAction: vi.fn(async () => true) }));
vi.mock('../src/lib/confirm', () => ({ confirmAction }));

const { AboutMe } = await import('../src/memory/AboutMe');
const { AboutOf } = await import('../src/memory/AboutOf');

const DAY = 86_400_000;
const daysAgo = (n: number) => Date.now() - n * DAY;
const line = (id: string, text: string, age = 0, by = 'Rohan'): AboutLine => ({ id, text, old: age > 180, writtenBy: by, writtenAt: daysAgo(age), confirmedBy: by, confirmedAt: daysAgo(age) });
const page = (more: Partial<Page> = {}): Page => ({ lines: [], used: 0, limit: 6000, lineLimit: 500, mode: 'write', sharedWith: [], waiting: [], ...more });
const now = () => core.answers['aboutMe:get'] as Page;
const setLines = (lines: AboutLine[]) => core.set('aboutMe:get', { ...now(), lines });

let root: Root;
let host: HTMLDivElement;
let made = 0;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sessionStorage.clear();
  who.userId = 'u1';
  toasts.length = 0;
  confirmAction.mockClear();
  core.reset();
  core.answers = { 'aboutMe:get': page(), 'aboutMe:shared': [], 'workspaces:mine': [{ _id: 'w1', name: 'Studio' }, { _id: 'w2', name: 'Home' }] };
  // The core gives a line a new id each time its words change.
  core.handle['aboutMe:change'] = ({ change, line: id, text }) => {
    const lines = now().lines.filter((l) => !l.id.startsWith('new-'));
    if ((change === 'replace' || change === 'confirm') && !lines.some((l) => l.id === id)) throw new Error('No such line');
    if (change === 'remove') return setLines(lines.filter((l) => l.id !== id)), { line: null };
    if (change === 'confirm') return setLines(lines.map((l) => (l.id !== id ? l : { ...l, confirmedAt: Date.now(), confirmedBy: 'Rohan' }))), { line: id };
    const now_ = line(`${change === 'add' ? 'a' : 'b'}${++made}`, text as string);
    setLines(change === 'add' ? [...lines, now_] : lines.map((l) => (l.id !== id ? l : now_)));
    return { line: now_.id };
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const open = (at = '/w/w1/about') =>
  act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [at] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/w/:workspaceId/about', element: createElement(AboutMe) }),
          createElement(Route, { path: '/w/:workspaceId/about/:memberId', element: createElement(AboutOf) }),
          createElement(Route, { path: '*', element: null }),
        ),
      ),
    ),
  );
const fields = () => [...host.querySelectorAll<HTMLTextAreaElement>('li.fact textarea')];
const words = () => fields().map((f) => f.value);
const said = (at: number) => host.querySelectorAll('li.fact')[at].querySelector('.fact-said')?.textContent?.trim();
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name);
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
const leave = (el: HTMLElement) => act(async () => el.blur());
const close = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
};
/** The core takes its time: the writes wait until `answer` is called, which refuses them when it is given a reason. */
const slow = () => {
  let go = () => {};
  core.hold = new Promise((done) => (go = done));
  return (refused?: string) =>
    act(async () => {
      core.fail = refused;
      core.hold = undefined;
      go();
    });
};

describe('writing', () => {
  test('an empty page is one line to write in, and Enter adds it and leaves the caret for the next', async () => {
    await open();
    expect(words()).toEqual(['']);
    await type(fields()[0], '  I work\n mornings ');
    await key(fields()[0], 'Enter');
    expect(core.made('aboutMe:change')).toEqual([{ change: 'add', text: 'I work mornings' }]);
    expect(words()).toEqual(['I work mornings', '']);
    expect(document.activeElement).toBe(fields()[1]);
  });

  test('a line is saved on leaving it, and its field is the same one afterwards', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London'), line('y', 'Vegetarian')] });
    await open();
    const field = fields()[0];
    await type(field, 'In Leeds');
    expect(core.made('aboutMe:change')).toEqual([]);
    await key(field, 'Enter');
    expect(core.made('aboutMe:change')).toEqual([{ change: 'replace', line: 'x', text: 'In Leeds' }]);
    expect(words()).toEqual(['In Leeds', 'Vegetarian', '']);
    expect(fields()[0]).toBe(field);
    expect(document.activeElement).toBe(fields()[1]);
  });

  test('Enter that accepts a word in an input method saves nothing', async () => {
    await open();
    await type(fields()[0], 'नमस्ते');
    await act(async () => void fields()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
    expect(core.calls).toEqual([]);
    expect(words()).toEqual(['नमस्ते']);
  });

  test('Escape puts a line back as it was', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    await open();
    await type(fields()[0], 'In L');
    await key(fields()[0], 'Escape');
    expect(words()).toEqual(['In London', '']);
    expect(core.calls).toEqual([]);
  });

  test('Escape lets go of a new line, and saves nothing', async () => {
    await open();
    await type(fields()[0], 'In Lo');
    await key(fields()[0], 'Escape');
    expect(words()).toEqual(['']);
    expect(document.activeElement).not.toBe(fields()[0]);
    expect(core.calls).toEqual([]);
    expect(sessionStorage.length).toBe(0);
  });

  test('a line that is emptied goes, with a way back', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    core.answers['aboutMe:history'] = { page: [{ id: 'h1', kind: 'remove', before: 'In London' }], isDone: true };
    await open();
    await type(fields()[0], '');
    await leave(fields()[0]);
    expect(core.made('aboutMe:change')).toEqual([{ change: 'remove', line: 'x' }]);
    expect(toasts.map((t) => t.said)).toEqual(['Line removed']);
    await act(async () => toasts[0].undo!());
    expect(core.made('aboutMe:undo')).toEqual([{ id: 'h1' }]);
  });
});

describe('nothing typed is lost', () => {
  test('when the core refuses, the words stay in the line, with a way to try again', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    await open();
    core.fail = 'The network is away';
    await type(fields()[0], 'In Leeds');
    await leave(fields()[0]);
    expect(words()[0]).toBe('In Leeds');
    expect(said(0)).toMatch(/^Not saved\. /);
    expect(fields()[0].getAttribute('aria-invalid')).toBe('true');
    core.fail = undefined;
    await press(button('Try again'));
    expect(now().lines[0].text).toBe('In Leeds');
    expect(said(0)).toBe('You wrote this just now');
  });

  test('a new line that is refused comes back to the field, unless something has been typed since', async () => {
    await open();
    core.fail = 'no';
    await type(fields()[0], 'One');
    await key(fields()[0], 'Enter');
    expect(words()).toEqual(['One']);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Not saved.');
  });

  test('a pasted list is a line for each thing in it, and what the core refuses stays in the field', async () => {
    await open();
    const { 'aboutMe:change': write } = core.handle;
    core.handle['aboutMe:change'] = (args) => {
      if (args.text === 'Too long') throw new Error('A line holds 500 characters');
      return write(args);
    };
    await type(fields()[0], 'I run a bakery');
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { getData: () => '- I work mornings\n- Too long\n- Keep answers short' } });
    await act(async () => void fields()[0].dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(true);
    expect(words()).toEqual(['I run a bakery', 'I work mornings', 'Keep answers short', 'Too long']);
    expect(said(3)).toContain('Not saved.');
  });
  test('a reload finds what was being written', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    core.fail = 'no';
    await open();
    await type(fields()[0], 'In Leeds');
    await type(fields()[1], 'Half a thou');
    await close();
    await open();
    expect(words()).toEqual(['In Leeds', 'Half a thou']);
  });

  test('a save that is refused after the page was left keeps the words for the way back', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    await open();
    const answer = slow();
    await type(fields()[0], 'In Leeds');
    await leave(fields()[0]);
    await close();
    expect(core.made('aboutMe:change')).toHaveLength(1);
    // Even a look at the page and away again, while the core has yet to answer.
    await open();
    await close();
    await answer('The network is away');
    expect(now().lines[0].text).toBe('In London');
    core.fail = undefined;
    await open();
    expect(words()).toEqual(['In Leeds', '']);
    expect(said(0)).toMatch(/^Not saved\. /);
    await press(button('Try again'));
    expect(now().lines.map((l) => l.text)).toEqual(['In Leeds']);
    expect(sessionStorage.length).toBe(0);
  });

  test('what is typed while an earlier save is on its way is saved after it, though the page was left', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    await open();
    const answer = slow();
    await type(fields()[0], 'In Leeds');
    await leave(fields()[0]);
    await type(fields()[0], 'In Leeds since May');
    await close();
    await answer();
    expect(now().lines.map((l) => l.text)).toEqual(['In Leeds since May']);
    expect(core.made('aboutMe:change')).toHaveLength(2);
    expect(sessionStorage.length).toBe(0);
  });

  test('and while the caret is still in the line, it stays there and is kept', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    await open();
    const answer = slow();
    const field = fields()[0];
    await type(field, 'In Leeds');
    await leave(field);
    await type(field, 'In Leeds since May');
    await answer();
    expect([fields()[0], document.activeElement, field.value]).toEqual([field, field, 'In Leeds since May']);
    expect(core.made('aboutMe:change')).toHaveLength(1);
    // A reload now finds it, though the line has another id since.
    core.fail = 'no';
    await close();
    core.fail = undefined;
    await open();
    expect(words()).toEqual(['In Leeds since May', '']);
  });

  test('a new line that is refused while the next one is typed is lost no more than the next one is', async () => {
    await open();
    const answer = slow();
    const field = fields()[0];
    await type(field, 'One');
    await key(field, 'Enter');
    const next = fields()[1];
    await type(next, 'Two and');
    next.setSelectionRange(3, 3);
    await answer('no');
    expect([next.value, next.selectionStart, document.activeElement]).toEqual(['Two and', 3, next]);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('“One” is not saved.');
    // Half a line more, and a reload: both are there.
    await type(next, 'Two and more');
    await close();
    await open();
    expect(words()).toEqual(['Two and more']);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('“One” is not saved.');
    core.fail = undefined;
    await press(button('Try again'));
    expect(now().lines.map((l) => l.text)).toEqual(['One', 'Two and more']);
    expect(sessionStorage.length).toBe(0);
  });

  test('a new line that is refused after the page was left and opened again is in the field', async () => {
    await open();
    const answer = slow();
    await type(fields()[0], 'One');
    await key(fields()[0], 'Enter');
    await close();
    await open();
    await answer('no');
    expect(words()).toEqual(['One']);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Not saved.');
  });

  test('words kept for a line that went while the page was closed are offered as a new one', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    core.fail = 'no';
    await open();
    await type(fields()[0], 'In Leeds');
    await close();
    core.fail = undefined;
    setLines([line('y', 'In York', 0, 'Claude via Rohan')]);
    await open();
    expect(words()).toEqual(['In York', 'In Leeds']);
  });

  test('the next person to sign in on this tab is shown none of it', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London')] });
    core.fail = 'no';
    await open();
    await type(fields()[0], 'In Leeds');
    await type(fields()[1], 'Half a thou');
    await close();
    core.fail = undefined;
    who.userId = 'u2';
    setLines([line('y', 'In York')]);
    await open();
    expect(words()).toEqual(['In York', '']);
    // And it is there still for the one who wrote it.
    await close();
    who.userId = 'u1';
    setLines([line('x', 'In London')]);
    await open();
    expect(words()).toEqual(['In Leeds', 'Half a thou']);
  });

  test('an AI that changes the line being written in does not take the caret or the words', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London'), line('y', 'Vegetarian')] });
    await open();
    const field = fields()[0];
    await type(field, 'In London, moving to Leeds');
    await act(async () => setLines([line('x2', 'In Leeds', 0, 'Claude via Rohan'), now().lines[1]]));
    expect(fields()[0]).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('In London, moving to Leeds');
    expect(said(0)).toBe('This line changed while you were writing in it, to “In Leeds”. Yours will take its place.');
    await leave(field);
    expect(core.made('aboutMe:change')).toEqual([{ change: 'replace', line: 'x2', text: 'In London, moving to Leeds' }]);
  });

  test('an AI that removes it leaves the row, and the words are saved as a new line', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London'), line('y', 'Vegetarian')] });
    await open();
    const field = fields()[0];
    await type(field, 'In London for now');
    await act(async () => setLines([now().lines[1]]));
    expect(document.activeElement).toBe(field);
    expect(said(0)).toContain('was removed while you were writing');
    await leave(field);
    expect(core.made('aboutMe:change')).toEqual([{ change: 'add', line: undefined, text: 'In London for now' }]);
    expect(words()).toEqual(['Vegetarian', 'In London for now', '']);
  });
});

describe('what fades', () => {
  test('an old line loses ink and says its age, until Still true is pressed', async () => {
    core.answers['aboutMe:get'] = page({ lines: [line('x', 'In London', 10), line('y', 'Prices in pounds', 200)] });
    await open();
    expect(fields().map((f) => f.hasAttribute('data-worn'))).toEqual([false, true, false]);
    expect(said(1)).toMatch(/Nobody has checked it for 6 months\.$/);
    expect(button('Still true', host.querySelectorAll('li.fact')[0])).toBeUndefined();
    await press(button('Still true', host.querySelectorAll('li.fact')[1]));
    expect(core.made('aboutMe:change')).toEqual([{ change: 'confirm', line: 'y' }]);
    expect(fields()[1].style.getPropertyValue('--pale')).toBe('0.00px');
    expect(said(1)).toMatch(/and you checked it just now$/);
    expect(button('Still true')).toBeUndefined();
  });
});

describe('who can read it, and what AIs may do', () => {
  test('the page says so at all times, and says nothing has changed until the core has it', async () => {
    await open();
    const sentence = () => host.querySelector('.memory-by')!.textContent;
    expect(sentence()).toBe('Only you and your AIs can read this. They can write here, and you can undo what they wrote.');
    await press(host.querySelector<HTMLElement>('.memory-by')!);
    core.handle['aboutMe:share'] = ({ workspaceId, shared }) => core.set('aboutMe:get', { ...now(), sharedWith: shared ? [workspaceId] : [] });
    let go = () => {};
    core.hold = new Promise((done) => (go = done));
    const toggles = () => [...host.querySelectorAll<HTMLElement>('[role=switch]')];
    expect(toggles().map((t) => t.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    await press(toggles()[1]);
    expect(sentence()).toContain('Only you and your AIs');
    await act(async () => go());
    expect(sentence()).toContain('You, your AIs and the members of Home can read this.');
    expect(toggles().map((t) => t.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  test('an AI that must ask first is answered on the page', async () => {
    const ask: AboutChange = { id: 'c1' as never, kind: 'replace', state: 'waiting', by: 'claude-code@rog via Rohan', at: Date.now(), canUndo: false, before: 'In London', after: 'In Leeds' };
    core.answers['aboutMe:get'] = page({ mode: 'suggest', lines: [line('x', 'In London')], waiting: [ask, { ...ask, id: 'c2' as never, kind: 'add', before: undefined, after: 'Likes tea' }] });
    await open();
    const asks = () => [...host.querySelectorAll('.memory-ask')];
    expect(asks().map((a) => a.querySelector('.fact-said')!.textContent)).toEqual(['Claude Code wants to change, just now', 'Claude Code wants to add, just now']);
    expect(asks()[0].querySelector('del')?.textContent).toBe('In London');
    await press(button('Approve', asks()[0]));
    await press(button('No', asks()[0]));
    expect(core.made('aboutMe:decide')).toEqual([{ id: 'c1', approve: true }, { id: 'c2', approve: false }]);
    expect(asks()).toEqual([]);
  });
});

describe('what changed', () => {
  test('lists who did what, undoes one, and asks before it is cleared for good', async () => {
    const change = (id: string, more: Partial<AboutChange>): AboutChange => ({ id: id as never, kind: 'add', state: 'done', by: 'Rohan', at: Date.now(), canUndo: true, ...more });
    core.answers['aboutMe:history'] = { page: [change('c1', { kind: 'replace', by: 'codex@rog via Rohan', before: 'In London', after: 'In Leeds' }), change('c2', { state: 'declined', by: 'Claude via Rohan', canUndo: false, after: 'Likes tea' })], isDone: false };
    await open();
    await press(button('What changed'));
    const rows = () => [...document.querySelectorAll('.memory-past > li')];
    expect(rows().map((r) => r.querySelector('.fact-said')!.textContent)).toEqual(['Codex changed this just now', 'You said no to Claude, who suggested this just now']);
    expect(button('Undo', rows()[1])).toBeUndefined();
    await press(button('Undo', rows()[0]));
    expect(core.made('aboutMe:undo')).toEqual([{ id: 'c1' }]);
    await press(button('Show older'));
    expect(core.made('more')).toEqual([{ n: 50 }]);
    confirmAction.mockResolvedValueOnce(false);
    await press(button('Clear history'));
    expect(core.made('aboutMe:clearHistory')).toEqual([]);
    await press(button('Clear history'));
    expect(core.made('aboutMe:clearHistory')).toHaveLength(1);
  });
});

describe('a teammate’s page', () => {
  test('is listed when it is shared, and only read', async () => {
    core.answers['aboutMe:shared'] = [{ memberId: 'm2', name: 'Priya' }];
    await open();
    expect(host.querySelector('.memory-others a')?.getAttribute('href')).toBe('/w/w1/about/m2');
    core.answers['aboutMe:ofMember'] = { name: 'Priya', lines: [{ text: 'Likes maps', confirmedAt: daysAgo(100) }] };
    await act(async () => root.unmount());
    root = createRoot(host);
    await open('/w/w1/about/m2');
    expect(host.querySelector('h1')?.textContent).toBe('About Priya.');
    expect(fields()).toEqual([]);
    expect(host.querySelector('.fact-text')?.textContent).toBe('Likes maps');
    expect(said(0)).toBe('Nobody has checked it for 3 months.');
  });

  test('says so when it is not shared any more', async () => {
    core.answers['aboutMe:ofMember'] = null;
    await open('/w/w1/about/m2');
    expect(host.textContent).toContain('Nobody shares this page with you');
  });
});
