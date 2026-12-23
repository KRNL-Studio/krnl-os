// Mentions in a chat draft: who a typed "@Name" addresses, and that it stays that way as the draft changes.
import { expect, test } from 'vitest';
import { decodeMentions, encodeMentions, firstLine, mentionedIds, shiftMentions, type Mention } from '../src/chat/mentionText';
import { agentDevice, agentMatches, agentOwnName, matchMentions, menuName, PICKER_LIMITS, type Candidate } from '../src/chat/mentionPicker';
import { agentsToConfirm, askAgainFor, asksBeforeAssigning, SKIP_KEY, skipAgents, skippedAgents } from '../src/chat/confirmAgents';
import { isAgent, isFormCandidate, isFormIdentity } from '../src/lib/members';
import { cellMembers } from '../src/databases/presentation';

const ALEX = 'alexid00000000000001';
const SAM_A = 'samaaa0000000000001';
const SAM_B = 'sambbb0000000000002';

test('typing on past a picked name does not address the picked person', () => {
  // "@Alex " was picked; the person then types "andra" after it, making "@Alexandra".
  const before = '@Alex ';
  const after = '@Alexandra ';
  const mentions = shiftMentions([{ id: ALEX, name: 'Alex', start: 0, end: 5 }], before, after);
  expect(encodeMentions(after, mentions)).toBe('@Alexandra ');
});

test('a picked name addresses its person when it stands alone', () => {
  const text = 'Hi @Alex ';
  expect(encodeMentions(text, [{ id: ALEX, name: 'Alex', start: 3, end: 8 }])).toBe(`Hi <@${ALEX}> `);
});

test('two people with the same name stay two people', () => {
  const text = '@Sam @Sam ';
  const mentions: Mention[] = [
    { id: SAM_A, name: 'Sam', start: 0, end: 4 },
    { id: SAM_B, name: 'Sam', start: 5, end: 9 },
  ];
  expect(encodeMentions(text, mentions).trim()).toBe(`<@${SAM_A}> <@${SAM_B}>`);
});

test('a mention moves with the text before it', () => {
  const before = 'hi @Sam ';
  const after = 'Oh hi @Sam ';
  const mentions = shiftMentions([{ id: SAM_A, name: 'Sam', start: 3, end: 7 }], before, after);
  expect(encodeMentions(after, mentions)).toBe(`Oh hi <@${SAM_A}> `);
});

test('editing inside a picked name drops the mention', () => {
  const before = 'hi @Sam ';
  const after = 'hi @Sxm ';
  expect(shiftMentions([{ id: SAM_A, name: 'Sam', start: 3, end: 7 }], before, after)).toEqual([]);
  expect(encodeMentions(after, [])).toBe('hi @Sxm ');
});

test('a stored body round-trips through the editor', () => {
  const names = { [ALEX]: 'Alex', [SAM_A]: 'Sam' };
  const body = `<@${ALEX}> and <@${SAM_A}> please`;
  const { text, mentions } = decodeMentions(body, names);
  expect(text).toBe('@Alex and @Sam please');
  expect(encodeMentions(text, mentions)).toBe(body);
});

// ---- The @ menu (KOB-36) ----------------------------------------------------------------------

let n = 0;
const member = (kind: Candidate['kind'], name: string): Candidate => ({ id: `member${String(++n).padStart(12, '0')}`, name, kind });
const human = (name: string) => member('human', name);
const agent = (name: string) => member('agent', name);

test('typing a person’s name lists the person and no agent on a machine named after them', () => {
  const rohan = human('Rohan Mehta');
  const everyone = [rohan, agent('codex@rohans-macbook-air'), agent('claude-code@rohans-macbook-air'), human('Priya')];
  expect(matchMentions(everyone, 'rohan')).toEqual({ people: [rohan], agents: [] });
  expect(matchMentions(everyone, 'Rohan').agents).toEqual([]);
});

test('an agent matches on its own name: the start of it, or the start of a word in it', () => {
  const claude = agent('claude-code@rog');
  const codex = agent('codex@rog');
  const everyone = [claude, codex];
  expect(matchMentions(everyone, 'claude').agents).toEqual([claude]);
  expect(matchMentions(everyone, 'claude-c').agents).toEqual([claude]);
  expect(matchMentions(everyone, 'code').agents).toEqual([claude, codex]);
  expect(matchMentions(everyone, 'COD').agents).toEqual([claude, codex]);
  // The middle of a word is not a word of its own.
  expect(matchMentions(everyone, 'ode').agents).toEqual([]);
});

test('the device an agent runs on is never searched', () => {
  const everyone = [agent('claude-code@rog'), agent('codex@rohans-macbook-air')];
  for (const typed of ['rog', 'rohan', 'macbook', 'air']) expect(matchMentions(everyone, typed).agents, typed).toEqual([]);
});

test('an agent whose own name is a person’s name still matches that name, in the agents section', () => {
  const helper = agent('rohan-helper@mac');
  const rohan = human('Rohan Mehta');
  expect(matchMentions([rohan, helper], 'rohan')).toEqual({ people: [rohan], agents: [helper] });
});

test('an agent with no device matches on its whole name', () => {
  const grok = agent('Grok');
  const bot = agent('Outreach Bot');
  expect(matchMentions([grok, bot], 'bot').agents).toEqual([bot]);
  expect(matchMentions([grok, bot], 'gro').agents).toEqual([grok]);
});

test('people are still found anywhere in their name, and never appear as agents', () => {
  const rohan = human('Rohan Mehta');
  const samAgent = agent('Sam');
  const samHuman = human('Sam');
  expect(matchMentions([rohan], 'meh').people).toEqual([rohan]);
  expect(matchMentions([samAgent, samHuman], 'sam')).toEqual({ people: [samHuman], agents: [samAgent] });
});

test('with nothing typed after the @, both sections are offered, each capped', () => {
  const many = [...Array.from({ length: 9 }, (_, i) => human(`Person ${i}`)), ...Array.from({ length: 12 }, (_, i) => agent(`bot${i}@dev`))];
  const { people, agents } = matchMentions(many, '');
  expect(people).toHaveLength(PICKER_LIMITS.people);
  expect(agents).toHaveLength(PICKER_LIMITS.agents);
});

test('an agent’s name splits at the first @ into its own name and its device', () => {
  expect(agentOwnName('claude-code@rog')).toBe('claude-code');
  expect(agentDevice('claude-code@rog')).toBe('rog');
  expect(agentOwnName('Grok')).toBe('Grok');
  expect(agentDevice('Grok')).toBeUndefined();
  expect(agentOwnName('trailing@')).toBe('trailing');
  expect(agentDevice('trailing@')).toBeUndefined();
  // A name that begins with @ has no own name before it, so it is taken whole.
  expect(agentOwnName('@odd')).toBe('@odd');
  expect(agentMatches('claude-code@rog', '')).toBe(true);
});

// ---- Asking before a mention starts a run (KOB-36) ---------------------------------------------

const memoryStore = (initial?: string) => {
  let value = initial ?? null;
  return { getItem: () => value, setItem: (_k: string, v: string) => void (value = v), read: () => value };
};

test('a message names each agent it would start once, in order, and not the people', () => {
  const rohan = human('Rohan');
  const claude = agent('claude-code@rog');
  const codex = agent('codex@rog');
  const body = `<@${codex.id}> then <@${rohan.id}> and <@${claude.id}> and <@${codex.id}> again`;
  expect(mentionedIds(body)).toEqual([codex.id, rohan.id, claude.id]);
  expect(agentsToConfirm(body, [rohan, claude, codex])).toEqual([codex, claude]);
});

test('typing an agent’s name without picking it addresses nobody, so asks nothing', () => {
  const claude = agent('claude-code@rog');
  expect(agentsToConfirm('hello @claude-code@rog', [claude])).toEqual([]);
});

test('an edit asks only about agents it adds, not ones the message already addressed', () => {
  const claude = agent('claude-code@rog');
  const codex = agent('codex@rog');
  const body = `<@${claude.id}> <@${codex.id}>`;
  expect(agentsToConfirm(body, [claude, codex], { already: new Set([claude.id]) })).toEqual([codex]);
});

test('an agent that cannot run is not asked about, because nothing would start', () => {
  const claude = agent('claude-code@rog');
  expect(agentsToConfirm(`<@${claude.id}>`, [claude], { unavailable: () => true })).toEqual([]);
});

test('"Don’t ask again" is remembered per agent, under an atlas. key, and only for the agents ticked', () => {
  const claude = agent('claude-code@rog');
  const codex = agent('codex@rog');
  const store = memoryStore();
  expect(skippedAgents(store).size).toBe(0);
  skipAgents([claude.id], store);
  skipAgents([codex.id, claude.id], store);
  expect([...skippedAgents(store)].sort()).toEqual([claude.id, codex.id].sort());
  expect(SKIP_KEY.startsWith('atlas.')).toBe(true);
  const body = `<@${claude.id}> <@${codex.id}>`;
  expect(agentsToConfirm(body, [claude, codex], { skipped: skippedAgents(memoryStore(JSON.stringify([claude.id]))) })).toEqual([codex]);
});

test('a damaged or unavailable store means asking again, never skipping', () => {
  expect(skippedAgents(memoryStore('not json')).size).toBe(0);
  expect(skippedAgents(memoryStore('{"a":1}')).size).toBe(0);
  expect([...skippedAgents(memoryStore('["a",3,null]'))]).toEqual(['a']);
  expect(skippedAgents(null).size).toBe(0);
  expect(() => skipAgents(['x'], null)).not.toThrow();
  const full = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  expect(() => skipAgents(['x'], full)).not.toThrow();
});

// ---- Assigning an issue to an agent (KOB-66) ------------------------------------------------------

test('assigning an issue to an agent asks first, unless it is the assignee already or was skipped', () => {
  const claude = agent('claude-code@rog');
  const sam: Candidate = { id: SAM_A, name: 'Sam', kind: 'human' };
  const none = new Set<string>();
  expect(asksBeforeAssigning(claude, undefined, none)).toBe(true);
  expect(asksBeforeAssigning(claude, SAM_A, none)).toBe(true);
  // Keeping the same assignee changes nothing on the server, so nothing starts.
  expect(asksBeforeAssigning(claude, claude.id, none)).toBe(false);
  expect(asksBeforeAssigning(claude, undefined, new Set([claude.id]))).toBe(false);
  expect(asksBeforeAssigning(sam, undefined, none)).toBe(false);
  expect(asksBeforeAssigning(undefined, undefined, none)).toBe(false);
  // An agent that would start no run (no runner, say) only finds the issue in its inbox, as a person does.
  expect(asksBeforeAssigning(claude, undefined, none, (id) => id === claude.id)).toBe(false);
  expect(asksBeforeAssigning(claude, undefined, none, (id) => id !== claude.id)).toBe(true);
});

test('one "Don’t ask again" covers mentions and assignments, and "Ask again" turns it back on for that agent only', () => {
  const claude = agent('claude-code@rog');
  const codex = agent('codex@rog');
  const store = memoryStore();
  skipAgents([claude.id, codex.id], store);
  expect(asksBeforeAssigning(claude, undefined, skippedAgents(store))).toBe(false);
  askAgainFor(claude.id, store);
  expect([...skippedAgents(store)]).toEqual([codex.id]);
  expect(asksBeforeAssigning(claude, undefined, skippedAgents(store))).toBe(true);
  expect(agentsToConfirm(`<@${claude.id}> <@${codex.id}>`, [claude, codex], { skipped: skippedAgents(store) })).toEqual([claude]);
  // Asking again for one that was never skipped, or twice, changes nothing.
  askAgainFor(claude.id, store);
  askAgainFor('nobody', store);
  expect([...skippedAgents(store)]).toEqual([codex.id]);
  askAgainFor(codex.id, store);
  expect(skippedAgents(store).size).toBe(0);
});

test('"Ask again" on a damaged or unavailable store does not throw', () => {
  expect(() => askAgainFor('x', null)).not.toThrow();
  const damaged = memoryStore('not json');
  askAgainFor('x', damaged);
  expect(skippedAgents(damaged).size).toBe(0);
  const full = { getItem: () => JSON.stringify(['x']), setItem: () => { throw new Error('quota'); } };
  expect(() => askAgainFor('x', full)).not.toThrow();
});

// ---- Which message a dialog is about (KOB-36) ---------------------------------------------------

test('the first line of a message is what a dialog shows', () => {
  expect(firstLine('Deploy is done\nsecond line')).toBe('Deploy is done');
  expect(firstLine('\n  \n  hello  \nworld')).toBe('hello');
  expect(firstLine('')).toBe('');
  // An AI writes Markdown, and a row in the list shows words.
  expect(firstLine('@Codex **Rohan moved** the `deploy` step.\nMore')).toBe('@Codex Rohan moved the deploy step.');
  expect(firstLine('## Done\n\n- one')).toBe('Done');
});

test('a long first line is cut at about 80 characters with an ellipsis', () => {
  const long = 'x'.repeat(200);
  expect(firstLine(long)).toBe('x'.repeat(80) + '…');
  expect(firstLine('y'.repeat(80))).toBe('y'.repeat(80));
});

test('cutting a line never splits a character a person sees as one', () => {
  const technologist = '👩🏽‍💻';
  const cut = firstLine(technologist.repeat(100), 10);
  expect(cut).toBe(technologist.repeat(10) + '…');
  expect(firstLine('😀'.repeat(81), 80)).toBe('😀'.repeat(80) + '…');
});

test('a database form posts as an agent member but is no agent: nothing offers it to be mentioned, assigned or picked', () => {
  // As the core creates it: kind agent, no agent record, named after the form.
  const form = { _id: 'formactor000000000001', kind: 'agent', name: 'Form: Lead capture', role: 'member' };
  const agent = { _id: 'agentid0000000000001', kind: 'agent', name: 'Claude Code', role: 'member', agent: { runtime: 'claude-code' } };
  const person = { _id: 'personid000000000001', kind: 'human', name: 'Asha', role: 'owner' };
  expect([form, agent, person].map(isFormIdentity)).toEqual([true, false, false]);
  expect([form, agent, person].map(isAgent)).toEqual([false, true, false]);
  // The lean mention lists have no agent record to go by, only the name the core gives a form.
  const candidates: Candidate[] = [form, agent, person].map((m) => ({ id: m._id, name: m.name, kind: m.kind as 'human' | 'agent' }));
  expect(candidates.filter((c) => !isFormCandidate(c)).map((c) => c.name)).toEqual(['Claude Code', 'Asha']);
  expect(isFormCandidate({ kind: 'human', name: 'Form: Lead capture' })).toBe(false);
  // A database still names the rows a form sent, but marks it so no person picker offers it.
  expect(cellMembers([{ member: form }, { member: agent }] as unknown as Parameters<typeof cellMembers>[0])).toEqual([
    { id: form._id, name: 'Form: Lead capture', agent: true, form: true },
    { id: agent._id, name: 'Claude Code', agent: true },
  ]);
});

test('a menu calls an AI by its name alone, for the device stands under it', () => {
  const called = (name: string, kind: Candidate['kind'] = 'agent') => menuName({ id: 'x', name, kind });
  expect(called('claude-code@rog')).toBe('Claude Code');
  expect(called('scribe@studio-mac')).toBe('scribe');
  expect(called('Planner')).toBe('Planner');
  expect(called('ann@example.com', 'human')).toBe('ann@example.com');
});
