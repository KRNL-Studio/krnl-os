import { describe, expect, test } from 'vitest';
import {
  agentState,
  askOf,
  devicesOf,
  elapsed,
  glyphOf,
  kitState,
  olderLine,
  olderQuestions,
  questionText,
  questionWhere,
  runSections,
  runsAs,
  stepOf,
  waitingQuestions,
  whyNoRun,
  type Availability,
  type Member,
  type Run,
} from '../src/agents/model';
import { phoneMore } from '../src/agents/headerMenu';

const NOW = Date.UTC(2026, 11, 5, 12);

const member = (id: string, name: string, extra: Record<string, unknown> = {}, status?: Record<string, unknown>) =>
  ({ member: { _id: id, name, ...extra }, status }) as unknown as Member;
const run = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ run: { _id: id, status, prompt: 'Do it', preamble: '', ...extra } }) as unknown as Run;

describe('elapsed', () => {
  test('reads on a minute clock', () => {
    expect(elapsed(-5)).toBe('<1m');
    expect(elapsed(59_000)).toBe('<1m');
    expect(elapsed(12 * 60_000)).toBe('12m');
    expect(elapsed(64 * 60_000)).toBe('1h 04m');
    expect(elapsed(3 * 24 * 3_600_000 + 5)).toBe('3d');
  });
});

describe('runSections', () => {
  test('splits running, queued and ended runs and keeps their order', () => {
    const runs = [run('a', 'queued'), run('b', 'running'), run('c', 'done'), run('d', 'queued'), run('e', 'failed')];
    const s = runSections(runs);
    expect(s.running.map((r) => r.run._id)).toEqual(['b']);
    expect(s.queue.map((r) => r.run._id)).toEqual(['a', 'd']);
    expect(s.recent.map((r) => r.run._id)).toEqual(['c', 'e']);
  });
});

describe('glyphOf', () => {
  test('moves while running and is red when failed', () => {
    expect(glyphOf('running')).toBe('running');
    expect(glyphOf('failed')).toBe('failed');
    expect(glyphOf('done')).toBe('done');
    expect(glyphOf('cancelled' as Run['run']['status'])).toBe('done');
  });
});

describe('askOf and stepOf', () => {
  test('drops the fixed words an old run has in front of its ask', () => {
    expect(askOf(run('a', 'done', { prompt: 'Fix   the\ntest', preamble: '' }).run)).toBe('Fix the test');
    expect(askOf(run('a', 'done', { prompt: 'You are an agent.\n\nFix the test', preamble: undefined }).run)).toBe(
      'Fix the test',
    );
    expect(askOf(run('a', 'done', { prompt: 'Only one part', preamble: undefined }).run)).toBe('Only one part');
  });
  test('the words of a comment or batch take precedence over one issue title', () => {
    expect(askOf(run('a', 'running', { task: 'Check   the dates' }).run, 'Calendar')).toBe('Check the dates');
    expect(askOf(run('a', 'running').run, 'Calendar')).toBe('Calendar');
  });
  test('the step is the last line printed', () => {
    expect(stepOf(run('a', 'running', { tail: 'Reading a.ts\n  Running tests  \n\n' }).run)).toBe('Running tests');
    expect(stepOf(run('a', 'running', { tail: '\n \n' }).run)).toBeUndefined();
    expect(stepOf(run('a', 'running').run)).toBeUndefined();
  });
});

describe('agentState', () => {
  test('a runner that stopped is offline even with a recent heartbeat', () => {
    expect(agentState(member('a', 'x', {}, { lastSeen: NOW, runner: false, doing: 'offline' }), NOW)).toEqual({
      label: 'Offline',
      online: false,
      summonable: false,
    });
  });

  test('online, seen and never connected', () => {
    expect(agentState(member('a', 'x', {}, { lastSeen: NOW - 60_000, runner: true }), NOW)).toEqual({
      label: 'Online',
      online: true,
      summonable: true,
    });
    expect(agentState(member('a', 'x', {}, { lastSeen: NOW - 60_000, doing: 'Reading' }), NOW).label).toBe('Reading');
    expect(agentState(member('a', 'x', {}, { lastSeen: NOW - 3_600_000 }), NOW).label).toMatch(/^Seen /);
    expect(agentState(member('a', 'x'), NOW)).toEqual({ label: 'Never connected', online: false, summonable: false });
  });
});

describe('runsAs', () => {
  const host = member('h', 'claude-code@rog');
  test('names the host, or says it was removed, but never to a guest', () => {
    expect(runsAs([host], 'h' as never, false)).toBe('runs as claude-code@rog');
    expect(runsAs([], 'h' as never, false)).toBe('runs as a removed agent');
    expect(runsAs([], 'h' as never, true)).toBeNull();
  });
});

describe('whyNoRun', () => {
  const on = member('a', 'claude-code@rog', {}, { lastSeen: NOW, runner: true });
  const off = member('b', 'codex@rog', {}, { lastSeen: NOW });
  const access = (allowed: boolean, reason?: string) =>
    [{ agentId: 'a', access: { allowed, reason } }] as unknown as Availability;
  test('says why nobody can be started', () => {
    expect(whyNoRun([on], undefined, NOW)).toBe('Checking run access');
    expect(whyNoRun([], [] as unknown as Availability, NOW)).toBe('Connect a device first');
    expect(whyNoRun([off], [] as unknown as Availability, NOW)).toBe('No device has its runner on');
    expect(whyNoRun([on], access(false, 'Daily limit reached'), NOW)).toBe('Daily limit reached');
    expect(whyNoRun([on], access(false), NOW)).toBe('You cannot start runs on these agents');
  });
  test('is null once one agent can be started', () => {
    expect(whyNoRun([on, off], access(true), NOW)).toBeNull();
  });
});

describe('devicesOf', () => {
  test('one device per key from its own runner agents, newest status first', () => {
    const agents = [
      member('a', 'claude-code@rog', { agent: { keyId: 'k1' } }, { lastSeen: NOW - 1000, runner: true, device: 'rog' }),
      member('b', 'codex@rog', { agent: { keyId: 'k1' } }, { lastSeen: NOW, runner: true, kit: '2' }),
      member('c', 'Scout', { agent: { keyId: 'k1', hostId: 'a' } }, { lastSeen: NOW, runner: true }),
      member('d', 'claude-code@mac', { agent: { keyId: 'k2' } }, { lastSeen: NOW }),
    ];
    const devices = devicesOf(agents);
    expect(devices).toHaveLength(1);
    expect(devices[0].keyId).toBe('k1');
    expect(devices[0].hosts.map((h) => h.member._id)).toEqual(['a', 'b']);
    expect(devices[0].status.kit).toBe('2');
    // The newest status has no device name, so the name comes from the first agent's.
    expect(devices[0].name).toBe('rog');
  });
});

describe('kitState', () => {
  const REQ = 'Needs a kit update';
  const s = (extra: Record<string, unknown>) => ({ lastSeen: NOW, ...extra }) as never;
  test('up to date, behind, updating and required', () => {
    expect(kitState(s({ kit: '2' }), '2', NOW, REQ).word).toBe('Up to date');
    expect(kitState(s({ kit: '1' }), '2', NOW, REQ)).toMatchObject({ behind: true, word: 'Update available' });
    expect(kitState(s({ kit: '1', updateRequestedAt: NOW - 60_000 }), '2', NOW, REQ).word).toBe('Updating');
    expect(kitState(s({ kit: '1', updateRequestedAt: NOW - 11 * 60_000 }), '2', NOW, REQ).word).toBe(
      'Update available',
    );
    expect(kitState(s({ doing: REQ }), null, NOW, REQ)).toMatchObject({ needsUpdate: true, behind: true });
  });
  test('says nothing when it knows nothing', () => {
    expect(kitState(s({}), '2', NOW, REQ).word).toBeNull();
    expect(kitState(s({ kit: '1' }), null, NOW, REQ).word).toBeNull();
  });
});

describe('the questions that wait on you', () => {
  const q = (preview: string, extra: Record<string, unknown> = {}) => ({
    n: { kind: 'question', title: 'Scout mentioned you in Launch', preview },
    ...extra,
  });

  test('a question leads with what was asked, without the @name it was put to', () => {
    // The preview is the message as written: before, the row read "Scout mentioned you in Launch" over
    // "@Verify Owner Which venue…", so a question looked like a mention.
    expect(questionText(q('@Verify Owner Which venue do you want?'), ['Verify Owner', 'Scout'])).toBe('Which venue do you want?');
    expect(questionText(q('@Verify Owner, @Bea: can the slides wait?'), ['Bea', 'Verify Owner'])).toBe('can the slides wait?');
  });

  test('a shorter whole name wins when the longer one ends inside a word', () => {
    const names = ['Verify', 'Verify Owner', 'types'];
    expect(questionText(q('@Verify Ownership is unclear, which venue?'), names)).toBe('Ownership is unclear, which venue?');
    expect(questionText(q('@Verify Owner’s call?'), names)).toBe('Verify Owner’s call?');
    expect(questionText(q('@Verify Owner#7f3a Which venue?'), names)).toBe('Which venue?');
    expect(questionText(q('@Verify @types/react or the older package?'), names)).toBe('@types/react or the older package?');
  });

  test('names later in the question, and names that only start the same way, stay', () => {
    expect(questionText(q('Should @Bea book it?'), ['Bea'])).toBe('Should @Bea book it?');
  });

  test.each([
    '@media print or screen?',
    '@2pm or 4pm?',
    '@Maya Singh, time?',
    '@Beatrice can you?',
    '@Bea_bot can you?',
    '@someone is the venue booked?',
    '@claude-code@old-mac.local#7f3a is it done?',
    '@Zoë can you?',
  ])('keeps an uncertain leading handle in %s', (words) => {
    expect(questionText(q(words), ['Bea', 'claude-code'])).toBe(words);
    expect(questionText(q(`@Bea: ${words}`), ['Bea'])).toBe(words);
  });

  test('whole known names can end with punctuation from other scripts', () => {
    expect(questionText(q('@李明，几点？'), ['李明'])).toBe('几点？');
    expect(questionText(q('@雪：明日？'), ['雪'])).toBe('明日？');
    expect(questionText(q('@سارة، متى؟'), ['سارة'])).toBe('متى؟');
    expect(questionText(q('@Zoë、@李明。Which venue?'), ['Zoë', '李明'])).toBe('Which venue?');
  });

  test('a whole known name can include a session or a space', () => {
    // A session mention: the agent's name, then its session after a #.
    expect(questionText(q('@claude-code#7f3a is it done?'), ['claude-code'])).toBe('is it done?');
    expect(questionText(q('@VERIFY OWNER which one?'), ['Verify Owner'])).toBe('which one?');
    expect(questionText(q('@Verify Owner ?'), ['Verify Owner'])).toBe('Scout mentioned you in Launch');
  });

  test('a leading @ that is not a whole handle is part of what was said, and stays', () => {
    // A package name, not a person: the fallback took "@types/react" as a handle and the row read
    // "19 breaks the build: pin to 18?".
    expect(questionText(q('@types/react 19 breaks the build: pin to 18?'), ['Verify Owner'])).toBe('@types/react 19 breaks the build: pin to 18?');
    expect(questionText(q('@2pm, or later?'), [])).toBe('@2pm, or later?');
    expect(questionText(q('@scope/pkg'), [])).toBe('@scope/pkg');
  });

  test('a package keeps its scope even when a member has the same name', () => {
    const words = '@types/react 19 breaks the build. Pin to 18?';
    expect(questionText(q(words), ['Types'])).toBe(words);
    expect(questionText(q(`@Verify Owner, ${words}`), ['Verify Owner', 'types'])).toBe(words);
    expect(questionText(q('@team.tools/core or the old package?'), ['team'])).toBe('@team.tools/core or the old package?');
  });

  test('punctuation in the first word after a mention stays with the word', () => {
    expect(questionText(q('@Bea: .env or .env.local?'), ['Bea'])).toBe('.env or .env.local?');
    expect(questionText(q('@Someone !important here?'), ['Someone'])).toBe('!important here?');
  });

  test('a name followed by punctuation still ends there, and a name the sentence uses keeps its words', () => {
    // A member named "Verify Owner", then an apostrophe: the name is part of the question, so only the @ goes.
    // Before, the name did not match and "@Verify" went as an unknown handle: "Owner's call: which venue?".
    expect(questionText(q("@Verify Owner's call: which venue?"), ['Verify Owner', 'Scout'])).toBe("Verify Owner's call: which venue?");
    expect(questionText(q('@Verify Owner\u2019s call: which venue?'), ['Verify Owner'])).toBe('Verify Owner\u2019s call: which venue?');
    expect(questionText(q('@Verify Owner. Which venue?'), ['Verify Owner'])).toBe('Which venue?');
    expect(questionText(q('@Verify Owner! Which venue?'), ['Verify Owner'])).toBe('Which venue?');
    expect(questionText(q('(@Verify Owner) which venue?'), ['Verify Owner'])).toBe('(@Verify Owner) which venue?');
  });

  test('where a question was asked comes from its notice, a project or a channel', () => {
    expect(questionWhere(q('x'))).toBe('Launch');
    expect(questionWhere({ n: { kind: 'question', title: 'Scout mentioned you in #general', preview: 'x' } })).toBe('#general');
    expect(questionWhere({ n: { kind: 'question', title: 'Scout asked you', preview: 'x' } })).toBeUndefined();
    // A question put to a channel rather than to you by name: the notice says "asked a question in".
    expect(questionWhere({ n: { kind: 'question', title: 'Scout asked a question in #general', preview: 'x' } })).toBe('#general');
    expect(questionWhere({ n: { kind: 'question', title: 'Scout asked a question in Launch', preview: 'x' } })).toBe('Launch');
  });

  test('a question with no words of its own keeps the notice title', () => {
    expect(questionText(q('@Verify Owner'), ['Verify Owner'])).toBe('Scout mentioned you in Launch');
    expect(questionText(q(''), [])).toBe('Scout mentioned you in Launch');
  });

  test('only open questions that have not moved to Older wait, as the orange Inbox count reads them', () => {
    const items = [q('a'), q('b', { older: true }), { n: { kind: 'mention', title: 'm', preview: 'x' } }, q('c', { older: false })];
    expect(waitingQuestions(items).map((i) => i.n.preview)).toEqual(['a', 'c']);
  });

  test('the older questions are counted apart, and the line that names them says one or many', () => {
    const items = [q('a'), q('b', { older: true }), { n: { kind: 'mention', title: 'm', preview: 'x' }, older: true }, q('c', { older: true })];
    expect(olderQuestions(items).map((i) => i.n.preview)).toEqual(['b', 'c']);
    expect(olderLine(1)).toBe('1 older question in Inbox');
    expect(olderLine(3)).toBe('3 older questions in Inbox');
  });
});

describe("the Agents header's phone menu", () => {
  const ids = (items: ReturnType<typeof phoneMore>) => items.map((i) => ('id' in i ? i.id : 'group' in i ? `group:${i.group}` : '-'));

  test('names Start a run, Connect a device for an admin, and History', () => {
    const went: string[] = [];
    const items = phoneMore({ run: { onSelect: () => {}, blocked: null }, connect: () => {}, history: '/w/w/history', navigate: (to) => went.push(to) });
    expect(ids(items)).toEqual(['run', 'connect', 'history']);
    const history = items.find((i) => 'id' in i && i.id === 'history');
    if (history && 'id' in history) history.onSelect?.();
    expect(went).toEqual(['/w/w/history']);
  });

  test('a run that cannot start is greyed with a line that says why; no device for someone who is not an admin', () => {
    const items = phoneMore({ run: { onSelect: () => {}, blocked: 'No agent can start a run' }, history: '/h', navigate: () => {} });
    expect(ids(items)).toEqual(['run', 'history']);
    const run = items.find((i) => 'id' in i && i.id === 'run');
    expect(run && 'id' in run && run.why).toBe('No agent can start a run');
  });
});
