/* Live-update notices the core leaves out (cutover work package 10).

   After a call each backend says which tables it read (`deps`, which decide when an open window runs a
   query again) and which it wrote (`writes`, the notices other windows hear). run.mjs keeps both sides'
   lists, as `reads a,b; writes c,d`, on every call where they differ. The core may name more: its own
   tables (deviceSignIns, docUpdates, docEdits) and finer topics. A table today's backend names that the
   core does not is a window that may go stale on the core, so the gate fails on it unless notices.json
   lists that call and those tables with the reason they are not a gap.

   The core keeps the editor's copy of a page in docUpdates where today's backend has the
   prosemirrorSync component's tables, so those count as docUpdates.

   It compares tables, not topics: a core that noted a table under another scope (ws: where writes go to
   global:, say) would pass here. The core's own tests check the scope where it matters (mcp_oauth). */

/** A table as the core names it. */
export const asCore = (table) => (table.startsWith('prosemirrorSync/') ? 'docUpdates' : table);

/** `reads a,b; writes c,d` as two sets of tables, as the core names them. */
export function tablesIn(text) {
  const m = /^reads (.*); writes (.*)$/.exec(text ?? '');
  if (!m) throw new Error(`not a list of tables: ${JSON.stringify(text)}`);
  const set = (list) => new Set(list.split(',').filter(Boolean).map(asCore));
  return { reads: set(m[1]), writes: set(m[2]) };
}

/** The tables today's backend named and the core did not, as `reads:t` and `writes:t`, sorted. */
export function leftOut(tables) {
  if (!tables) return [];
  const ts = tablesIn(tables.ts);
  const rust = tablesIn(tables.rust);
  return ['reads', 'writes'].flatMap((kind) => [...ts[kind]].filter((t) => !rust[kind].has(t)).map((t) => `${kind}:${t}`)).sort();
}

/** notices.json: each listed call, with the tables it may leave out and the reason. A call is listed as
 *  `<script> <function> #n: reads:t, writes:u`. */
export function readNotices(list, file = 'notices.json') {
  if (typeof list?.notices !== 'object' || list.notices === null || Array.isArray(list.notices)) throw new Error(`${file} has no "notices" object of reasons`);
  const calls = new Map();
  for (const [reason, group] of Object.entries(list.notices)) {
    if (typeof group?.why !== 'string' || !group.why.trim()) throw new Error(`${file}: ${reason} says nothing about why its calls leave notices out`);
    if (!Array.isArray(group.calls) || !group.calls.length) throw new Error(`${file}: ${reason} has no list of calls`);
    for (const entry of group.calls) {
      const m = typeof entry === 'string' ? /^(\S+ \S+ #[1-9]\d*): ((?:reads|writes):\S+(?:, (?:reads|writes):\S+)*)$/.exec(entry) : null;
      if (!m) throw new Error(`${file}: ${JSON.stringify(entry)} is not a call and its tables, such as "channels channels:update #2: writes:channels"`);
      if (calls.has(m[1])) throw new Error(`${file}: ${m[1]} is listed twice`);
      calls.set(m[1], { reason, tables: m[2].split(', ').sort() });
    }
  }
  return calls;
}

/** What the gate says about notices: calls that leave out a table not listed for them (`unlisted`),
 *  listed calls that no longer leave out exactly their tables (`stale`), and listed calls the run did not
 *  make (`notMade`). `made` maps each call's name to its report entry. */
export function checkNotices(made, listed) {
  const unlisted = [];
  const stale = [];
  for (const [name, r] of made) {
    const out = leftOut(r.tables);
    const entry = listed.get(name);
    const allowed = new Set(entry?.tables ?? []);
    const extra = out.filter((t) => !allowed.has(t));
    if (extra.length) unlisted.push({ name, tables: extra, by: r.by });
    if (entry && entry.tables.some((t) => !out.includes(t))) stale.push({ name, reason: entry.reason, tables: entry.tables, now: out });
  }
  const notMade = [...listed].filter(([name]) => !made.has(name)).map(([name, e]) => ({ name, reason: e.reason }));
  return { unlisted, stale, notMade };
}
