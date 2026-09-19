/* Atlas — workspace core.
 *
 * Projects, tasks, messages and agent check-ins live in one append-only log,
 * ~/Atlas/.workspace/log.jsonl, one event per line. State is whatever replaying
 * the log gives you. Same shape as a board's history.jsonl and for the same
 * reason: the app, several agents and a sync loop all write to it, and appends
 * interleave safely where rewrites of a shared JSON file do not.
 *
 * This file is the only place that knows how an event becomes state. It is pure,
 * has no dependencies, and is loaded by both the app (classic script) and the
 * MCP server (imported for its side effect), so the two cannot drift apart.
 *
 *   { t, by, ev: 'task.put'|'project.put'|'msg.put'|'run.put', id, patch }   upsert, shallow merge
 *   { t, by, ev: 'task.del'|'project.del'|'msg.del', id }
 *   { t, by, ev: 'agent.ping', agent, doing, runner? }
 *   { t, ev: 'snapshot', state }                                   compaction
 */

(function () {
  const KINDS = { task: 'tasks', project: 'projects', msg: 'messages', run: 'runs' };

  const TASK_STATUS = ['todo', 'doing', 'blocked', 'done'];
  const PROJECT_STATUS = ['active', 'paused', 'done', 'archived'];
  const MSG_KINDS = ['note', 'status', 'question', 'result'];
  const RUN_STATUS = ['queued', 'running', 'done', 'failed', 'cancelled'];

  function empty() {
    return { tasks: {}, projects: {}, messages: {}, runs: {}, agents: {}, rev: 0 };
  }

  function id(prefix) {
    const r = Math.random().toString(36).slice(2, 8);
    return (prefix || 'x') + '_' + Date.now().toString(36) + r;
  }

  /** Apply one event in place and return the state. Unknown events are ignored,
   *  so an older app reading a newer log degrades instead of failing. */
  function reduce(state, e) {
    if (!e || !e.ev) return state;
    state.rev++;
    if (e.ev === 'snapshot') {
      const rev = state.rev;
      Object.assign(state, empty(), e.state || {});
      state.rev = rev;
      return state;
    }
    if (e.ev === 'agent.ping') {
      // `runner` marks an agent a device can start on request, so it can be summoned while idle.
      if (e.agent) state.agents[e.agent] = { agent: e.agent, doing: e.doing || '', t: e.t, runner: !!e.runner };
      return state;
    }
    const [kind, verb] = e.ev.split('.');
    const bucket = state[KINDS[kind]];
    if (!bucket || !e.id) return state;
    if (verb === 'del') { delete bucket[e.id]; return state; }
    if (verb !== 'put') return state;

    const prev = bucket[e.id];
    const next = Object.assign({}, prev || { id: e.id, created: e.t, by: e.by }, e.patch || {});
    next.id = e.id;
    next.updated = e.t;
    if (kind === 'task') {
      if (!TASK_STATUS.includes(next.status)) next.status = 'todo';
      if (next.status === 'done' && !(prev && prev.status === 'done')) next.doneAt = e.t;
      if (next.status !== 'done') delete next.doneAt;
    }
    if (kind === 'project' && !PROJECT_STATUS.includes(next.status)) next.status = 'active';
    if (kind === 'msg' && !MSG_KINDS.includes(next.kind)) next.kind = 'note';
    if (kind === 'run' && !RUN_STATUS.includes(next.status)) next.status = 'queued';
    for (const k of Object.keys(next)) if (next[k] === null) delete next[k];
    bucket[e.id] = next;
    return state;
  }

  function parse(text) {
    const out = [];
    for (const line of String(text || '').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* a torn last line is not fatal */ }
    }
    return out;
  }

  function replay(text) {
    const state = empty();
    for (const e of parse(text)) reduce(state, e);
    return state;
  }

  /** Build an event. `by` is 'me', an agent name, or a collaborator's display name. */
  function event(by, ev, fields) {
    return Object.assign({ t: Date.now(), by: by || 'me', ev }, fields || {});
  }

  // ---------------------------------------------------------------- selectors

  // Local, not UTC: in IST the UTC date is yesterday until 05:30.
  const today = () => {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };
  const list = o => Object.values(o);

  const sel = {
    tasks(state, f = {}) {
      return list(state.tasks).filter(t =>
        (f.projectId === undefined || (t.projectId || null) === f.projectId) &&
        (f.status === undefined || [].concat(f.status).includes(t.status)) &&
        (f.assignee === undefined || (t.assignee || 'me') === f.assignee) &&
        (f.open === undefined || (t.status !== 'done') === f.open)
      ).sort(sel.taskOrder);
    },
    taskOrder(a, b) {
      const d = (a.status === 'done') - (b.status === 'done');
      if (d) return d;
      if ((a.due || '9') !== (b.due || '9')) return (a.due || '9') < (b.due || '9') ? -1 : 1;
      if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
      return (a.order ?? a.created) - (b.order ?? b.created);
    },
    /** Open tasks that are due today or earlier, or being worked on. */
    today(state) {
      const d = today();
      return sel.tasks(state, { open: true }).filter(t => (t.due && t.due <= d) || t.status === 'doing');
    },
    messages(state, channel) {
      return list(state.messages)
        .filter(m => channel === undefined || (m.channel || 'general') === channel)
        .sort((a, b) => a.created - b.created);
    },
    /** What is waiting on Rohit: unresolved messages flagged needsReply that he did not write. */
    needsMe(state) {
      return list(state.messages)
        .filter(m => m.needsReply && !m.resolved && m.by !== 'me')
        .sort((a, b) => b.created - a.created);
    },
    /** What is waiting on a given agent: unresolved messages addressed to it. */
    forAgent(state, agent) {
      return list(state.messages)
        .filter(m => !m.resolved && m.to === agent)
        .sort((a, b) => a.created - b.created);
    },
    replies(state, msgId) {
      return list(state.messages).filter(m => m.replyTo === msgId).sort((a, b) => a.created - b.created);
    },
    projects(state, includeArchived) {
      return list(state.projects)
        .filter(p => includeArchived || p.status !== 'archived')
        .sort((a, b) => (a.order ?? a.created) - (b.order ?? b.created));
    },
    runs(state, f = {}) {
      return list(state.runs || {}).filter(r =>
        (f.to === undefined || r.to === f.to) &&
        (f.taskId === undefined || r.taskId === f.taskId) &&
        (f.status === undefined || [].concat(f.status).includes(r.status))
      ).sort((a, b) => a.created - b.created);
    },
    /** Agents a device has offered to start on request. One whose device has gone
     *  quiet can still be asked; the run waits for it, so it is listed, not hidden. */
    summonable(state, now = Date.now()) {
      return list(state.agents)
        .filter(a => a.runner && now - a.t < 14 * 86400000)
        .map(a => Object.assign({}, a, { online: now - a.t < 180000 }))
        .sort((a, b) => b.online - a.online || (a.agent < b.agent ? -1 : 1));
    },
    progress(state, projectId) {
      const ts = list(state.tasks).filter(t => t.projectId === projectId);
      return { total: ts.length, done: ts.filter(t => t.status === 'done').length };
    },
  };

  const WorkCore = { empty, id, reduce, parse, replay, event, sel, today, TASK_STATUS, PROJECT_STATUS, MSG_KINDS, RUN_STATUS };
  globalThis.WorkCore = WorkCore;
  if (typeof module !== 'undefined' && module.exports) module.exports = WorkCore;
})();
