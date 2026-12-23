/*
 * Labels for your history, run by atlas-history.mjs (`label`). No dependencies.
 *
 *   1. Writer: your own Claude (`claude -p`, on your subscription; a small model, no tools,
 *      nothing saved) reads a condensed session and writes a 2-3 line summary, a topic name,
 *      and the decisions and open work with the message each came from. Without Jev it also
 *      answers kind and outcome, so those filters work for everyone.
 *   2. Judge: Jev (TypeSafe AI, your own key) answers typed questions in one ~200 ms call per
 *      session: kind, outcome, which topic it belongs to, whether each decision is real and
 *      each open item still open. Near-duplicate topic names are merged the same way. With a
 *      key Jev's answers replace Claude's, including on sessions Claude labelled earlier.
 *   3. Cross-check: a newer decision that replaces an older one, and open work a later
 *      session finished. Only with Jev.
 *
 * Jev's answers carry a confidence. Unsure ones are flagged in KRNL OS, never hidden. Claude's
 * carry none.
 * Each step is resumable: the server knows which sessions still need it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const MARK = '[atlas-history-writer]';
const KINDS = {
  'feature build': 'building something new',
  'bug fix': 'finding and fixing something broken',
  'deploy/ops': 'deploying, infrastructure, servers, accounts, operations',
  research: 'investigating, comparing, learning, answering questions',
  'design/UI': 'visual design, layout, styling, user interface',
  'writing/content': 'writing copy, documents, messages, marketing',
  'setup/config': 'installing, configuring, connecting tools',
  review: 'reviewing, auditing or testing existing work',
  other: null,
};
const OUTCOMES = { shipped: 'the work was finished and delivered', abandoned: 'dropped without finishing', ongoing: 'clearly still in progress', unclear: null };
const SURE = 0.75; // Jev's yes needed to supersede or resolve something

const pool = async (items, n, fn) => {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
};
const words = (t) => new Set(String(t).toLowerCase().match(/[a-z0-9]{4,}/g) || []);
const overlap = (a, b) => {
  const [x, y] = [words(a), words(b)];
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (Math.min(x.size, y.size) || 1);
};

// ------------------------------------------------------------ the writer: your own Claude

const choices = (o) => Object.entries(o).map(([k, d]) => (d ? `"${k}" (${d})` : `"${k}"`)).join(', ');

/** `label`: also ask for kind and outcome, from the lists Jev chooses from, when there is no Jev to judge them. */
export function writerPrompt(s, topics = [], label = false) {
  return `${MARK}
Below is a condensed coding-assistant conversation from project "${s.project}" (${s.count} messages; the ones shown are numbered). Write for a personal search index. Reply with ONLY a JSON object:
{"summary": "2-3 short lines: what it was about and how it ended",
 "topic": "a 2-4 word Title Case topic name",${label ? `
 "kind": "what kind of work it mainly was, exactly one of: ${choices(KINDS)}",
 "outcome": "how it ended, exactly one of: ${choices(OUTCOMES)}",` : ''}
 "decisions": [{"n": <number of the message where it was decided>, "text": "the decision, one sentence"}],
 "open": [{"n": <number>, "text": "work explicitly left undone or for later, one sentence"}]}
At most 5 decisions and 5 open items; empty arrays when there are none. Never invent anything.
${topics.length ? `Topics already in use in this project: ${topics.join('; ')}. Reuse one exactly if the conversation fits it; otherwise make a new one.\n` : ''}
${s.messages.map((m) => `[${m.seq}] ${m.role}: ${m.text.replace(/\s+/g, ' ')}`).join('\n')}`;
}

/** `label`: read kind and outcome too. Only when they were asked for, so Claude's never stand in for Jev's. */
export function parseWriter(text, seqs, label = false) {
  const raw = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!raw) return null;
  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof o.summary !== 'string' || typeof o.topic !== 'string') return null;
  const near = (n) => seqs.reduce((b, s) => (Math.abs(s - n) < Math.abs(b - n) ? s : b), seqs[0] ?? 0);
  const items = (a, type) => (Array.isArray(a) ? a : []).filter((x) => typeof x?.text === 'string').slice(0, 5).map((x) => ({ type, seq: near(Number(x.n) || 0), text: x.text }));
  // Kind and outcome only as a pair, and only from the lists. Asked for and not given, the answer fails, so the session
  // is asked again next round rather than saved with no labels and never picked up again.
  const paired = Object.hasOwn(KINDS, o.kind) && Object.hasOwn(OUTCOMES, o.outcome);
  if (label && !paired) return null;
  const labels = label ? { kind: o.kind, outcome: o.outcome } : {};
  return { summary: o.summary.trim(), topic: o.topic.trim().replace(/^["']|["']$/g, ''), ...labels, items: [...items(o.decisions, 'decision'), ...items(o.open, 'open')] };
}

/** One call to `claude -p`: small model, thinking off, no tools, no MCP, no memory files, nothing persisted. */
export function runClaude(prompt, { model = 'haiku', bin = 'claude' } = {}) {
  const cwd = path.join(os.tmpdir(), 'atlas-history-writer');
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--setting-sources', '', '--system-prompt', 'You label coding conversations for a search index. Reply with JSON only.'], {
      cwd,
      env: { ...process.env, MAX_THINKING_TOKENS: '0', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`cannot run ${bin}: ${e.message}`)));
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out);
        if (r.is_error) throw new Error(r.result || 'claude reported an error');
        resolve({ text: r.result || '', usd: r.total_cost_usd || 0, tokens: (r.usage?.input_tokens || 0) + (r.usage?.output_tokens || 0), ms: r.duration_ms || 0 });
      } catch (e) {
        reject(new Error(`claude -p failed: ${(err || out || e.message).slice(0, 200)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

/** `label`: Claude answers kind and outcome too (when there is no Jev). */
/** A hub from before KOB-57 refuses kind and outcome in `written`, and would drop the summaries with them: when it says
 *  so, they are sent again without. */
export async function sendWritten(call, written) {
  try {
    return await call('written', { written });
  } catch (e) {
    if (!written.some((w) => w.kind) || !/no field "(kind|outcome)"/.test(String(e?.message))) throw e;
    return await call('written', { written: written.map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => k !== 'kind' && k !== 'outcome'))) });
  }
}

export async function writePhase({ call, limit = 1e9, concurrency = 3, run = runClaude, idleMs = 0, skip = new Set(), label = false, log = console.log }) {
  const stat = { done: 0, failed: 0, usd: 0, tokens: 0, ms: 0, failedIds: [] };
  const tried = new Set();
  while (stat.done + stat.failed < limit) {
    const { sessions, topics } = await call('pending_write', { limit: Math.min(20, limit - stat.done - stat.failed + skip.size), idleMs });
    const batch = sessions.filter((s) => !tried.has(s.id) && !skip.has(s.id)).slice(0, limit - stat.done - stat.failed);
    if (!batch.length) break;
    const written = [];
    await pool(batch, concurrency, async (s) => {
      tried.add(s.id);
      try {
        const r = await run(writerPrompt(s, topics[s.project] || [], label));
        const w = parseWriter(r.text, s.messages.map((m) => m.seq), label);
        if (!w) throw new Error(label ? 'no summary, or no kind and outcome from the lists' : 'unparseable answer');
        written.push({ source: s.source, id: s.id, count: s.count, ...w });
        Object.assign(stat, { done: stat.done + 1, usd: stat.usd + r.usd, tokens: stat.tokens + r.tokens, ms: stat.ms + r.ms });
      } catch (e) {
        stat.failed++;
        stat.failedIds.push(s.id);
        log(`  writer skipped "${s.title.slice(0, 40)}": ${e.message}`);
      }
    });
    if (written.length) await sendWritten(call, written);
    log(`  wrote ${stat.done} summaries${stat.failed ? `, ${stat.failed} failed` : ''}`);
  }
  return stat;
}

// ------------------------------------------------------------ topics: group a project's sessions together

export function clusterPrompt(project, rows) {
  const max = Math.min(14, Math.max(2, Math.round(rows.length / 4)));
  const settled = [...new Set(rows.filter((r) => r.settled).map((r) => r.topic))];
  return `${MARK}
These are the conversations from project "${project}". Group them into topics and give each a heading. Reply with ONLY a JSON object:
{"topics": [{"name": "Title Case, 2-4 words", "sessions": [<ids>]}], "headings": {"<id>": "3-8 words saying what was done"}}
Rules: every id belongs to exactly one topic; at most ${max} topics, each with several sessions where possible; a session that fits nowhere goes in "Miscellaneous". Headings say what the work was, not how the chat opened.${settled.length ? `\nEstablished topics (keep these names, and keep a session in its established topic unless it is clearly wrong): ${settled.join('; ')}.` : ''}
Sessions marked NEW have no settled topic yet.

${rows.map((r, i) => `[${i}] ${r.settled ? `(${r.topic})` : '(NEW)'} ${r.title} | ${r.summary}`).join('\n')}`;
}

export function parseCluster(text, n) {
  const raw = /\{[\s\S]*\}/.exec(text)?.[0];
  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(o.topics)) return null;
  const topic = {};
  for (const t of o.topics) if (typeof t?.name === 'string') for (const i of Array.isArray(t.sessions) ? t.sessions : []) if (Number.isInteger(i) && i >= 0 && i < n && !(i in topic)) topic[i] = t.name.trim();
  const heading = {};
  for (const [i, h] of Object.entries(o.headings || {})) if (typeof h === 'string' && +i >= 0 && +i < n) heading[i] = h.trim();
  return { topic, heading };
}

/** Group each project's sessions into a few named topics, and give every session a short heading. */
export async function clusterPhase({ call, run = runClaude, concurrency = 2, log = console.log }) {
  const projects = Object.entries(await call('pending_cluster', {}));
  const stat = { projects: 0, sessions: 0 };
  await pool(projects, concurrency, async ([project, rows]) => {
    const results = [];
    let grouped = null;
    if (rows.length >= 3) {
      try {
        grouped = parseCluster((await run(clusterPrompt(project, rows))).text, rows.length);
      } catch (e) {
        log(`  topics skipped for ${project}: ${e.message}`);
        return;
      }
      if (!grouped) return log(`  topics skipped for ${project}: unparseable answer`);
    }
    rows.forEach((r, i) => results.push({ source: r.source, id: r.id, topic: grouped?.topic[i] || (r.settled || !grouped ? r.topic || 'Miscellaneous' : 'Miscellaneous'), ...(grouped?.heading[i] ? { heading: grouped.heading[i] } : {}) }));
    await call('retopic', { retopic: results });
    stat.projects++;
    stat.sessions += results.length;
  });
  log(`  grouped ${stat.sessions} sessions in ${stat.projects} projects`);
  return stat;
}

// ------------------------------------------------------------ the judge: Jev

export function jevClient(key, stats = { calls: 0, input: 0, output: 0, ms: 0 }) {
  const ask = async (state, questions) => {
    for (let attempt = 1; ; attempt++) {
      const t = Date.now();
      const res = await fetch('https://api.typesafe.ai/v1/systemone', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ state, model: 'jev-latest', questions }),
        signal: AbortSignal.timeout(60_000),
      }).catch((e) => ({ ok: false, status: 0, text: async () => e.message }));
      const body = res.ok ? await res.json() : null;
      if (body) {
        Object.assign(stats, { calls: stats.calls + 1, input: stats.input + (body.usage?.input_tokens || 0), output: stats.output + (body.usage?.output_tokens || 0), ms: stats.ms + (Date.now() - t) });
        return body.answers;
      }
      if (res.status && res.status < 500 && res.status !== 429) throw new Error(`Jev refused (HTTP ${res.status}): ${(await res.text()).slice(0, 160)}. A TypeSafe key with access to jev-latest is needed.`);
      if (attempt >= 4) throw new Error(`Jev unreachable (HTTP ${res.status})`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  };
  return { ask, stats };
}

/** Merge near-duplicate topic names within each project: candidate pairs by shared words, confirmed by Jev. */
export async function canonicalTopics(topics, jev) {
  const canon = {};
  for (const [project, names] of Object.entries(topics)) {
    const list = Object.keys(names);
    const parent = Object.fromEntries(list.map((n) => [n, n]));
    const find = (n) => (parent[n] === n ? n : (parent[n] = find(parent[n])));
    const pairs = [];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (overlap(list[i], list[j]) >= 0.34 || list[i].toLowerCase().includes(list[j].toLowerCase()) || list[j].toLowerCase().includes(list[i].toLowerCase())) pairs.push([list[i], list[j]]);
    for (let i = 0; i < pairs.length; i += 40) {
      const chunk = pairs.slice(i, i + 40);
      const answers = await jev.ask({ project }, Object.fromEntries(chunk.map(([a, b], k) => [`p${k}`, { type: 'noul', instructions: { a, b, question: 'Are `a` and `b` two names for the same subject of work within one software project?' } }])));
      chunk.forEach(([a, b], k) => answers[`p${k}`].noul >= 0.8 && (parent[find(a)] = find(b)));
    }
    const groups = {};
    for (const n of list) (groups[find(n)] ||= []).push(n);
    for (const g of Object.values(groups)) {
      const best = g.sort((a, b) => names[b] - names[a] || a.length - b.length)[0];
      for (const n of g) (canon[project] ||= {})[n] = best;
    }
  }
  return canon;
}

export function judgeQuestions(s, topics) {
  const q = {
    kind: { type: 'choice', instructions: 'What kind of work was this conversation mainly about?', criteria: KINDS },
    outcome: { type: 'choice', instructions: 'How did the conversation end, judging by `ending`?', criteria: OUTCOMES },
    topic: { type: 'choice', instructions: 'Which of these topics does this conversation belong to?', criteria: { ...Object.fromEntries(topics.map((t) => [t, null])), none: 'none of the topics fit' } },
  };
  s.items.forEach((i, k) => {
    q[`i${k}`] = i.type === 'decision'
      ? { type: 'noul', instructions: { item: i.text, question: 'Is `item` an actual decision that was made (chosen or agreed), rather than a suggestion, an option, or a hypothetical?' } }
      : { type: 'noul', instructions: { item: i.text, question: 'Judging by `ending`, is the work in `item` still not done at the end of the conversation?' } };
  });
  return q;
}

export async function judgePhase({ call, jev, limit = 1e9, concurrency = 4, log = console.log }) {
  let done = 0;
  const seen = new Set();
  while (done < limit) {
    const { sessions, topics } = await call('pending_judge', { limit: Math.min(20, limit - done) });
    const batch = sessions.filter((s) => !seen.has(s.id));
    if (!batch.length) break;
    const canon = await canonicalTopics(topics, jev);
    const judged = [];
    await pool(batch, concurrency, async (s) => {
      seen.add(s.id);
      const map = canon[s.project] || {};
      const mine = map[s.topic] || s.topic;
      const choices = [...new Set(Object.values(map))].slice(0, 200);
      const state = { project: s.project, title: s.title, summary: s.summary, opening: s.opening, ending: s.ending };
      try {
        const a = await jev.ask(state, judgeQuestions(s, choices.length ? choices : [mine]));
        const picked = a.topic.choice !== 'none' && a.topic.confidence >= 0.5 ? a.topic.choice : mine;
        judged.push({
          source: s.source, id: s.id, kind: a.kind.choice, outcome: a.outcome.choice, topic: picked,
          conf: { kind: a.kind.confidence, outcome: a.outcome.confidence, topic: picked === mine && a.topic.choice === 'none' ? 0.5 : a.topic.confidence },
          items: s.items.map((it, k) => ({ id: it.id, conf: a[`i${k}`].noul, ...(it.type === 'open' && a[`i${k}`].noul < 0.25 ? { state: 'resolved' } : {}) })),
        });
      } catch (e) {
        if (/refused/.test(e.message)) throw e;
        log(`  judge skipped "${s.title.slice(0, 40)}": ${e.message}`);
      }
    });
    if (judged.length) await call('judged', { judged });
    done += batch.length;
    log(`  judged ${done} sessions`);
  }
  return done;
}

/** Newer decisions that replace older ones, and open work that a later session finished. */
export async function crossPhase({ call, jev, since = 0, log = console.log }) {
  const { items, sessions } = await call('crosscheck', {});
  const qs = [];
  const live = items.filter((i) => !i.state && i.conf >= 0.5);
  const groups = {};
  for (const i of live.filter((x) => x.type === 'decision')) (groups[`${i.project}|${i.topic}`] ||= []).push(i);
  for (const g of Object.values(groups)) {
    g.sort((a, b) => a.at - b.at);
    g.forEach((newer, k) => g.slice(Math.max(0, k - 3), k).filter((o) => o.session !== newer.session && (!since || newer.created >= since) && overlap(o.text, newer.text) >= 0.15).forEach((older) => qs.push({ id: older.id, state: 'superseded', q: { type: 'noul', instructions: { older: older.text, newer: newer.text, question: 'Does `newer` replace, reverse or contradict `older`, so that `older` no longer holds?' } } })));
  }
  for (const o of live.filter((x) => x.type === 'open')) {
    sessions.filter((s) => s.project === o.project && s.topic === o.topic && s.at > o.at && s.id !== o.session && (!since || s.judged >= since)).sort((a, b) => a.at - b.at).slice(0, 3)
      .forEach((later) => qs.push({ id: o.id, state: 'resolved', q: { type: 'noul', instructions: { open_item: o.text, later_summary: later.summary, question: 'Does `later_summary` show that `open_item` was completed?' } } }));
  }
  const states = new Map();
  for (let i = 0; i < qs.length; i += 40) {
    const chunk = qs.slice(i, i + 40);
    const a = await jev.ask({ task: 'compare notes from one person\'s work history' }, Object.fromEntries(chunk.map((x, k) => [`c${k}`, x.q])));
    chunk.forEach((x, k) => a[`c${k}`].noul >= SURE && states.set(x.id, x.state));
  }
  if (states.size) await call('item_states', { states: [...states].map(([id, state]) => ({ id, state })) });
  log(`  cross-checked ${qs.length} pairs: ${states.size} decisions superseded or open items resolved`);
  return { pairs: qs.length, changed: states.size };
}

// ------------------------------------------------------------ the watcher's rounds

/** One round of labelling for the watcher: only sessions that are new or have grown and been quiet for `idleMs`,
 *  a bounded batch, one line of stats. Nothing unchanged is touched. */
export async function labelRound({ call, jevKey, idleMs, model = 'haiku', batch = 12, skip = new Set(), run = (p) => runClaude(p, { model }), jev = jevKey && jevClient(jevKey) }) {
  const t0 = Date.now();
  const quiet = () => {};
  const w = await writePhase({ call, limit: batch, concurrency: 2, run, idleMs, skip, label: !jev, log: quiet });
  const g = w.done ? await clusterPhase({ call, run, concurrency: 2, log: quiet }) : { projects: 0, sessions: 0 };
  let judged = 0;
  let cross = { pairs: 0, changed: 0 };
  if (jev) {
    judged = await judgePhase({ call, jev, limit: 40, log: quiet });
    if (judged) cross = await crossPhase({ call, jev, since: t0 - 120_000, log: quiet });
  }
  return { ...w, grouped: g.sessions, judged, cross, jev: jev?.stats, seconds: (Date.now() - t0) / 1000 };
}

export const roundLine = (r) =>
  `labelled ${r.done} new or grown sessions: Claude ${Math.round(r.ms / 1000)}s ${r.tokens} tokens (~$${r.usd.toFixed(3)} list)${r.failed ? `, ${r.failed} failed` : ''}; ${r.grouped} regrouped; ` +
  (r.jev ? `Jev ${r.jev.calls} calls ${r.jev.input + r.jev.output} tokens ${r.jev.calls ? Math.round(r.jev.ms / r.jev.calls) : 0} ms each, ${r.judged} judged, ${r.cross.pairs} pairs checked (${r.cross.changed} changed)` : 'no TypeSafe key: kind and outcome from Claude, Jev skipped') +
  `; ${r.seconds.toFixed(0)}s`;
