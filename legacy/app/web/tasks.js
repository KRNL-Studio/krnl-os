/* Atlas — the Tasks screen and the Project page.
 *
 * Two screens, one list. Everything a task has is edited on the row it is on:
 * the title in place, every other field in a popover hung off its chip. Nothing
 * here opens a form, because a form is a thing you put off.
 *
 * The list redraws by patching. An agent writing to the log fires onWork, and
 * onWork must not cost you the word you were typing, the caret, the row you had
 * open or where you had scrolled to — so rows are keyed, reconciled in place,
 * and a row that holds the focus is left entirely alone until focus leaves it.
 *
 * Long lists are cut, not virtualised: a group renders its first slice and says
 * how many more there are. Two thousand tasks is then two thousand objects in
 * memory and a few hundred rows in the document, which is the part that costs.
 */

(function () {
  'use strict';

  const E = s => UI.esc(s);
  const S = () => Work.state;
  const capture = t => (UI.parseCapture || window.parseCapture)(t);

  const STATUS = ['todo', 'doing', 'blocked', 'done'];
  const STATUS_LABEL = { todo: 'To do', doing: 'Doing', blocked: 'Blocked', done: 'Done' };
  const PROJECT_STATUS_LABEL = { active: 'Active', paused: 'Paused', done: 'Done', archived: 'Archived' };
  const RUN_LABEL = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled' };

  /* How much of a group is drawn before it says "and N more". Done is capped
     harder: it is history, and history is not what the screen is for. */
  const SLICE = 60, SLICE_DONE = 20, SLICE_STEP = 200;

  // ------------------------------------------------------------------ people

  const orderOf = t => (t.order ?? t.created ?? 0);
  const isMine = a => !a || a === 'me';
  const projectOf = id => (id && S().projects[id]) || null;
  /* A projectId pointing at a project that no longer exists — deleted on another
     device, most likely — must not make the task disappear. It is loose. */
  const homeless = t => !projectOf(t.projectId);

  function initials(name) {
    const s = String(name || '').replace(/^@/, '').trim();
    if (!s || s === 'me') return 'R';
    const parts = s.split(/[\s\-_.@]+/).filter(Boolean);
    if (parts.length > 1) return (parts[0][0] + parts[1][0]).toUpperCase();
    return s.slice(0, 2).toUpperCase();
  }
  const whoLabel = a => (isMine(a) ? 'Me' : a);
  const whoClass = a => (isMine(a) ? 'me' : a[0] === '@' ? 'guest' : 'agent');

  /** Everyone the workspace has heard of: agents that have checked in or hold
   *  work, and collaborators who have said or been given something. */
  function people() {
    const st = S(), agents = new Set(Object.keys(st.agents || {})), guests = new Set();
    const note = n => { if (!n || n === 'me') return; (n[0] === '@' ? guests : agents).add(n); };
    for (const t of Object.values(st.tasks)) { note(t.assignee); note(t.by); }
    for (const m of Object.values(st.messages)) { note(m.by); note(m.to); }
    for (const r of Object.values(st.runs || {})) note(r.to);
    return { agents: [...agents].sort(), guests: [...guests].sort() };
  }

  /** The run that speaks for a task: the live one, else the most recent. */
  function runFor(id) {
    const rs = Work.sel.runs(S(), { taskId: id });
    if (!rs.length) return null;
    return rs.filter(r => r.status === 'running' || r.status === 'queued').pop() || rs[rs.length - 1];
  }

  // ------------------------------------------------------------------ popover
  //
  // UI.menu covers a list of labels. These need a field in them — a date, a name,
  // a prompt — so they use the same .pop furniture with their own lifecycle.

  let popEl = null, popAway = null, popKey = null;

  function killPop() {
    if (popAway) removeEventListener('pointerdown', popAway, true);
    if (popKey) removeEventListener('keydown', popKey, true);
    popAway = popKey = null;
    if (popEl) {
      const host = document.getElementById('popover');
      host.hidden = true; host.innerHTML = '';
      popEl = null;
    }
  }

  function place(el, anchor) {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    let x = Math.min(r.left, innerWidth - w - 10);
    let y = r.bottom + 5;
    if (y + h > innerHeight - 10) y = Math.max(10, r.top - h - 5);
    el.style.left = Math.max(10, x) + 'px';
    el.style.top = y + 'px';
  }

  function pop(anchor, html, wire) {
    killPop();
    const host = document.getElementById('popover');
    host.innerHTML = '';
    host.hidden = false;
    const el = UI.h(`<div class="pop tpop">${html}</div>`);
    host.appendChild(el);
    place(el, anchor);
    popEl = el;
    popAway = e => { if (!el.contains(e.target)) killPop(); };
    popKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); killPop(); } };
    setTimeout(() => { addEventListener('pointerdown', popAway, true); addEventListener('keydown', popKey, true); }, 0);
    wire && wire(el, killPop);
    return el;
  }

  const popRow = (label, opts = {}) =>
    `<button class="popitem ${opts.danger ? 'danger' : ''} ${opts.on ? 'on' : ''}" data-v="${E(opts.v ?? label)}">
       ${opts.dot ? `<span class="pdot ${opts.dot}"></span>` : ''}
       <span>${E(label)}</span>${opts.hint ? `<i>${E(opts.hint)}</i>` : ''}</button>`;

  function onPick(el, fn) {
    el.addEventListener('click', e => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      killPop();
      fn(b.dataset.v);
    });
  }

  // ------------------------------------------------------------------ editors

  function dueMenu(anchor, ids) {
    const set = d => ids.forEach(id => Work.put('task', id, { due: d }));
    const t = UI.today();
    const cur = ids.length === 1 ? S().tasks[ids[0]]?.due : null;
    const el = pop(anchor, `
      ${popRow('Today', { v: t, on: cur === t, hint: UI.day(t) })}
      ${popRow('Tomorrow', { v: UI.addDays(t, 1) })}
      ${popRow('Next week', { v: UI.addDays(t, 7) })}
      <div class="popsep"></div>
      <div class="popfield"><input type="date" class="inp sm" value="${E(cur || '')}"></div>
      ${cur ? `<div class="popsep"></div>${popRow('Clear', { v: '', danger: true })}` : ''}`);
    onPick(el, v => set(v || null));
    const d = el.querySelector('input[type=date]');
    d.addEventListener('change', () => { const v = d.value; killPop(); set(v || null); });
  }

  function assigneeMenu(anchor, ids) {
    const set = a => ids.forEach(id => Work.put('task', id, { assignee: a }));
    const cur = ids.length === 1 ? (S().tasks[ids[0]]?.assignee || 'me') : null;
    const { agents, guests } = people();
    const draw = q => {
      const s = q.toLowerCase();
      const hit = n => !s || n.toLowerCase().includes(s);
      const a = agents.filter(hit), g = guests.filter(hit);
      let out = '';
      if (hit('me')) out += popRow('Me', { v: 'me', on: cur === 'me', dot: 'me' });
      if (a.length) out += `<div class="popsep"></div>` + a.map(n => popRow(n, { v: n, on: cur === n, dot: 'agent' })).join('');
      if (g.length) out += `<div class="popsep"></div>` + g.map(n => popRow(n, { v: n, on: cur === n, dot: 'guest' })).join('');
      const typed = q.trim();
      if (typed && !a.includes(typed) && !g.includes(typed) && typed.toLowerCase() !== 'me')
        out += `<div class="popsep"></div>` + popRow('Assign to “' + typed + '”', { v: typed });
      return out || '<div class="popnone">Nobody by that name</div>';
    };
    const el = pop(anchor, `
      <div class="popfield"><input class="inp sm" placeholder="Who?" spellcheck="false"></div>
      <div class="poplist">${draw('')}</div>`);
    const input = el.querySelector('input'), list = el.querySelector('.poplist');
    input.addEventListener('input', () => { list.innerHTML = draw(input.value); });
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = list.querySelector('[data-v]');
      const v = input.value.trim();
      if (first && (!v || first.dataset.v === v)) { killPop(); set(first.dataset.v); }
      else if (v) { killPop(); set(v); }
    });
    onPick(el, set);
    input.focus();
  }

  function projectMenu(anchor, ids) {
    const set = p => ids.forEach(id => Work.put('task', id, { projectId: p }));
    const cur = ids.length === 1 ? (S().tasks[ids[0]]?.projectId || null) : null;
    const all = Work.sel.projects(S(), true);
    const draw = q => {
      const s = q.trim().toLowerCase();
      const hits = all.filter(p => !s || p.name.toLowerCase().includes(s));
      let out = popRow('No project', { v: '', on: !cur });
      if (hits.length) out += '<div class="popsep"></div>' +
        hits.map(p => popRow(p.name, { v: p.id, on: cur === p.id, hint: p.status === 'active' ? '' : PROJECT_STATUS_LABEL[p.status] })).join('');
      if (s && !hits.some(p => p.name.toLowerCase() === s))
        out += '<div class="popsep"></div>' + popRow('New project “' + q.trim() + '”', { v: '+' + q.trim() });
      return out;
    };
    const el = pop(anchor, `
      <div class="popfield"><input class="inp sm" placeholder="Project" spellcheck="false"></div>
      <div class="poplist">${draw('')}</div>`);
    const input = el.querySelector('input'), list = el.querySelector('.poplist');
    input.addEventListener('input', () => { list.innerHTML = draw(input.value); });
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = list.querySelector('[data-v]');
      if (first) { killPop(); pick(first.dataset.v); }
    });
    const pick = v => {
      if (v && v[0] === '+') set(Work.put('project', null, { name: v.slice(1), status: 'active' }));
      else set(v || null);
    };
    onPick(el, pick);
    input.focus();
  }

  function statusMenu(anchor, ids) {
    const cur = ids.length === 1 ? (S().tasks[ids[0]]?.status || 'todo') : null;
    const el = pop(anchor, STATUS.map(s => popRow(STATUS_LABEL[s], { v: s, on: cur === s, hint: String(STATUS.indexOf(s) + 1) })).join(''));
    onPick(el, v => ids.forEach(id => Work.put('task', id, { status: v })));
  }

  function priorityMenu(anchor, ids) {
    const cur = ids.length === 1 ? (S().tasks[ids[0]]?.priority ?? 0) : null;
    const el = pop(anchor, [
      popRow('None', { v: '0', on: cur === 0 }),
      popRow('P1', { v: '1', on: cur === 1 }),
      popRow('P2', { v: '2', on: cur === 2 }),
      popRow('P3 — highest', { v: '3', on: cur === 3 }),
    ].join(''));
    onPick(el, v => ids.forEach(id => Work.put('task', id, { priority: +v || null })));
  }

  // ------------------------------------------------------------------ summoning

  function runPrompt(task) {
    const p = projectOf(task.projectId);
    const out = [task.title];
    if (p) out.push('Project: ' + p.name);
    if (task.due) out.push('Due: ' + task.due);
    if (task.notes) out.push('', task.notes);
    return out.join('\n');
  }

  /** Run with ▸ — pick a device, then edit the prompt before it is sent. */
  function summonMenu(anchor, task) {
    const list = Work.sel.summonable(S());
    if (!list.length) {
      pop(anchor, `<div class="popnote">No runner is listening. A device needs
        <code>app/runner/atlas-runner.mjs</code> installed and running before an agent
        can be summoned — see <code>app/runner/README.md</code>.</div>`);
      return;
    }
    const el = pop(anchor, `<div class="popcap">Run with</div>` + list.map(a => popRow(a.agent, {
      v: a.agent, dot: a.online ? 'on' : 'off', hint: a.online ? 'online' : (a.doing || UI.ago(a.t)),
    })).join(''));
    onPick(el, agent => runEditor(anchor, task, agent));
  }

  function runEditor(anchor, task, agent) {
    const el = pop(anchor, `
      <div class="popcap">Send to ${E(agent)}</div>
      <textarea class="inp runprompt" rows="7" spellcheck="false">${E(runPrompt(task))}</textarea>
      <div class="popacts"><button class="b sm" data-x>Cancel</button><button class="b primary sm" data-send>Send ▸</button></div>`);
    const ta = el.querySelector('textarea');
    el.querySelector('[data-x]').onclick = killPop;
    const send = () => {
      const prompt = ta.value.trim();
      if (!prompt) return;
      killPop();
      Work.put('run', null, {
        to: agent, prompt, taskId: task.id, projectId: task.projectId || null,
        status: 'queued', expires: Date.now() + 86400000,
      });
      if (isMine(task.assignee)) Work.put('task', task.id, { assignee: agent });
      UI.toast('Queued for ' + agent);
    };
    el.querySelector('[data-send]').onclick = send;
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    });
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  // ------------------------------------------------------------------ writes

  function toggleDone(id) {
    const t = S().tasks[id];
    if (!t) return;
    if (t.status === 'done') { Work.put('task', id, { status: 'todo' }); return; }
    const was = t.status;
    Work.put('task', id, { status: 'done' });
    UI.toast('Done', { action: { label: 'Undo', run: () => Work.put('task', id, { status: was }) }, ms: 4200 });
  }

  function deleteTask(id) {
    const t = S().tasks[id];
    if (!t) return;
    const copy = Object.assign({}, t);
    Work.del('task', id);
    UI.toast('Deleted', {
      action: { label: 'Undo', run: () => { delete copy.updated; Work.put('task', id, copy); } },
      ms: 6000,
    });
  }

  /** Quick-add: the filter's context first, then whatever the text overrides. */
  function addTask(text, ctx) {
    const p = capture(text);
    if (!p.title) return null;
    const patch = Object.assign({ status: 'todo', assignee: 'me' }, ctx || {}, { title: p.title, order: Date.now() });
    if (p.due) patch.due = p.due;
    if (p.priority !== null && p.priority !== undefined) patch.priority = p.priority;
    if (p.project) patch.projectId = resolveProjectName(p.project);
    if (p.body) patch.notes = p.body;
    if (patch.projectId === undefined) patch.projectId = null;
    return Work.put('task', null, patch);
  }

  /* Same rule as capture: a #tag nobody answers to becomes the project. */
  function resolveProjectName(name) {
    const want = name.toLowerCase().replace(/[-_]/g, ' ');
    const all = Work.sel.projects(S(), true);
    const hit = all.find(p => p.name.toLowerCase() === want)
             || all.find(p => p.name.toLowerCase().replace(/[-_]/g, ' ') === want)
             || all.find(p => p.name.toLowerCase().startsWith(want));
    return hit ? hit.id : Work.put('project', null, { name, status: 'active' });
  }

  // ------------------------------------------------------------------ reconcile

  /** Keep `parent`'s children equal to `keys`, in order, reusing what is there. */
  function keyed(parent, keys, make) {
    const map = parent._keyed || (parent._keyed = new Map());
    const want = new Set(keys);
    for (const [k, node] of map) if (!want.has(k)) { node.remove(); map.delete(k); }
    let i = 0;
    for (const k of keys) {
      let node = map.get(k);
      if (!node) { node = make(k); map.set(k, node); }
      if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
      i++;
    }
    return map;
  }

  // ------------------------------------------------------------------ the list

  function List(host, opts) {
    this.host = host;
    this.opts = opts;                    // { groups(), ctx(), focusQA?, onOpen? }
    this.expanded = new Set();
    this.collapsed = new Set(opts.collapsed || []);
    this.limits = new Map();
    this.editing = null;                 // id whose title is an input right now
    this.cursor = null;
    this.order = [];                     // ids in drawn order, for j/k
    this.groups = [];
    this.dragId = null;
    this.notesTimers = new Map();
    this.wire();
  }

  List.prototype.wire = function () {
    const host = this.host;
    host.addEventListener('click', e => this.onClick(e));
    host.addEventListener('dragstart', e => this.onDragStart(e));
    host.addEventListener('dragover', e => this.onDragOver(e));
    host.addEventListener('dragleave', e => { e.target.closest?.('.trow')?.classList.remove('dropa', 'dropb'); });
    host.addEventListener('drop', e => this.onDrop(e));
    host.addEventListener('dragend', () => this.clearDrop());
    /* A row is skipped while it holds the focus, so it is redrawn the moment the
       focus leaves — that is where a change an agent made mid-typing lands. */
    host.addEventListener('focusout', e => {
      /* Write before redrawing, not after: the redraw rebuilds this panel from
         state, and anything still sitting in the debounce would be rendered
         away and then written back a beat later. */
      const ta = e.target.closest?.('textarea[data-notes]');
      if (ta) this.notesNow(ta.dataset.notes, ta.value);
      setTimeout(() => this.draw(), 0);
    });
    host.addEventListener('input', e => {
      const ta = e.target.closest('textarea[data-notes]');
      if (ta) this.notesLater(ta.dataset.notes, ta.value);
    });
  };

  List.prototype.notesNow = function (id, text) {
    clearTimeout(this.notesTimers.get(id));
    this.notesTimers.delete(id);
    if (S().tasks[id] && (S().tasks[id].notes || '') !== text) Work.put('task', id, { notes: text || null });
  };

  List.prototype.notesLater = function (id, text) {
    clearTimeout(this.notesTimers.get(id));
    this.notesTimers.set(id, setTimeout(() => this.notesNow(id, text), 700));
  };

  List.prototype.flushNotes = function () {
    for (const [id, t] of this.notesTimers) clearTimeout(t);
    this.notesTimers.clear();
    this.host.querySelectorAll('textarea[data-notes]').forEach(ta => {
      const id = ta.dataset.notes;
      if (S().tasks[id] && (S().tasks[id].notes || '') !== ta.value) Work.put('task', id, { notes: ta.value || null });
    });
  };

  // ---- drawing

  List.prototype.draw = function () {
    if (!document.body.contains(this.host)) return;
    /* Where the cursor was standing, in case what it was standing on leaves the
       list — ticking a task off an open-only view is the common case, and the
       cursor belongs on whatever moved up into its place, not back at the top. */
    const wasAt = this.order.indexOf(this.cursor);
    this.groups = this.opts.groups() || [];
    const keys = this.groups.map(g => g.key);
    keyed(this.host, keys, k => UI.h(`<section class="tgroup" data-g="${E(k)}">
        <h2 class="ghead"><button class="gtog" data-gtog="${E(k)}"><span class="gchev">▾</span><span class="glabel"></span><span class="count"></span></button></h2>
        <div class="rows"></div>
        <div class="gmore"></div>
      </section>`));
    this.order = [];
    for (const g of this.groups) this.drawGroup(g);
    if (this.cursor && !this.order.includes(this.cursor)) {
      const at = wasAt < 0 ? 0 : Math.min(wasAt, this.order.length - 1);
      this.cursor = this.order.length ? this.order[at] : null;
      const el = this.rowEl(this.cursor);
      if (el) { el._sig = null; this.drawRow(el, S().tasks[this.cursor], this.groupOf(this.cursor)); }
    }
  };

  /** The group a drawn task currently sits in. */
  List.prototype.groupOf = function (id) {
    return this.groups.find(g => g.tasks.some(t => t.id === id)) || { key: '', tasks: [] };
  };

  List.prototype.drawGroup = function (g) {
    const sec = this.host._keyed.get(g.key);
    if (!sec) return;
    const collapsed = this.collapsed.has(g.key);
    sec.classList.toggle('collapsed', collapsed);
    sec.classList.toggle('bare', !g.label);
    sec.classList.toggle('manual', !!g.manual);
    const head = sec.querySelector('.ghead');
    head.hidden = !g.label;
    if (g.label) {
      sec.querySelector('.glabel').textContent = g.label;
      sec.querySelector('.count').textContent = g.tasks.length ? String(g.tasks.length) : '';
      sec.querySelector('.gchev').textContent = collapsed ? '▸' : '▾';
    }

    const rows = sec.querySelector('.rows');
    if (collapsed) { keyed(rows, [], () => null); sec.querySelector('.gmore').innerHTML = ''; return; }

    const cap = this.limits.get(g.key) || (g.cap ?? SLICE);
    const shown = g.tasks.slice(0, cap);
    keyed(rows, shown.map(t => t.id), () => UI.h('<div class="trow" draggable="true"><div class="row tline"></div></div>'));
    for (const t of shown) { this.drawRow(rows._keyed.get(t.id), t, g); this.order.push(t.id); }

    const more = g.tasks.length - shown.length;
    const foot = sec.querySelector('.gmore');
    const want = more ? `<button class="b ghost sm" data-more="${E(g.key)}">${more} more</button>` : '';
    if (foot.innerHTML !== want) foot.innerHTML = want;

    if (!g.tasks.length && g.empty) {
      if (!rows.nextSibling || foot.innerHTML !== g.empty) foot.innerHTML = `<div class="gempty">${g.empty}</div>`;
    }
  };

  function rowSig(t, expanded, run) {
    return [t.title, t.status, t.projectId || '', t.assignee || '', t.due || '', t.priority ?? '',
      run ? run.status + (run.tail || '').length : '', expanded ? 'x' + t.updated : ''].join('');
  }

  List.prototype.drawRow = function (row, t, g) {
    if (!row) return;
    /* The caret is in here. Whatever arrived can wait for the blur. */
    if (row.contains(document.activeElement)) return;

    const expanded = this.expanded.has(t.id);
    const run = runFor(t.id);
    const sig = rowSig(t, expanded, run) + (this.cursor === t.id ? '|c' : '') + (g.manual ? '|m' : '');
    if (row._sig === sig) return;
    row._sig = sig;

    row.dataset.id = t.id;
    row.classList.toggle('on', this.cursor === t.id);
    row.classList.toggle('open', expanded);
    row.draggable = !!g.manual;

    const p = projectOf(t.projectId);
    const chips = [];
    if (p && g.showProject !== false)
      chips.push(`<button class="pill tchip" data-chip="project" title="Project">${E(p.name)}</button>`);
    if (t.status === 'doing' || t.status === 'blocked')
      chips.push(`<button class="pill tchip ${t.status === 'blocked' ? 'danger' : 'accent'}" data-chip="status">${STATUS_LABEL[t.status]}</button>`);
    if (t.priority)
      chips.push(`<button class="pill tchip ${t.priority >= 3 ? 'accent' : ''}" data-chip="priority" title="Priority">P${t.priority}</button>`);
    if (t.due)
      chips.push(`<button class="pill tchip ${UI.overdue(t.due) && t.status !== 'done' ? 'danger' : t.due === UI.today() ? 'accent' : ''}" data-chip="due">${E(UI.day(t.due))}</button>`);
    if (run)
      chips.push(`<button class="pill tchip run ${run.status}" data-chip="run" title="Run ${E(run.status)}">▸ ${E(RUN_LABEL[run.status] || run.status)}</button>`);
    chips.push(`<button class="who ${whoClass(t.assignee)} tchip" data-chip="assignee" title="${E(whoLabel(t.assignee))}"><i>${E(initials(t.assignee))}</i></button>`);

    const line = row.querySelector('.tline');
    line.className = 'row tline' + (t.status === 'done' ? ' done' : '');
    line.innerHTML = `
      <span class="tgrip" aria-hidden="true">⠿</span>
      <button class="check ${t.status === 'done' ? 'on' : ''} ${t.status === 'doing' ? 'doing' : ''}" data-act="toggle" title="Done">${t.status === 'done' ? '✓' : ''}</button>
      <span class="rmain tmain" data-title>${E(t.title) || '<i class="untitled">Untitled</i>'}</span>
      <span class="rend">${chips.join('')}
        <span class="racts"><button class="b ico sm" data-act="menu" title="More">⋯</button></span>
      </span>`;

    let exp = row.querySelector('.texp');
    if (!expanded) { exp && exp.remove(); return; }
    if (!exp) { exp = UI.h('<div class="texp"></div>'); row.appendChild(exp); }
    /* Notes that are typed but not yet written outlive the redraw. Writing them
       here instead would re-enter draw() halfway through it; the debounce that
       is already pending will land them a moment later. */
    const old = exp.querySelector('textarea[data-notes]');
    const pending = old && this.notesTimers.has(t.id) ? old.value : null;
    exp.innerHTML = this.expandedHTML(t);
    if (pending !== null) {
      const ta = exp.querySelector('textarea[data-notes]');
      if (ta) ta.value = pending;
    }
  };

  List.prototype.expandedHTML = function (t) {
    const runs = Work.sel.runs(S(), { taskId: t.id });
    const who = t.by && t.by !== 'me' ? t.by : 'you';
    return `
      <textarea class="inp tnotes" data-notes="${E(t.id)}" rows="3" placeholder="Notes…" spellcheck="false">${E(t.notes || '')}</textarea>
      ${runs.length ? `<div class="truns">${runs.slice(-3).map(r => `
        <div class="trun">
          <span class="pill run ${E(r.status)}">▸ ${E(RUN_LABEL[r.status] || r.status)}</span>
          <span class="trunto">${E(r.to || '')}</span>
          <span class="trunage">${E(UI.ago(r.updated || r.created))}</span>
          ${r.status === 'queued' || r.status === 'running'
            ? `<button class="b ghost sm" data-cancelrun="${E(r.id)}">Cancel</button>` : ''}
          ${r.tail ? `<pre class="ttail">${E(r.tail).slice(-1400)}</pre>` : ''}
        </div>`).join('')}</div>` : ''}
      <div class="tmeta">
        <span>Added ${E(UI.ago(t.created))} by ${E(who)}</span>
        <span class="tspace"></span>
        <button class="b sm" data-act="run">Run with ▸</button>
        <button class="b sm danger" data-act="del">Delete</button>
      </div>`;
  };

  // ---- interaction

  List.prototype.rowOf = function (el) { const r = el.closest?.('.trow'); return r ? r.dataset.id : null; };

  List.prototype.onClick = function (e) {
    const gt = e.target.closest('[data-gtog]');
    if (gt) {
      const k = gt.dataset.gtog;
      this.collapsed.has(k) ? this.collapsed.delete(k) : this.collapsed.add(k);
      this.draw();
      return;
    }
    const more = e.target.closest('[data-more]');
    if (more) {
      const k = more.dataset.more;
      this.limits.set(k, (this.limits.get(k) || SLICE) + SLICE_STEP);
      this.draw();
      return;
    }
    const cancel = e.target.closest('[data-cancelrun]');
    if (cancel) { Work.put('run', cancel.dataset.cancelrun, { status: 'cancelled' }); return; }

    const id = this.rowOf(e.target);
    if (!id) return;
    const t = S().tasks[id];
    if (!t) return;
    this.cursor = id;

    const chip = e.target.closest('[data-chip]');
    if (chip) {
      const kind = chip.dataset.chip;
      if (kind === 'due') dueMenu(chip, [id]);
      else if (kind === 'assignee') assigneeMenu(chip, [id]);
      else if (kind === 'project') projectMenu(chip, [id]);
      else if (kind === 'status') statusMenu(chip, [id]);
      else if (kind === 'priority') priorityMenu(chip, [id]);
      else if (kind === 'run') this.toggle(id);
      return;
    }
    const act = e.target.closest('[data-act]');
    if (act) {
      const a = act.dataset.act;
      if (a === 'toggle') toggleDone(id);
      else if (a === 'menu') this.rowMenu(act, t);
      else if (a === 'run') summonMenu(act, t);
      else if (a === 'del') deleteTask(id);
      return;
    }
    if (e.target.closest('[data-title]')) { this.editTitle(id); return; }
    if (e.target.closest('.texp')) return;          // clicking inside the panel is not a toggle
    this.toggle(id);
  };

  List.prototype.toggle = function (id) {
    this.expanded.has(id) ? this.expanded.delete(id) : this.expanded.add(id);
    this.draw();
  };

  List.prototype.rowMenu = function (anchor, t) {
    UI.menu(anchor, [
      { label: this.expanded.has(t.id) ? 'Collapse' : 'Open', run: () => this.toggle(t.id) },
      { label: 'Rename', hint: 'e', run: () => this.editTitle(t.id) },
      { label: 'Due…', hint: 'd', run: () => dueMenu(anchor, [t.id]) },
      { label: 'Assignee…', hint: 'a', run: () => assigneeMenu(anchor, [t.id]) },
      { label: 'Project…', hint: 'p', run: () => projectMenu(anchor, [t.id]) },
      { label: 'Status…', hint: '1–4', run: () => statusMenu(anchor, [t.id]) },
      { label: 'Priority…', run: () => priorityMenu(anchor, [t.id]) },
      { sep: true },
      { label: 'Run with ▸', run: () => summonMenu(anchor, t) },
      { sep: true },
      { label: 'Delete', danger: true, run: () => deleteTask(t.id) },
    ]);
  };

  List.prototype.rowEl = function (id) {
    for (const g of this.groups) {
      const sec = this.host._keyed?.get(g.key);
      const node = sec?.querySelector('.rows')?._keyed?.get(id);
      if (node) return node;
    }
    return null;
  };

  List.prototype.editTitle = function (id) {
    const row = this.rowEl(id);
    const t = S().tasks[id];
    if (!row || !t) return;
    const slot = row.querySelector('[data-title]');
    if (!slot || slot.tagName === 'INPUT') return;
    const input = UI.h(`<input class="inp tedit" data-title spellcheck="false">`);
    input.value = t.title || '';
    slot.replaceWith(input);
    this.editing = id;
    input.focus();
    input.select();
    let done = false;
    const finish = save => {
      if (done) return;
      done = true;
      this.editing = null;
      const v = input.value.trim();
      if (save && v && v !== t.title) Work.put('task', id, { title: v });
      /* Let the focus go before redrawing: a row that holds the caret is
         skipped, which is exactly what protects a half-typed word — and would
         otherwise leave this field on screen after it has been committed. */
      if (document.activeElement === input) input.blur();
      const row2 = this.rowEl(id);
      if (row2) row2._sig = null;
      this.draw();
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  };

  // ---- drag

  List.prototype.clearDrop = function () {
    this.host.querySelectorAll('.dropa,.dropb').forEach(n => n.classList.remove('dropa', 'dropb'));
    this.dragId = null;
  };

  List.prototype.onDragStart = function (e) {
    if (e.target.closest('input,textarea,button')) { e.preventDefault(); return; }
    const row = e.target.closest('.trow');
    if (!row || !row.draggable) return;
    this.dragId = row.dataset.id;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', this.dragId); } catch {}
    row.classList.add('dragging');
  };

  List.prototype.onDragOver = function (e) {
    if (!this.dragId) return;
    const row = e.target.closest('.trow');
    const sec = e.target.closest('.tgroup');
    if (!sec) return;
    const g = this.groups.find(x => x.key === sec.dataset.g);
    if (!g || !g.manual) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    this.host.querySelectorAll('.dropa,.dropb').forEach(n => n.classList.remove('dropa', 'dropb'));
    if (!row || row.dataset.id === this.dragId) return;
    const r = row.getBoundingClientRect();
    row.classList.add(e.clientY < r.top + r.height / 2 ? 'dropb' : 'dropa');
  };

  List.prototype.onDrop = function (e) {
    const id = this.dragId;
    const sec = e.target.closest('.tgroup');
    if (!id || !sec) { this.clearDrop(); return; }
    e.preventDefault();
    const g = this.groups.find(x => x.key === sec.dataset.g);
    if (!g || !g.manual) { this.clearDrop(); return; }

    const row = e.target.closest('.trow');
    const before = row && row.dataset.id !== id
      ? (row.classList.contains('dropb') ? row.dataset.id : nextId(g, row.dataset.id))
      : null;
    const arr = g.tasks.filter(t => t.id !== id);
    const at = before ? arr.findIndex(t => t.id === before) : arr.length;
    const prev = arr[at - 1], next = arr[at < 0 ? arr.length : at];
    let order;
    if (!prev && !next) order = Date.now();
    else if (!prev) order = orderOf(next) - 100000;
    else if (!next) order = orderOf(prev) + 100000;
    else order = (orderOf(prev) + orderOf(next)) / 2;

    const patch = Object.assign({ order }, g.patch || {});
    this.clearDrop();
    this.host.querySelectorAll('.dragging').forEach(n => n.classList.remove('dragging'));
    Work.put('task', id, patch);
  };

  function nextId(g, id) {
    const i = g.tasks.findIndex(t => t.id === id);
    return i >= 0 && g.tasks[i + 1] ? g.tasks[i + 1].id : null;
  }

  // ---- keyboard

  List.prototype.move = function (d) {
    if (!this.order.length) return;
    const i = this.order.indexOf(this.cursor);
    const n = i < 0 ? (d > 0 ? 0 : this.order.length - 1) : Math.min(this.order.length - 1, Math.max(0, i + d));
    this.cursor = this.order[n];
    this.draw();
    this.rowEl(this.cursor)?.scrollIntoView({ block: 'nearest' });
  };

  List.prototype.keys = function (e) {
    const k = e.key;
    if (k === 'n') { this.opts.focusQA?.(); return true; }
    if (k === 'j' || k === 'ArrowDown') { this.move(1); return true; }
    if (k === 'k' || k === 'ArrowUp') { this.move(-1); return true; }
    if (!this.cursor || !S().tasks[this.cursor]) return false;
    const id = this.cursor, anchor = this.rowEl(id) || this.host;
    const chip = sel => anchor.querySelector(sel) || anchor;
    if (k === 'x' || k === ' ') { toggleDone(id); return true; }
    if (k === 'e') { this.editTitle(id); return true; }
    if (k === 'd') { dueMenu(chip('[data-chip="due"]'), [id]); return true; }
    if (k === 'a') { assigneeMenu(chip('[data-chip="assignee"]'), [id]); return true; }
    if (k === 'p') { projectMenu(chip('[data-chip="project"]'), [id]); return true; }
    if (k === 'r') { summonMenu(chip('[data-act="menu"]'), S().tasks[id]); return true; }
    if (k === 'Enter') { this.toggle(id); return true; }
    if (k === 'ArrowRight') { this.expanded.add(id); this.draw(); return true; }
    if (k === 'ArrowLeft') { this.expanded.delete(id); this.draw(); return true; }
    if (k === 'Backspace' || k === 'Delete') { deleteTask(id); return true; }
    if ('1234'.includes(k)) { Work.put('task', id, { status: STATUS[+k - 1] }); return true; }
    return false;
  };

  // ------------------------------------------------------------------ grouping

  const openTasks = () => Work.sel.tasks(S(), { open: true });
  const byManual = (a, b) => (a.status === 'done') - (b.status === 'done') || orderOf(a) - orderOf(b);

  function dateBucket(due) {
    const t = UI.today();
    if (due < t) return { k: 'overdue', label: 'Overdue' };
    if (due === t) return { k: 'today', label: 'Today' };
    if (due === UI.addDays(t, 1)) return { k: 'tom', label: 'Tomorrow' };
    if (due <= UI.addDays(t, 7)) return { k: 'week', label: 'This week' };
    if (due <= UI.addDays(t, 30)) return { k: 'month', label: 'Next 30 days' };
    return { k: 'later', label: 'Later' };
  }

  /** Groups for one project: the four statuses, in the order you work them. */
  function statusGroups(projectId, opts = {}) {
    const all = Work.sel.tasks(S(), { projectId });
    const g = [];
    for (const s of ['doing', 'todo', 'blocked', 'done']) {
      const tasks = all.filter(t => t.status === s);
      if (!tasks.length && s !== 'todo') continue;
      tasks.sort(s === 'done' ? (a, b) => (b.doneAt || b.updated || 0) - (a.doneAt || a.updated || 0) : byManual);
      g.push({
        key: 'st:' + s, label: STATUS_LABEL[s], tasks,
        manual: s !== 'done', patch: { status: s }, showProject: opts.showProject,
        cap: s === 'done' ? SLICE_DONE : SLICE,
        empty: s === 'todo' && !tasks.length ? 'Nothing to do here yet.' : '',
      });
    }
    return g;
  }

  // ------------------------------------------------------------------ Tasks screen

  const FIXED = [
    { k: 'inbox', label: 'Inbox', icon: '◎' },
    { k: 'today', label: 'Today', icon: '◆' },
    { k: 'upcoming', label: 'Upcoming', icon: '▹' },
    { k: 'all', label: 'All open', icon: '≡' },
    { k: 'done', label: 'Done', icon: '✓' },
  ];

  const Tasks = {
    title: 'Tasks',
    filter: { kind: 'today' },
    el: null,
    list: null,
    sideSig: '',

    mount(el, params) {
      this.el = el;
      /* mount() is handed an empty element, so every cached "already drawn this"
         signature from the last time this screen was up is a lie. */
      this.sideSig = '';
      el.innerHTML = `
        <header class="shead">
          <h1>Tasks</h1><span class="sub" id="tsub"></span>
          <div class="actions">
            <button class="b" data-act="capture" title="Quick capture (⌃⌥Space)">Capture</button>
          </div>
        </header>
        <div class="two tpage">
          <aside class="twoside tside" id="tside"></aside>
          <div class="twomain">
            <div class="qa tqa"><input class="inp" id="tqa" placeholder="Add a task…  #project  !today  !p2" autocomplete="off" spellcheck="false"></div>
            <div id="tlist" class="tlist"></div>
            <div id="tempty"></div>
          </div>
        </div>`;

      el.querySelector('[data-act="capture"]').onclick = () => UI.capture.open();

      const qa = el.querySelector('#tqa');
      qa.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape') { qa.value = ''; qa.blur(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const id = addTask(qa.value, this.ctx());
        if (id) { qa.value = ''; UI.toast('Added'); }
      });

      this.list = new List(el.querySelector('#tlist'), {
        groups: () => this.groups(),
        focusQA: () => el.querySelector('#tqa')?.focus(),
        collapsed: ['st:done'],
      });

      if (params && params.task) {
        const t = S().tasks[params.task];
        if (t) {
          this.filter = t.status === 'done' ? { kind: 'done' }
            : t.projectId ? { kind: 'project', id: t.projectId } : { kind: 'all' };
          this.list.expanded.add(t.id);
          this.list.cursor = t.id;
        }
      }
      this.drawSide();
      this.list.draw();
      this.drawFoot();
      if (params && params.task) {
        setTimeout(() => this.list.rowEl(params.task)?.scrollIntoView({ block: 'center' }), 0);
      }
    },

    unmount() {
      killPop();
      this.list?.flushNotes();
      this.el = null;
    },

    onWork() {
      if (!this.el || !document.body.contains(this.el)) return;
      this.drawSide();
      this.list.draw();
      this.drawFoot();
    },

    // what a new task inherits from where you are standing
    ctx() {
      const f = this.filter;
      if (f.kind === 'project') return { projectId: f.id };
      if (f.kind === 'person') return { assignee: f.id };
      if (f.kind === 'today') return { due: UI.today() };
      return {};
    },

    counts() {
      const open = openTasks();
      const t = UI.today();
      return {
        inbox: open.filter(homeless).length,
        today: Work.sel.today(S()).length,
        upcoming: open.filter(x => x.due && x.due > t).length,
        all: open.length,
        done: Work.sel.tasks(S(), { status: 'done' }).length,
      };
    },

    drawSide() {
      const side = this.el.querySelector('#tside');
      const f = this.filter;
      const c = this.counts();
      const projects = Work.sel.projects(S());
      const open = openTasks();
      const { agents, guests } = people();
      const withTasks = n => open.some(t => (t.assignee || 'me') === n);

      const sig = JSON.stringify([f, c, projects.map(p => [p.id, p.name, open.filter(t => t.projectId === p.id).length]),
        agents.filter(withTasks), guests.filter(withTasks)]);
      if (sig === this.sideSig) return;
      this.sideSig = sig;

      const item = (kind, id, label, count, icon, cls) => `
        <button class="trow-f ${f.kind === kind && (f.id || null) === (id || null) ? 'on' : ''} ${cls || ''}"
                data-f="${E(kind)}" data-fid="${E(id || '')}">
          <span class="fico">${icon || ''}</span>
          <span class="flabel">${E(label)}</span>
          ${count ? `<span class="fcount">${count}</span>` : ''}
        </button>`;

      const peopleRows = [
        item('person', 'me', 'Me', open.filter(t => isMine(t.assignee)).length, `<i class="pdot me"></i>`),
        ...agents.filter(withTasks).map(a => item('person', a, a, open.filter(t => t.assignee === a).length, `<i class="pdot agent"></i>`)),
        ...guests.filter(withTasks).map(a => item('person', a, a, open.filter(t => t.assignee === a).length, `<i class="pdot guest"></i>`)),
      ];

      side.innerHTML = `
        <div class="fgroup">${FIXED.map(x => item(x.k, null, x.label, c[x.k], x.icon)).join('')}</div>
        ${projects.length ? `<div class="fgroup">
          <div class="fhead">Projects</div>
          ${projects.map(p => item('project', p.id, p.name, open.filter(t => t.projectId === p.id).length,
            `<i class="pdot" style="background:${p.color ? E(p.color) : 'var(--ink-3)'}"></i>`)).join('')}
        </div>` : ''}
        <div class="fgroup">
          <div class="fhead">By person</div>
          ${peopleRows.join('')}
        </div>`;

      side.querySelectorAll('[data-f]').forEach(b => b.onclick = () => {
        this.filter = { kind: b.dataset.f, id: b.dataset.fid || null };
        this.list.cursor = null;
        this.list.limits.clear();
        this.drawSide();
        this.list.draw();
        this.drawFoot();
        this.el.querySelector('#tqa').placeholder = this.qaHint();
      });
      this.el.querySelector('#tqa').placeholder = this.qaHint();
    },

    qaHint() {
      const f = this.filter;
      if (f.kind === 'project') return 'Add to ' + (projectOf(f.id)?.name || 'project') + '…';
      if (f.kind === 'person') return 'Add for ' + whoLabel(f.id) + '…';
      if (f.kind === 'today') return 'Add for today…  #project  !p2';
      return 'Add a task…  #project  !today  !p2';
    },

    drawFoot() {
      const c = this.counts();
      this.el.querySelector('#tsub').textContent =
        c.all ? `${c.all} open · ${c.today} today` : 'Nothing open';
      const host = this.el.querySelector('#tempty');
      const any = this.list.groups.some(g => g.tasks.length);
      const want = any ? '' : this.emptyHTML();
      if (host.innerHTML !== want) host.innerHTML = want;
    },

    emptyHTML() {
      const f = this.filter;
      const lines = {
        inbox: ['Inbox is clear', 'Anything captured without a project lands here.'],
        today: ['Nothing due today', 'Add one above, or look at Upcoming.'],
        upcoming: ['No dates ahead', 'Give a task a due date and it shows up here.'],
        all: ['No open tasks', 'Type one above and press ↩.'],
        done: ['Nothing finished yet', 'Ticked tasks collect here.'],
        project: ['Nothing in this project', 'Add the first task above.'],
        person: ['Nothing assigned', 'Click the person chip on a task to assign it.'],
      }[f.kind] || ['Nothing here', ''];
      return `<div class="empty"><b>${E(lines[0])}</b><p>${E(lines[1])}</p></div>`;
    },

    groups() {
      const f = this.filter;
      const open = openTasks();
      const t = UI.today();

      if (f.kind === 'inbox') {
        const tasks = open.filter(homeless).sort(byManual);
        return [{ key: 'inbox', label: '', tasks, manual: true, patch: { projectId: null } }];
      }

      if (f.kind === 'today') {
        const mine = Work.sel.today(S());
        const buckets = [
          ['od', 'Overdue', x => x.due && x.due < t],
          ['td', 'Today', x => x.due === t],
          ['dg', 'Doing', x => x.status === 'doing' && !(x.due && x.due <= t)],
        ];
        return buckets.map(([k, label, f2]) => ({ key: k, label, tasks: mine.filter(f2) }))
          .filter(g => g.tasks.length);
      }

      if (f.kind === 'upcoming') {
        const ahead = open.filter(x => x.due && x.due > t);
        const out = new Map();
        for (const x of ahead) {
          const b = dateBucket(x.due);
          if (!out.has(b.k)) out.set(b.k, { key: b.k, label: b.label, tasks: [] });
          out.get(b.k).tasks.push(x);
        }
        const none = open.filter(x => !x.due && x.status !== 'doing');
        const list = [...out.values()];
        if (none.length) list.push({ key: 'nodate', label: 'No date', tasks: none.sort(byManual), manual: true, cap: SLICE });
        return list;
      }

      if (f.kind === 'all') {
        const out = [];
        const loose = open.filter(homeless).sort(byManual);
        if (loose.length) out.push({ key: 'p:none', label: 'No project', tasks: loose, manual: true, patch: { projectId: null }, showProject: false });
        for (const p of Work.sel.projects(S())) {
          const tasks = open.filter(x => x.projectId === p.id).sort(byManual);
          if (!tasks.length) continue;
          out.push({ key: 'p:' + p.id, label: p.name, tasks, manual: true, patch: { projectId: p.id }, showProject: false });
        }
        return out;
      }

      if (f.kind === 'done') {
        const done = Work.sel.tasks(S(), { status: 'done' })
          .sort((a, b) => (b.doneAt || b.updated || 0) - (a.doneAt || a.updated || 0));
        const day = ms => { const d = new Date(ms || 0), p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
        const out = new Map();
        for (const x of done) {
          const d = day(x.doneAt || x.updated);
          const label = d === t ? 'Today' : d === UI.addDays(t, -1) ? 'Yesterday' : UI.day(d);
          if (!out.has(d)) out.set(d, { key: 'd:' + d, label, tasks: [], cap: SLICE_DONE });
          out.get(d).tasks.push(x);
        }
        return [...out.values()].slice(0, 12);
      }

      if (f.kind === 'project') return statusGroups(f.id, { showProject: false });

      if (f.kind === 'person') {
        const mine = open.filter(x => (x.assignee || 'me') === f.id).sort(byManual);
        const out = [];
        const loose = mine.filter(homeless);
        if (loose.length) out.push({ key: 'x:none', label: 'No project', tasks: loose, manual: true, patch: { projectId: null, assignee: f.id } });
        for (const p of Work.sel.projects(S())) {
          const tasks = mine.filter(x => x.projectId === p.id);
          if (tasks.length) out.push({ key: 'x:' + p.id, label: p.name, tasks, manual: true, patch: { projectId: p.id, assignee: f.id } });
        }
        return out;
      }
      return [];
    },

    keys(e) { return this.list ? this.list.keys(e) : false; },
  };

  UI.register('tasks', Tasks);

  // ------------------------------------------------------------------ Project page

  const Project = {
    title: p => projectOf(p && p.id)?.name || 'Project',
    el: null,
    id: null,
    list: null,
    thread: null,
    headSig: '',
    refsSig: '',
    notesTimer: null,

    mount(el, params) {
      this.el = el;
      this.id = params && params.id;
      this.headSig = this.refsSig = '';      // see the note in Tasks.mount
      const p = projectOf(this.id);
      if (!p) {
        el.innerHTML = `<header class="shead"><h1>Project</h1></header>
          <div class="empty"><b>That project is gone</b><p>It may have been deleted on another device.</p></div>`;
        return;
      }

      el.innerHTML = `
        <header class="shead phead" id="phead"></header>
        <div class="pcols">
          <div class="pcol pleft">
            <div class="qa tqa"><input class="inp" id="pqa" placeholder="Add a task…  !today  !p2" autocomplete="off" spellcheck="false"></div>
            <div id="pdead"></div>
            <div id="plist" class="tlist"></div>
          </div>
          <div class="pcol pright">
            <section class="sect pboard">
              <h2>Message board</h2>
              <div id="pthread"></div>
            </section>
          </div>
        </div>
        <section class="sect" id="prefs"></section>
        <section class="sect">
          <h2>Project notes</h2>
          <textarea class="inp pnotes" id="pnotes" rows="5" placeholder="Anything the project needs written down…" spellcheck="false"></textarea>
        </section>`;

      const qa = el.querySelector('#pqa');
      qa.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape') { qa.value = ''; qa.blur(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (addTask(qa.value, { projectId: this.id })) { qa.value = ''; UI.toast('Added'); }
      });

      this.list = new List(el.querySelector('#plist'), {
        groups: () => statusGroups(this.id, { showProject: false }),
        focusQA: () => el.querySelector('#pqa')?.focus(),
        collapsed: ['st:done'],
      });

      const notes = el.querySelector('#pnotes');
      notes.value = p.notes || '';
      notes.addEventListener('input', () => {
        clearTimeout(this.notesTimer);
        this.notesTimer = setTimeout(() => this.saveNotes(), 700);
      });
      notes.addEventListener('blur', () => this.saveNotes());
      notes.addEventListener('keydown', e => e.stopPropagation());

      this.mountThread();
      this.drawHead();
      this.drawDeadlines();
      this.list.draw();
      this.drawRefs();
    },

    unmount() {
      killPop();
      clearTimeout(this.notesTimer);
      this.saveNotes();
      this.list?.flushNotes();
      try { this.thread?.unmount?.(); } catch (e) { Store.log('messages unmount: ' + e); }
      this.thread = null;
      this.el = null;
    },

    saveNotes() {
      const ta = this.el?.querySelector('#pnotes');
      const p = projectOf(this.id);
      if (!ta || !p) return;
      if ((p.notes || '') !== ta.value) Work.put('project', this.id, { notes: ta.value || null });
    },

    onWork() {
      if (!this.el || !document.body.contains(this.el)) return;
      if (!projectOf(this.id)) { UI.go('tasks'); return; }
      this.drawHead();
      this.drawDeadlines();
      this.list.draw();
      this.drawRefs();
      const ta = this.el.querySelector('#pnotes');
      if (ta && ta !== document.activeElement) {
        const v = projectOf(this.id).notes || '';
        if (ta.value !== v) ta.value = v;
      }
    },

    mountThread() {
      const host = this.el.querySelector('#pthread');
      if (window.Messages && typeof Messages.thread === 'function') {
        try { this.thread = Messages.thread(host, { channel: this.id }) || null; return; }
        catch (e) { Store.log('messages.thread: ' + e); }
      }
      host.innerHTML = `<div class="empty small"><b>No message board yet</b>
        <p>This project's channel appears here once the messages screen lands.</p></div>`;
    },

    drawHead() {
      const p = projectOf(this.id);
      const head = this.el.querySelector('#phead');
      const prog = Work.sel.progress(S(), this.id);
      const next = Work.sel.tasks(S(), { projectId: this.id, open: true })
        .filter(t => t.due).sort((a, b) => (a.due < b.due ? -1 : 1))[0];
      const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
      const sig = [p.name, p.status, prog.done, prog.total, next?.due || '', !!window.Share].join('');
      if (sig === this.headSig) return;
      this.headSig = sig;

      head.innerHTML = `
        <h1 class="pname" data-act="rename" title="Click to rename">${E(p.name)}</h1>
        <button class="pill pstatus ${p.status === 'active' ? 'accent' : ''}" data-act="status">${E(PROJECT_STATUS_LABEL[p.status])}</button>
        <div class="pprog" title="${prog.done} of ${prog.total} done">
          <span class="pbar"><i style="width:${pct}%"></i></span>
          <span class="ppct">${prog.done}/${prog.total}</span>
        </div>
        ${next ? `<span class="sub pnext">Next: ${E(next.title)} · <b class="${UI.overdue(next.due) ? 'od' : ''}">${E(UI.day(next.due))}</b></span>` : '<span class="sub">No deadline set</span>'}
        <div class="actions">
          <span id="pshare"></span>
          <button class="b ico" data-act="more" title="More">⋯</button>
        </div>`;

      head.querySelector('[data-act="rename"]').onclick = e => this.renameInline(e.currentTarget);
      head.querySelector('[data-act="status"]').onclick = e => {
        const b = e.currentTarget;
        UI.menu(b, Object.keys(PROJECT_STATUS_LABEL).map(s => ({
          label: PROJECT_STATUS_LABEL[s], checked: p.status === s,
          run: () => Work.put('project', this.id, { status: s }),
        })));
      };
      head.querySelector('[data-act="more"]').onclick = e => this.moreMenu(e.currentTarget);

      const slot = head.querySelector('#pshare');
      if (window.Share && typeof Share.button === 'function') {
        try { Share.button(slot, { kind: 'project', ref: this.id, title: p.name }); }
        catch (e) { Store.log('share.button: ' + e); }
      }
    },

    renameInline(h1) {
      const p = projectOf(this.id);
      const input = UI.h(`<input class="inp big pnameedit" spellcheck="false">`);
      input.value = p.name;
      h1.replaceWith(input);
      input.focus(); input.select();
      let done = false;
      const finish = save => {
        if (done) return;
        done = true;
        const v = input.value.trim();
        if (save && v && v !== p.name) Work.put('project', this.id, { name: v });
        this.headSig = '';
        this.drawHead();
      };
      input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
    },

    moreMenu(anchor) {
      const p = projectOf(this.id);
      UI.menu(anchor, [
        { label: 'Rename…', run: () => this.el.querySelector('.pname')?.click() },
        { label: 'Link a board or note…', run: () => linkPicker(anchor, this.id) },
        { sep: true },
        { label: p.status === 'archived' ? 'Unarchive' : 'Archive',
          run: () => Work.put('project', this.id, { status: p.status === 'archived' ? 'active' : 'archived' }) },
        { label: 'Delete project…', danger: true, run: () => this.confirmDelete() },
      ]);
    },

    async confirmDelete() {
      const p = projectOf(this.id);
      const tasks = Work.sel.tasks(S(), { projectId: this.id });
      /* UI.confirm owns the scrim, the Escape key and the promise; the one thing
         it does not have is a question inside the question, so the tick is put
         into the box it just built. */
      const ask = UI.confirm(`Delete “${p.name}”?`, { ok: 'Delete', danger: true });
      let tick = null;
      const box = document.querySelector('#modal .modalbox');
      if (box && tasks.length) {
        const lab = UI.h(`<label class="ticks"><input type="checkbox"> Delete its ${tasks.length} task${tasks.length === 1 ? '' : 's'} too</label>`);
        box.insertBefore(lab, box.querySelector('.modalacts'));
        tick = lab.querySelector('input');
      }
      const ok = await ask;
      if (!ok) return;
      const alsoTasks = !!(tick && tick.checked);
      for (const t of tasks) {
        if (alsoTasks) Work.del('task', t.id);
        else Work.put('task', t.id, { projectId: null });
      }
      Work.del('project', this.id);
      UI.toast(alsoTasks ? 'Project and its tasks deleted' : 'Project deleted; tasks moved to Inbox');
      UI.go('tasks');
    },

    drawDeadlines() {
      const host = this.el.querySelector('#pdead');
      const due = Work.sel.tasks(S(), { projectId: this.id, open: true })
        .filter(t => t.due).sort((a, b) => (a.due < b.due ? -1 : 1)).slice(0, 8);
      const want = due.length ? `<div class="deadlines">${due.map(t => `
        <button class="dl ${UI.overdue(t.due) ? 'od' : t.due === UI.today() ? 'now' : ''}" data-go="${E(t.id)}">
          <b>${E(UI.day(t.due))}</b><span>${E(t.title)}</span>
        </button>`).join('')}</div>` : '';
      if (host.innerHTML === want) return;
      host.innerHTML = want;
      host.querySelectorAll('[data-go]').forEach(b => b.onclick = () => {
        const id = b.dataset.go;
        this.list.expanded.add(id);
        this.list.cursor = id;
        this.list.draw();
        this.list.rowEl(id)?.scrollIntoView({ block: 'center' });
      });
    },

    drawRefs() {
      const p = projectOf(this.id);
      const refs = p.refs || [];
      const host = this.el.querySelector('#prefs');
      const sig = JSON.stringify(refs);
      if (sig === this.refsSig) return;
      this.refsSig = sig;
      host.innerHTML = `
        <h2>Linked <span class="count">${refs.length || ''}</span>
          <span class="actions"><button class="b sm" data-act="link">Link a board or note</button></span></h2>
        ${refs.length ? `<div class="rows">${refs.map((r, i) => `
          <div class="row">
            <span class="rico">${r.kind === 'note' ? '▤' : '▦'}</span>
            <span class="rmain" data-open="${i}">${E(r.name || r.path)}</span>
            <span class="rend"><span class="racts"><button class="b ico sm" data-unlink="${i}" title="Unlink">✕</button></span></span>
          </div>`).join('')}</div>`
        : `<div class="empty small"><b>Nothing linked</b><p>Link the board or note this project lives in.</p></div>`}`;

      host.querySelector('[data-act="link"]').onclick = e => linkPicker(e.currentTarget, this.id);
      host.querySelectorAll('[data-open]').forEach(b => b.onclick = () => {
        const r = refs[+b.dataset.open];
        if (r) UI.go(r.kind === 'note' ? 'note' : 'board', { path: r.path });
      });
      host.querySelectorAll('[data-unlink]').forEach(b => b.onclick = () => {
        const next = refs.slice();
        next.splice(+b.dataset.unlink, 1);
        Work.put('project', this.id, { refs: next.length ? next : null });
      });
    },

    keys(e) { return this.list ? this.list.keys(e) : false; },
  };

  /** Pick a board or a note out of the library and hang it off the project. */
  function linkPicker(anchor, projectId) {
    const draw = q => {
      const hits = UI.lib.search(q).slice(0, 14);
      if (!hits.length) return '<div class="popnone">Nothing in the library matches</div>';
      return hits.map(e => popRow(e.name, { v: e.path, hint: e.type === 'note' ? 'Note' : 'Board' })).join('');
    };
    const el = pop(anchor, `
      <div class="popfield"><input class="inp sm" placeholder="Board or note…" spellcheck="false"></div>
      <div class="poplist">${draw('')}</div>`);
    const input = el.querySelector('input'), list = el.querySelector('.poplist');
    input.addEventListener('input', () => { list.innerHTML = draw(input.value); });
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = list.querySelector('[data-v]');
      if (first) { killPop(); add(first.dataset.v); }
    });
    const add = path => {
      const entry = UI.lib.find(path);
      if (!entry) return;
      const p = projectOf(projectId);
      const refs = (p.refs || []).slice();
      if (refs.some(r => r.path === path)) { UI.toast('Already linked'); return; }
      refs.push({ kind: entry.type === 'note' ? 'note' : 'board', id: entry.id || '', path, name: entry.name });
      Work.put('project', projectId, { refs });
      UI.toast('Linked ' + entry.name);
    };
    onPick(el, add);
    input.focus();
    if (!UI.lib.at) UI.refresh().then(() => { list.innerHTML = draw(input.value); });
  }

  UI.register('project', Project);

  /* ⌘K already finds boards, notes, projects and tasks from ui.js's own
     providers, so there is nothing to add there. The two commands it has no way
     to know about are these. */
  UI.palette.command('New project', async () => {
    const name = await UI.prompt('New project', '');
    if (!name) return;
    UI.go('project', { id: Work.put('project', null, { name, status: 'active' }) });
  }, 'Project');
  UI.palette.command('Tasks: Today', () => { Tasks.filter = { kind: 'today' }; Tasks.sideSig = ''; UI.go('tasks', {}, { force: true }); });
  UI.palette.command('Tasks: Inbox', () => { Tasks.filter = { kind: 'inbox' }; Tasks.sideSig = ''; UI.go('tasks', {}, { force: true }); });

  window.AtlasTasks = { List, addTask, summonMenu, statusGroups };
})();
