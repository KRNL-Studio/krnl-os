// @vitest-environment node
// The label pipeline with invented sessions, a fake Claude and a fake Jev.
import { expect, test } from 'vitest';
// @ts-expect-error plain JS module served to users
import { MARK, labelRound, roundLine, canonicalTopics, clusterPhase, clusterPrompt, parseCluster, crossPhase, judgePhase, judgeQuestions, parseWriter, sendWritten, writePhase, writerPrompt } from '../public/agent/atlas-history-label.mjs';

const session = (id: string, over = {}) => ({ source: 'claude', id, project: 'shop', title: `Session ${id}`, count: 6, messages: [{ seq: 0, role: 'user', text: 'Checkout hangs on coupons' }, { seq: 1, role: 'assistant', text: 'The coupon lookup retries forever.' }, { seq: 5, role: 'assistant', text: 'Fixed by capping retries.' }], ...over });

test('the writer prompt numbers the real messages and is marked so the importer skips it', () => {
  const p = writerPrompt(session('a'));
  expect(p.startsWith(MARK)).toBe(true);
  expect(p).toContain('[5] assistant: Fixed by capping retries.');
  expect(writerPrompt(session('a'), ['Coupon Retries', 'Checkout Styling'])).toContain('already in use in this project: Coupon Retries; Checkout Styling');
});

test('writer answers are parsed from fenced or bare JSON, and message numbers snap to real ones', () => {
  const w = parseWriter('```json\n{"summary":"Capped retries.","topic":"Coupon Retries","decisions":[{"n":2,"text":"Cap at three"}],"open":[{"n":9,"text":"Add a test"}]}\n```', [0, 1, 5]);
  expect(w).toEqual({ summary: 'Capped retries.', topic: 'Coupon Retries', items: [{ type: 'decision', seq: 1, text: 'Cap at three' }, { type: 'open', seq: 5, text: 'Add a test' }] });
  expect(parseWriter('sorry, no', [0])).toBeNull();
  expect(parseWriter('{"summary":1}', [0])).toBeNull();
});

test('without Jev the writer also answers kind and outcome, only from the lists Jev chooses from (KOB-57)', () => {
  expect(writerPrompt(session('a'))).not.toContain('"kind"');
  const p = writerPrompt(session('a'), [], true);
  expect(p).toContain('"kind": "what kind of work it mainly was, exactly one of: "feature build" (building something new), "bug fix"');
  expect(p).toContain('"outcome": "how it ended, exactly one of: "shipped" (the work was finished and delivered)');
  const answer = (kind: unknown, outcome: unknown) => JSON.stringify({ summary: 's', topic: 'T', kind, outcome, decisions: [], open: [] });
  expect(parseWriter(answer('bug fix', 'shipped'), [0], true)).toMatchObject({ kind: 'bug fix', outcome: 'shipped' });
  // Not asked for (Jev judges): not read, even when the model offers them.
  expect(parseWriter(answer('bug fix', 'shipped'), [0])).not.toHaveProperty('kind');
  // Only a pair from the lists counts. Asked for and not given, the answer fails, so the session is asked again.
  for (const [kind, outcome] of [['bugfix', 'shipped'], ['bug fix', 'done'], ['bug fix', undefined], ['toString', 'shipped'], [{}, 'shipped']])
    expect(parseWriter(answer(kind, outcome), [0], true)).toBeNull();
});

test('a writer that answers no kind fails the session, which is asked again next round and saved once it answers (KOB-57)', async () => {
  const sent: Record<string, unknown>[] = [];
  let pending = [session('a')];
  const call = async (op: string, body: any) => {
    if (op === 'pending_write') return { sessions: pending, topics: {} };
    if (op === 'written') { sent.push(...body.written); pending = []; }
  };
  const answers = ['{"summary":"s","topic":"T","kind":"bugfix","outcome":"done"}', '{"summary":"s","topic":"T","kind":"bug fix","outcome":"shipped"}'];
  const run = async () => ({ text: answers.shift()!, usd: 0, tokens: 1, ms: 1 });
  const first = await writePhase({ call, run, label: true, log: () => {} });
  expect(first).toMatchObject({ done: 0, failed: 1, failedIds: ['a'] });
  expect(sent).toEqual([]);
  const second = await writePhase({ call, run, label: true, log: () => {} });
  expect(second).toMatchObject({ done: 1, failed: 0 });
  expect(sent).toMatchObject([{ id: 'a', kind: 'bug fix', outcome: 'shipped' }]);
});

test('a hub from before KOB-57 refuses kind and outcome; the summaries go again without them (KOB-57)', async () => {
  const calls: Record<string, unknown>[][] = [];
  const call = async (_op: string, body: any) => {
    calls.push(body.written);
    if (body.written.some((w: Record<string, unknown>) => 'kind' in w)) throw new Error('ArgumentValidationError: no field "kind"');
  };
  await sendWritten(call, [{ id: 'a', summary: 's', kind: 'bug fix', outcome: 'shipped' }]);
  await sendWritten(call, [{ id: 'b', summary: 't', kind: 'review', outcome: 'unclear' }]);
  expect(calls).toEqual([[{ id: 'a', summary: 's', kind: 'bug fix', outcome: 'shipped' }], [{ id: 'a', summary: 's' }], [{ id: 'b', summary: 't', kind: 'review', outcome: 'unclear' }], [{ id: 'b', summary: 't' }]]);
  // Any other refusal is not hidden.
  await expect(sendWritten(async () => { throw new Error('HTTP 500'); }, [{ id: 'c', summary: 'u' }])).rejects.toThrow('HTTP 500');
});

test('a round without a key has Claude label kind and outcome; with one, Jev judges and the writer is not asked (KOB-57)', async () => {
  const world = () => {
    const sent: Record<string, unknown>[] = [];
    let pending = [session('a')];
    const call = async (op: string, body: any) => {
      if (op === 'pending_write') return { sessions: pending, topics: {} };
      if (op === 'written') { sent.push(...body.written); pending = []; return; }
      if (op === 'pending_cluster') return {};
      if (op === 'pending_judge') return { sessions: [], topics: {} };
      if (op === 'crosscheck') return { items: [], sessions: [] };
    };
    const prompts: string[] = [];
    const run = async (prompt: string) => (prompts.push(prompt), { text: '{"summary":"s","topic":"T","kind":"bug fix","outcome":"shipped","decisions":[],"open":[]}', usd: 0, tokens: 1, ms: 1 });
    return { call, run, sent, prompts };
  };
  const alone = world();
  const r = await labelRound({ call: alone.call, idleMs: 0, run: alone.run });
  expect(alone.prompts[0]).toContain('"kind"');
  expect(alone.sent[0]).toMatchObject({ id: 'a', kind: 'bug fix', outcome: 'shipped' });
  expect(roundLine(r)).toContain('no TypeSafe key: kind and outcome from Claude');

  const judged = world();
  const jev = { stats: { calls: 0, input: 0, output: 0, ms: 0 }, ask: async () => ({}) };
  await labelRound({ call: judged.call, jevKey: 'k', jev, idleMs: 0, run: judged.run });
  expect(judged.prompts[0]).not.toContain('"kind"');
  // Even when the model offers a kind anyway, none is sent: Jev's answer is the one that counts.
  expect(judged.sent[0]).toMatchObject({ id: 'a' });
  expect(judged.sent[0]).not.toHaveProperty('kind');
  expect(judged.sent[0]).not.toHaveProperty('outcome');
});

test('writing is resumable: results go to the server in batches, failures are skipped not retried forever', async () => {
  const sent: { written: { id: string }[] }[] = [];
  let pending = [session('a'), session('b'), session('c')];
  const call = async (op: string, body: { written?: { id: string }[] }) => {
    if (op === 'pending_write') return { sessions: pending, topics: { shop: ['Coupon Retries'] } };
    sent.push(body as never);
    pending = pending.filter((s) => !body.written!.some((w) => w.id === s.id));
  };
  // The second session's call fails; the others succeed.
  let n = 0;
  const flaky = async () => {
    if (++n === 2) throw new Error('timeout');
    return { text: '{"summary":"s","topic":"T","decisions":[],"open":[]}', usd: 0.002, tokens: 900, ms: 3000 };
  };
  const stat = await writePhase({ call, run: flaky, concurrency: 1, log: () => {} });
  expect(stat).toMatchObject({ done: 2, failed: 1 });
  expect(sent.flatMap((x) => x.written.map((w) => w.id))).toHaveLength(2);
});

test('near-duplicate topic names in one project are merged by Jev; unrelated ones stay apart', async () => {
  const asked: string[] = [];
  const jev = { ask: async (_s: unknown, qs: Record<string, { instructions: { a: string; b: string } }>) => Object.fromEntries(Object.entries(qs).map(([k, q]) => { asked.push(`${q.instructions.a}|${q.instructions.b}`); return [k, { noul: /Coupon/.test(q.instructions.a) && /Coupon/.test(q.instructions.b) ? 0.95 : 0.1 }]; })) };
  const canon = await canonicalTopics({ shop: { 'Coupon Retries': 5, 'Coupon Retry Bug': 2, 'Checkout Styling': 3, 'Checkout Coupon UI': 1 } }, jev);
  expect(canon.shop['Coupon Retry Bug']).toBe('Coupon Retries');
  expect(canon.shop['Checkout Styling']).toBe('Checkout Styling');
  expect(asked.every((p) => !p.includes('Styling') || p.includes('Checkout'))).toBe(true);
});

test('judging asks one typed call per session and turns answers into labels, flags and resolved work', async () => {
  const s = { ...session('a'), summary: 'Capped retries.', topic: 'Coupon Retry Bug', opening: 'Checkout hangs', ending: 'assistant: Fixed.', items: [{ id: 'i1', type: 'decision', text: 'Cap at three' }, { id: 'i2', type: 'open', text: 'Add a test' }, { id: 'i3', type: 'open', text: 'Still broken thing' }] };
  const qs = judgeQuestions(s, ['Coupon Retries']);
  expect(Object.keys(qs)).toEqual(['kind', 'outcome', 'topic', 'i0', 'i1', 'i2']);
  expect(qs.topic.criteria).toHaveProperty('none');

  const calls: unknown[] = [];
  let sentJudged: { judged: { topic: string; conf: Record<string, number>; items: { id: string; conf: number; state?: string }[] }[] } | undefined;
  let served = false;
  const call = async (op: string, body: typeof sentJudged) => {
    if (op === 'pending_judge') return served ? { sessions: [], topics: {} } : ((served = true), { sessions: [s], topics: { shop: { 'Coupon Retry Bug': 1, 'Coupon Retries': 4 } } });
    if (op === 'judged') sentJudged = body;
  };
  const jev = { ask: async (state: unknown, q: Record<string, { type: string; instructions: unknown }>) => {
    calls.push(q);
    if ('p0' in q) return { p0: { noul: 0.9 } };
    return { kind: { choice: 'bug fix', confidence: 0.95 }, outcome: { choice: 'shipped', confidence: 0.4 }, topic: { choice: 'Coupon Retries', confidence: 0.8 }, i0: { noul: 0.92 }, i1: { noul: 0.8 }, i2: { noul: 0.1 } };
  } };
  expect(await judgePhase({ call, jev, log: () => {} })).toBe(1);
  expect(sentJudged!.judged[0]).toMatchObject({ kind: 'bug fix', outcome: 'shipped', topic: 'Coupon Retries', conf: { kind: 0.95, outcome: 0.4, topic: 0.8 } });
  expect(sentJudged!.judged[0].items).toEqual([{ id: 'i1', conf: 0.92 }, { id: 'i2', conf: 0.8 }, { id: 'i3', conf: 0.1, state: 'resolved' }]);
});

test('the cross-check supersedes older decisions and resolves open work a later session finished', async () => {
  const items = [
    { id: 'd1', session: 's1', type: 'decision', project: 'shop', topic: 'Coupons', at: 1, text: 'Retry coupon lookups forever', conf: 0.9 },
    { id: 'd2', session: 's2', type: 'decision', project: 'shop', topic: 'Coupons', at: 5, text: 'Cap coupon lookups retries at three', conf: 0.9 },
    { id: 'o1', session: 's1', type: 'open', project: 'shop', topic: 'Coupons', at: 1, text: 'Write coupon retry regression test', conf: 0.9 },
    { id: 'x', session: 's9', type: 'decision', project: 'other', topic: 'Coupons', at: 2, text: 'Unrelated coupon lookups retries', conf: 0.9 },
  ];
  const sessions = [{ id: 's2', project: 'shop', topic: 'Coupons', at: 5, summary: 'Added the coupon retry regression test and capped retries.' }];
  let states: { id: string; state: string }[] = [];
  const call = async (op: string, body: { states?: typeof states }) => (op === 'crosscheck' ? { items, sessions } : void (states = body.states!));
  const jev = { ask: async (_s: unknown, qs: Record<string, { instructions: Record<string, string> }>) => Object.fromEntries(Object.entries(qs).map(([k, q]) => [k, { noul: q.instructions.newer || q.instructions.later_summary ? 0.9 : 0 }])) };
  const r = await crossPhase({ call, jev, log: () => {} });
  expect(r.changed).toBe(2);
  expect(states.sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: 'd1', state: 'superseded' }, { id: 'o1', state: 'resolved' }]);
});

test('topics: a project\'s sessions are grouped together, settled ones keep their topic, headings come along', async () => {
  const rows = [
    { source: 'claude', id: 'a', title: 'Fix coupon retries', summary: 'Capped retries.', topic: 'Coupon Retry Bug', settled: false },
    { source: 'claude', id: 'b', title: 'Coupon test', summary: 'Added the regression test.', topic: 'Coupon Retry Cap Test', settled: false },
    { source: 'claude', id: 'c', title: 'Restyle checkout', summary: 'Sticky total.', topic: 'Checkout Styling', settled: true },
    { source: 'claude', id: 'd', title: 'Staging', summary: 'Vercel staging.', topic: 'Staging Setup', settled: false },
  ];
  const p = clusterPrompt('shop', rows);
  expect(p.startsWith(MARK)).toBe(true);
  expect(p).toContain('Established topics (keep these names');
  expect(p).toContain('[2] (Checkout Styling) Restyle checkout');
  expect(p).toContain('[0] (NEW) Fix coupon retries');
  expect(parseCluster('{"topics":[{"name":"Coupons","sessions":[0,1,1,9]}],"headings":{"0":"Capped coupon retries","7":"x"}}', 4)).toEqual({ topic: { 0: 'Coupons', 1: 'Coupons' }, heading: { 0: 'Capped coupon retries' } });
  expect(parseCluster('nope', 4)).toBeNull();

  let sent: { topic: string; heading?: string; id: string }[] = [];
  const call = async (op: string, body: { retopic?: typeof sent }) => (op === 'pending_cluster' ? { shop: rows, tiny: [{ ...rows[0], id: 't', topic: 'Only One' }] } : void (sent = [...sent, ...body.retopic!]));
  const run = async () => ({ text: '{"topics":[{"name":"Coupons","sessions":[0,1]},{"name":"Checkout Styling","sessions":[2]}],"headings":{"0":"Capped coupon retries","1":"Coupon retry test"}}' });
  const r = await clusterPhase({ call, run, log: () => {} });
  expect(r).toEqual({ projects: 2, sessions: 5 });
  const by = Object.fromEntries(sent.map((x) => [x.id, x]));
  expect(by.a).toMatchObject({ topic: 'Coupons', heading: 'Capped coupon retries' });
  expect(by.c.topic).toBe('Checkout Styling');
  expect(by.d.topic).toBe('Miscellaneous'); // the model left it out
  expect(by.t.topic).toBe('Only One'); // too small to group: unchanged
});

test('a watcher round labels only what is idle, new or grown; nothing else is touched or paid for', async () => {
  const seen: { op: string; idleMs?: number }[] = [];
  let pending = [session('a'), session('b')];
  let judgePending = false;
  const call = async (op: string, body: any) => {
    seen.push({ op, idleMs: body.idleMs });
    if (op === 'pending_write') return { sessions: pending, topics: {} };
    if (op === 'written') { pending = pending.filter((p) => !body.written.some((w: { id: string }) => w.id === p.id)); judgePending = true; return; }
    if (op === 'pending_cluster') return {};
    if (op === 'pending_judge') return judgePending ? ((judgePending = false), { sessions: [{ ...session('a'), summary: 's', topic: 'T', opening: 'o', ending: 'e', items: [] }], topics: { shop: { T: 1 } } }) : { sessions: [], topics: {} };
    if (op === 'crosscheck') return { items: [], sessions: [] };
    return;
  };
  const run = async () => ({ text: '{"summary":"s","topic":"T","decisions":[],"open":[]}', usd: 0.002, tokens: 800, ms: 3000 });
  const jev = { stats: { calls: 0, input: 0, output: 0, ms: 0 }, ask: async () => { jev.stats.calls++; jev.stats.input += 500; jev.stats.output += 100; jev.stats.ms += 400; return { kind: { choice: 'bug fix', confidence: 1 }, outcome: { choice: 'shipped', confidence: 1 }, topic: { choice: 'T', confidence: 1 } }; } };

  const r = await labelRound({ call, jevKey: 'k', jev, idleMs: 600_000, run, skip: new Set(['b']) });
  expect(seen.find((x) => x.op === 'pending_write')!.idleMs).toBe(600_000); // sessions still active are left for later
  expect(r).toMatchObject({ done: 1, failed: 0, judged: 1 }); // 'b' was skipped for failing repeatedly
  expect(roundLine(r)).toMatch(/labelled 1 new or grown sessions: Claude 3s 800 tokens.*Jev 1 calls 600 tokens 400 ms each, 1 judged/);

  // With nothing pending the round costs no Claude or Jev calls at all.
  pending = [];
  const idle = await labelRound({ call, jevKey: 'k', jev, idleMs: 600_000, run });
  expect(idle).toMatchObject({ done: 0, judged: 0 });
  expect(jev.stats.calls).toBe(1);
});

test('the cross-check in a round only compares what is fresh', async () => {
  const items = [
    { id: 'd1', created: 100, session: 's1', type: 'decision', project: 'shop', topic: 'T', at: 1, text: 'Retry coupon lookups forever', conf: 0.9 },
    { id: 'd2', created: 200, session: 's2', type: 'decision', project: 'shop', topic: 'T', at: 5, text: 'Cap coupon lookups retries at three', conf: 0.9 },
    { id: 'o1', created: 100, session: 's1', type: 'open', project: 'shop', topic: 'T', at: 1, text: 'Write coupon retry regression test', conf: 0.9 },
  ];
  const sessions = [{ id: 's2', project: 'shop', topic: 'T', at: 5, judged: 50, summary: 'Added the coupon retry regression test.' }];
  let asked = 0;
  const jev = { ask: async (_s: unknown, q: Record<string, unknown>) => ((asked += Object.keys(q).length), Object.fromEntries(Object.keys(q).map((k) => [k, { noul: 0.9 }]))) };
  const { crossPhase } = await import('../public/agent/atlas-history-label.mjs');
  const call = async (op: string) => (op === 'crosscheck' ? { items, sessions } : undefined);
  expect((await crossPhase({ call, jev, since: 150, log: () => {} })).pairs).toBe(1); // d2 is fresh; o1's later session was judged before `since`
  asked = 0;
  expect((await crossPhase({ call, jev, since: 0, log: () => {} })).pairs).toBe(2);
});
