// @vitest-environment happy-dom
// In a thread where an AI has spoken, a reply that tags nobody goes to it. The box says who will answer before it is
// sent, and one press makes it a note for people. The core decides (thread_answers_tests.rs checks its rules): these
// check what the box says, what it sends, and when it asks first.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { counted } from '../src/lib/dates';
import { chatServer } from './chatServer';

vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false, useMediaQuery: () => false }));

const { AuthProvider } = await import('../src/auth');
const { ConvexProvider } = await import('../src/backend/react');
const { ChatView } = await import('../src/chat/ChatView');
const { WorkspaceContext } = await import('../src/shell/workspace');
const { answerWords, changeThread, covers, threadIn } = await import('../src/chat/threadAnswers');
const { doing } = await import('../src/chat/useWorking');

let close: (() => Promise<void>) | undefined;
beforeEach(() => localStorage.clear());
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.useRealTimers();
});

type Server = ReturnType<typeof chatServer>;
const ready = (s: Server) => ({ agentId: s.ai._id, name: s.ai.name, state: 'ready', device: 'rog', level: 'chat', lastSeen: Date.now() });

/** A thread open beside its channel, in which the AI has answered unless `spoke` is false. */
async function open(change: (s: Server) => void = () => {}, spoke = true) {
  const server = chatServer();
  const root = server.post(server.general, 'Which venue?');
  if (spoke) {
    server.post(server.general, 'The hall by the river.', { parentId: root, authorId: server.ai._id });
    server.agents.answers = ready(server);
  }
  change(server);
  const host = document.body.appendChild(document.createElement('div'));
  const view = createRoot(host);
  const routes = createElement(Routes, null, createElement(Route, { path: '/chat', element: createElement(ChatView, { channelId: server.general as never }) }));
  await act(() =>
    view.render(
      createElement(AuthProvider, null,
        createElement(ConvexProvider, { client: server.client },
          createElement(MemoryRouter, { initialEntries: [`/chat?m=${root}`] },
            createElement(WorkspaceContext, { value: server.workspace() }, routes)))),
    ),
  );
  close = async () => {
    server.release();
    await act(() => view.unmount());
    document.body.innerHTML = '';
    server.close();
  };
  const box = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply in thread"]')!;
  const line = () => document.querySelector<HTMLElement>('[data-answers]');
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  const button = (name: string, scope: ParentNode = document) => [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  await vi.waitFor(async () => {
    await server.settle();
    expect(box()?.disabled).toBe(false);
    if (spoke) expect(document.body.textContent).toContain('The hall by the river.');
    expect(line()?.dataset.answers).not.toBe('loading');
  });
  const type = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text);
      box().setSelectionRange(text.length, text.length);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  const enter = () => act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return {
    server,
    root,
    line,
    dialog,
    button,
    type,
    press: (name: string, scope?: ParentNode) => act(async () => button(name, scope)!.click()),
    enter,
    say: async (text: string) => {
      await type(text);
      await enter();
      await server.settle();
    },
  };
}

test('the box says who will answer, asks once in the thread, and sends the words as typed', async () => {
  const t = await open();
  expect(t.line()?.textContent).toContain('Codex will answer');
  await t.say('Is it free in May?');
  // The question's own code is fetched the first time it is asked.
  await vi.waitFor(async () => {
    await t.server.settle();
    expect(t.dialog()?.textContent).toContain('Codex');
  });
  expect(t.server.sent).toEqual([]);

  await t.press('Send and start run', t.dialog()!);
  await t.server.settle();
  expect(t.server.sent).toEqual([{ channelId: t.server.general, parentId: t.root, body: 'Is it free in May?', files: [], answerBy: t.server.ai._id }]);

  await t.say('And June?');
  expect(t.server.sent[1]).toMatchObject({ body: 'And June?', answerBy: t.server.ai._id });
});

test('a yes holds for its own thread, and for no more than the AI could do then', async () => {
  const t = await open((s) => {
    const key = `atlas.threadAnswers.${s.me._id}`;
    changeThread(key, 'another-thread', { yes: { [s.ai._id]: { device: 'rog', level: 'edit' } } });
  });
  await t.say('Is it free in May?');
  expect(t.server.sent).toEqual([]);
  await t.press('Send and start run', t.dialog()!);
  await t.server.settle();
  expect(t.server.sent).toHaveLength(1);

  // Its owner lets it change files now.
  t.server.agents.availability[0].level = 'edit';
  await t.server.archive(t.server.projectGeneral);
  await t.server.settle();
  await t.say('Book it');
  expect(t.server.sent).toHaveLength(1);
  expect(t.dialog()?.textContent).toContain('It can do more now');
});

test('one press makes replies in the thread notes for people, and it stays that way', async () => {
  const t = await open();
  await t.press('People only');
  expect(t.line()?.dataset.answers).toBe('no');
  expect(t.line()?.textContent).toBe('For people onlyLet Codex answer');
  await t.say('Sam, what do you think?');
  await t.say('No rush');
  expect(t.dialog()).toBeNull();
  expect(t.server.sent.map(({ answerBy, peopleOnly }) => [answerBy, peopleOnly])).toEqual([[undefined, true], [undefined, true]]);

  await t.press('Let Codex answer');
  expect(t.line()?.textContent).toContain('Codex will answer');
});

test('a reply that names someone else goes to them alone, and the box says so', async () => {
  const t = await open();
  await t.type('@May');
  await t.enter();
  expect(t.line()?.dataset.answers).toBe('no');
  expect(t.line()?.textContent).toBe('This goes to Maya. Codex will not answer.');
  // Taken out of the words again, it is out of the rule too.
  await t.type('look at this');
  expect(t.line()?.textContent).toContain('Codex will answer');
  await t.type('@May');
  await t.enter();
  await t.enter();
  await t.server.settle();
  expect(t.server.sent.map(({ body, answerBy }) => [body, answerBy])).toEqual([[`<@${t.server.mate.id}>`, undefined]]);
});

test.each([
  ['owner', { owner: 'Maya' }, 'Codex is on Maya’s device, so it will not answer. Tag it to ask Maya.'],
  ['archived', {}, 'Codex is archived, so it will not answer'],
  ['denied', {}, 'You cannot start AIs here, so Codex will not answer'],
  ['unseen', {}, 'Codex cannot see this channel, so it will not answer'],
  ['limit', { reason: 'You have used your 20 runs.' }, 'Codex will not answer. You have used your 20 runs.'],
])('when a plain reply would start nothing (%s), the box says why and sends only the words', async (state, more, words) => {
  const t = await open((s) => (s.agents.answers = { ...ready(s), state, ...more }));
  expect(t.line()?.textContent).toBe(words);
  await t.say('Thanks');
  expect(t.dialog()).toBeNull();
  expect(t.server.sent).toEqual([{ channelId: t.server.general, parentId: t.root, body: 'Thanks', files: [] }]);
});

test('an AI with no runner is sent the reply and starts nothing, so nothing is asked', async () => {
  const t = await open((s) => (s.agents.answers = { ...ready(s), state: 'inbox' }));
  expect(t.line()?.textContent).toContain('Codex is not running now. It reads this when it next checks in.');
  await t.say('For later');
  expect(t.server.sent[0].answerBy).toBe(t.server.ai._id);
});

test('an older core is sent nothing it does not know', async () => {
  const t = await open((s) => s.without('messages:answers'));
  expect(t.line()).toBeNull();
  await t.say('Thanks');
  expect(t.server.sent).toEqual([{ channelId: t.server.general, parentId: t.root, body: 'Thanks', files: [] }]);
});

test('a thread of people says nothing about AIs and asks the core nothing', async () => {
  const t = await open(undefined, false);
  expect(t.line()).toBeNull();
  expect(t.server.calls).not.toContain('messages:answers');
});

test('the AI is shown starting before the server has answered', async () => {
  const t = await open((s) => changeThread(`atlas.threadAnswers.${s.me._id}`, s.messages[0]._id, { yes: { [s.ai._id]: { device: 'rog', level: 'chat' } } }));
  t.server.hold('messages:deliver');
  await t.type('Is it free in May?');
  await t.enter();
  expect(t.server.heldCount()).toBe(1);
  expect(document.querySelector('.thread .feed-working, [data-working]')?.textContent).toContain('Codex is starting');
});

test('the mark ends with the answer, not with the run that gave it', async () => {
  const run = (s: Server, over: object = {}) => ({
    run: { _id: 'r1', _creationTime: Date.now(), status: 'running', channelId: s.general, threadId: s.messages[0]._id, ...over },
    agent: { _id: s.ai._id, name: s.ai.name },
  });
  const mark = () => document.querySelector('.thread .feed-working, [data-working]')?.textContent;
  await open((s) => void s.agents.runs.push(run(s)));
  await vi.waitFor(() => expect(mark()).toContain('Codex is working'));
  await close!();

  const t = await open((s) => void s.agents.runs.push(run(s, { answeredAt: Date.now() })));
  await t.server.settle();
  expect(t.server.calls).toContain('runs:list');
  expect(mark()).toBeUndefined();
});

test('a yes covers the same device at the same reach or less', () => {
  const chat = { device: 'rog', level: 'chat' } as const;
  const edit = { device: 'rog', level: 'edit' } as const;
  expect([covers(chat, chat), covers(edit, chat), covers(edit, edit)]).toEqual([true, true, true]);
  expect([covers(chat, edit), covers(chat, { ...chat, device: 'mac' }), covers(undefined, chat), covers(chat, undefined), covers(chat, { device: 'rog' })]).toEqual([false, false, false, false, false]);
});

test('threads left alone longest are forgotten first, and a spoilt store asks again', () => {
  for (let i = 0; i < 205; i++) changeThread('k', `t${i}`, { off: true }, i);
  const raw = localStorage.getItem('k');
  expect([threadIn(raw, 't4'), threadIn(raw, 't5')?.off, threadIn(raw, 't204')?.off]).toEqual([undefined, true, true]);
  expect(threadIn('not json', 't5')).toBeUndefined();
});

test('a device that has gone quiet is said to be away, not about to answer', () => {
  const now = new Date(2026, 11, 22, 18, 46).getTime();
  const a = { agentId: 'x' as never, name: 'codex@rog', state: 'ready' as const, device: 'rog', lastSeen: now - 10 * 60_000 };
  expect(answerWords(a, false, now)).toBe('rog has been away since 18:36, so Codex may not answer');
  expect(answerWords({ ...a, lastSeen: now - 60_000 }, false, now)).toBe('Codex will answer');
});

test('the words of an AI at work are what is known: starting, working, held up, or not taken yet', () => {
  const run = (over: object) => ({ run: { status: 'queued', _creationTime: 0, ...over }, agent: { _id: 'a', name: 'codex@rog' } }) as never;
  expect(doing(run({}), 1000)).toEqual({ said: 'Codex is starting', turns: true });
  expect(doing(run({}), 21_000)).toEqual({ said: 'Codex has not started yet', turns: false });
  expect(doing(run({ waiting: 'Waiting for another run on this device to end.' }), 0)).toEqual({ said: 'Codex', why: 'Waiting for another run on this device to end.', turns: false });
  expect(doing(run({ status: 'running' }), 90_000)).toEqual({ said: 'Codex is working', turns: true });
  expect([4_900, 65_000, 7_500_000].map(counted)).toEqual(['4 s', '1 min 5 s', '2 h 5 min']);
});
