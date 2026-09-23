/* Atlas — Home.
 *
 * The window opens here every time, so this screen has one job: answer, in one
 * glance and without scrolling on a normal window, *what needs me*, *what am I
 * doing today*, and *where was I*. Everything on it is something to act on; a
 * number nobody acts on is furniture, and there are no charts.
 *
 * Three rules shape the code:
 *
 *   — It is one column. A dashboard of widgets is a thing you maintain. The
 *     optional right column on a wide window holds only the two sections that
 *     are a memory aid rather than a queue (Jump back in, Agents).
 *   — Every section disappears when it is empty. An empty Home is the goal
 *     state, not a broken one, so nothing here holds a place with an
 *     illustration or a "you have no items" card.
 *   — Redraw is a patch, never a rebuild. The workspace changes under this
 *     screen constantly — agents write to the log while you are reading it — and
 *     a screen that threw away what you had typed, or where you had scrolled,
 *     every time an agent checked in would be unusable. Each section compares
 *     its new HTML to what it drew last and writes nothing when they match, and
 *     a section holding a focused field is left alone until the field is done.
 *
 * Writes go through Work (tasks, projects, messages) and through the capture
 * API for the one field at the top, so `#project !today` mean exactly what they
 * mean in the ⌃⌥Space overlay and there is only one parser in the app.
 */

(function () {

/* Lists are capped, always. The whole screen has to hold 0 items and 500 the
   same way, and the answer to "there are 43 due" is a line that takes you to
   Tasks, not 43 rows on Home. */
const CAP = { needs: 6, fails: 3, today: 14, next7: 8, projects: 8, jump: 8, agents: 6, runs: 3 };

/* Anything a click means something else inside: a field, a control, or the
   little form a reply box makes of part of a row. */
const FORM = 'input, textarea, button, .hreply, .qa';
const DAY = 86400000;
const ONLINE = 180000;            // an agent that pinged in the last 3 minutes

// ---------------------------------------------------------------- small pieces

function whoName(by) { return by === 'me' ? 'Rohit' : String(by || '').replace(/^@/, ''); }
function whoClass(by) { return by === 'me' ? 'me' : String(by || '').startsWith('@') ? '' : 'agent'; }
function inits(by) {
  const parts = whoName(by).split(/[\s\-_@.]+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}
function who(by) {
  return `<span class="who ${whoClass(by)}"><i>${UI.esc(inits(by))}</i>${UI.esc(whoName(by))}</span>`;
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon'
       : h < 22 ? 'Good evening' : 'Good night';
}
const dateLine = () => new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

/** A due date as a badge: overdue is the only thing on this screen that shouts. */
function duePill(t) {
  if (!t.due) return t.status === 'doing' ? '<span class="pill accent">Doing</span>' : '';
  const cls = UI.overdue(t.due) ? 'danger' : t.due === UI.today() ? 'accent' : '';
  return `<span class="pill ${cls}">${UI.esc(UI.day(t.due))}</span>`;
}

/** The last few lines of a run's output, which is how a run says what it is doing. */
function tailText(tail, lines) {
  const all = String(tail || '').replace(/\s+$/, '').split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

/** Does this subtree hold the caret? Then it is not redrawn until it does not. */
function holdsFocus(el) {
  const a = document.activeElement;
  return !!a && a !== document.body && el.contains(a) &&
         (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
}

/* One field, one parser. Rather than re-implementing `#project`, `!fri`, `!p1`
   and "a #tag nobody answers to creates that project", the capture overlay's own
   save() is driven with the text from Home's field: same parse, same project
   resolution, same toast, and one place to change when capture grows. */
async function captureTask(text) {
  const box = document.getElementById('capture');
  const field = box && box.querySelector('textarea');
  if (!field || !UI.capture || !UI.capture.save) return fallbackTask(text);
  const wasOpen = UI.capture.open_, prevText = field.value, prevMode = UI.capture.mode;
  field.value = text;
  UI.capture.mode = 'task';
  try {
    return await UI.capture.save(false);
  } finally {
    UI.capture.mode = prevMode;
    field.value = wasOpen ? prevText : '';
    if (wasOpen) { box.hidden = false; UI.capture.open_ = true; }
  }
}

/** If the overlay is not in the document for some reason, a task is still a task. */
function fallbackTask(text) {
  const p = (window.parseCapture || (() => ({ title: text })))(text);
  if (!p.title) return null;
  const patch = { title: p.title, status: 'todo', assignee: 'me' };
  if (p.due) patch.due = p.due;
  if (p.priority !== null && p.priority !== undefined) patch.priority = p.priority;
  if (p.body) patch.notes = p.body;
  const id = Work.put('task', null, patch);
  UI.toast(p.due ? `Task added for ${UI.day(p.due)}` : 'Task added');
  return { kind: 'task', id };
}

// ---------------------------------------------------------------- the screen

const Home = {
  title: 'Home',

  el: null,
  parts: {},            // section elements, by key
  sig: {},              // the HTML each section last drew
  dirty: false,         // a patch was held back because something had focus
  navKey: null,         // the row the keyboard is on, by identity not index
  navAt: 0,             // where that row was, for when it stops existing
  open7: false,         // Next 7 days, collapsed until asked for
  timer: null,

  // ------------------------------------------------------------------ mount

  mount(el) {
    const t0 = performance.now();
    this.el = el;
    this.parts = {};
    this.sig = {};
    this.dirty = false;

    el.innerHTML = `
      <div class="home">
        <header class="shead">
          <h1 id="homeGreet">${UI.esc(greeting())}</h1>
          <span class="sub" id="homeDate">${UI.esc(dateLine())}</span>
        </header>

        <div class="hcap">
          <input class="inp big wide" id="homeCapture" autocomplete="off" spellcheck="false"
                 placeholder="What needs doing?   #project  !today">
          <div class="hcapbits" id="homeCapBits"></div>
        </div>

        <div class="hgrid">
          <div class="hmain">
            <section class="sect hsect" id="hNeeds" hidden></section>
            <section class="sect hsect" id="hToday"></section>
            <section class="sect hsect" id="hProjects"></section>
          </div>
          <div class="hside">
            <section class="sect hsect" id="hJump" hidden></section>
            <section class="sect hsect" id="hAgents" hidden></section>
          </div>
        </div>
      </div>`;

    this.parts = {
      needs: el.querySelector('#hNeeds'),
      today: el.querySelector('#hToday'),
      projects: el.querySelector('#hProjects'),
      jump: el.querySelector('#hJump'),
      agents: el.querySelector('#hAgents'),
    };

    /* One listener per event for the whole screen. Sections are replaced
       wholesale on a patch, and anything wired to the rows themselves would
       have to be wired again every time. */
    const root = el.querySelector('.home');
    root.addEventListener('click', e => this.onClick(e));
    /* Capture, not bubble: Return in a reply box has to reach this screen even
       if some other layer between the field and here stops the event on its way
       up. Home's fields are Home's, whatever else is on the page. */
    root.addEventListener('keydown', e => this.onFieldKey(e), true);
    root.addEventListener('input', e => this.onInput(e));
    root.addEventListener('focusout', () => {
      /* The next element has not been focused yet, so the catch-up waits a turn
         and paint() decides for itself. A timer, not a frame: a window in the
         background gets no frames, and a held-back section must still catch up
         when you come back to it. */
      setTimeout(() => { if (this.dirty) this.paint(); }, 0);
    });

    this.paint();

    /* The field is the fastest thing on the screen, so the caret starts in it —
       unless the app put the caret somewhere else first (the palette and the
       capture overlay both open focused, and Home mounts under them). */
    const cap = el.querySelector('#homeCapture');
    const a = document.activeElement;
    if (cap && (!a || a === document.body || a === el)) cap.focus();

    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 60000);

    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const n = Object.keys(Work.state.tasks).length;
    this.lastMount = ms;
    Store.log(`home: mounted in ${ms}ms (${n} tasks)`);
    if (!Store.native) console.info(`home: mounted in ${ms}ms (${n} tasks)`);
  },

  unmount() {
    clearInterval(this.timer);
    this.timer = null;
    this.el = null;
    this.parts = {};
    this.sig = {};
  },

  onWork() { this.paint(); },
  onLibrary() { this.paint(); },

  /** Relative times go stale and the day rolls over; nothing else needs a timer. */
  tick() {
    if (!this.el || !document.body.contains(this.el)) return;
    const g = this.el.querySelector('#homeGreet'), d = this.el.querySelector('#homeDate');
    if (g && g.textContent !== greeting()) g.textContent = greeting();
    if (d && d.textContent !== dateLine()) d.textContent = dateLine();
    this.paint();
  },

  // ------------------------------------------------------------------ paint

  paint() {
    if (!this.el || !document.body.contains(this.el)) return;
    const s = Work.state;
    const m = this.model(s);
    this.dirty = false;
    this.set('needs', this.needsHTML(s));
    this.set('today', this.todayHTML(s, m));
    this.set('projects', this.projectsHTML(s, m));
    this.set('jump', this.jumpHTML());
    this.set('agents', this.agentsHTML(s));
    this.applyCursor();
  },

  /* One pass over the workspace per paint.
   *
   * Home asks three questions of the same thousand tasks — what is due, what is
   * open in each project, how far along is each project — and asking them one at
   * a time is three scans and three sorts to draw one screen, every time an
   * agent checks in. `open` is `sel.tasks({ open: true })`, sorted once; `today`
   * is exactly what `sel.today` selects out of it; `total`/`done` are
   * `sel.progress` for every project at once rather than a scan per project.
   */
  model(s) {
    const day = UI.today(), week = UI.addDays(day, 7);
    const open = Work.sel.tasks(s, { open: true });
    const total = {}, done = {}, openCount = {}, nextDue = {}, unread = {};
    const today = [], soon = [];

    for (const id in s.tasks) {
      const t = s.tasks[id];
      if (!t.projectId) continue;
      total[t.projectId] = (total[t.projectId] || 0) + 1;
      if (t.status === 'done') done[t.projectId] = (done[t.projectId] || 0) + 1;
    }
    for (const t of open) {
      if ((t.due && t.due <= day) || t.status === 'doing') today.push(t);
      else if (t.due && t.due <= week) soon.push(t);
      if (!t.projectId) continue;
      openCount[t.projectId] = (openCount[t.projectId] || 0) + 1;
      if (t.due && (!nextDue[t.projectId] || t.due < nextDue[t.projectId])) nextDue[t.projectId] = t.due;
    }
    for (const id in s.messages) {
      const msg = s.messages[id];
      if (msg.resolved || msg.by === 'me' || !msg.channel || msg.channel === 'general') continue;
      unread[msg.channel] = (unread[msg.channel] || 0) + 1;
    }
    return { day, open, today, soon, total, done, openCount, nextDue, unread };
  },

  /** Write a section only when it changed, and never while it is being typed in. */
  set(key, html) {
    const el = this.parts[key];
    if (!el || this.sig[key] === html) return;
    if (holdsFocus(el)) { this.dirty = true; return; }

    // Half-typed text in a reply or quick-add survives its section being redrawn.
    const keep = {};
    el.querySelectorAll('[data-keep]').forEach(i => { if (i.value) keep[i.dataset.keep] = i.value; });

    this.sig[key] = html;
    el.innerHTML = html;
    el.hidden = !html;

    el.querySelectorAll('[data-keep]').forEach(i => {
      const v = keep[i.dataset.keep];
      if (v != null) i.value = v;
    });
  },

  // ------------------------------------------------------- 1. needs you

  needsHTML(s) {
    const msgs = Work.sel.needsMe(s);
    const since = Date.now() - DAY;
    const failed = Work.sel.runs(s, { status: 'failed' })
      .filter(r => (r.endedAt || r.updated || r.created || 0) >= since)
      .sort((a, b) => (b.endedAt || b.updated || 0) - (a.endedAt || a.updated || 0));
    if (!msgs.length && !failed.length) return '';

    const rows = msgs.slice(0, CAP.needs).map(m => this.msgRow(m, s)).join('')
               + failed.slice(0, CAP.fails).map(r => this.failRow(r, s)).join('');
    const more = msgs.length > CAP.needs
      ? `<span class="actions"><button class="b sm ghost" data-act="go-inbox">Show all ${msgs.length}</button></span>` : '';

    return `<h2>Needs you <span class="count">${msgs.length + failed.length}</span>${more}</h2>
            <div class="rows">${rows}</div>`;
  },

  msgRow(m, s) {
    const proj = m.channel && m.channel !== 'general' ? s.projects[m.channel] : null;
    const id = UI.esc(m.id);
    return `
      <div class="row two-line hneed" data-nav data-navkey="m:${id}" data-kind="msg" data-id="${id}">
        <span class="rico">?</span>
        <div class="rbody">
          <div class="rmain hclamp" data-act="open-msg" data-id="${id}">${UI.esc(m.text || '')}</div>
          <div class="rsub">${who(m.by)} · ${proj
            ? `<span class="hlink" data-act="open-project" data-id="${UI.esc(proj.id)}">${UI.esc(proj.name)}</span> · `
            : ''}${UI.esc(UI.ago(m.created))}</div>
          <div class="hreply">
            <input class="inp" data-reply="${id}" data-keep="reply:${id}" placeholder="Reply…"
                   autocomplete="off" spellcheck="false">
            <button class="b sm hsend" data-act="reply" data-id="${id}" title="Send the reply (↩)">Reply</button>
          </div>
        </div>
        <span class="rend">
          <span class="racts"><button class="b sm ghost" data-act="resolve" data-id="${id}">Resolve</button></span>
        </span>
      </div>`;
  },

  failRow(r, s) {
    const task = r.taskId && s.tasks[r.taskId];
    const id = UI.esc(r.id);
    const tail = tailText(r.tail, 3);
    return `
      <div class="row two-line hfail" data-nav data-navkey="r:${id}" data-kind="run" data-id="${id}">
        <span class="rico">!</span>
        <div class="rbody">
          <div class="rmain hclamp" data-act="tail">${UI.esc(r.to || 'A run')} failed${
            task ? ' — ' + UI.esc(task.title) : ''}</div>
          <div class="rsub">${r.exit !== undefined && r.exit !== null ? 'exit ' + UI.esc(r.exit) + ' · ' : ''}${
            UI.esc(UI.ago(r.endedAt || r.updated || r.created))}</div>
          ${tail ? `<pre class="htail" data-act="tail">${UI.esc(tail)}</pre>` : ''}
        </div>
        <span class="rend">${task
          ? `<span class="racts"><button class="b sm ghost" data-act="open-task" data-id="${UI.esc(task.id)}">Open task</button></span>`
          : ''}</span>
      </div>`;
  },

  // ------------------------------------------------------- 2. today

  todayHTML(s, m) {
    const list = m.today;                                 // due today or earlier, or doing
    const shown = list.slice(0, CAP.today);
    const soonAll = m.soon;
    const soon = soonAll.slice(0, CAP.next7);

    const body = list.length
      ? `<div class="rows">${shown.map(t => this.taskRow(t, s)).join('')}</div>${
          list.length > shown.length
            ? `<button class="hmore" data-act="go-tasks">Show all ${list.length} in Tasks</button>` : ''}`
      : `<p class="hquiet">Nothing due today.</p>`;

    const next7 = soonAll.length ? `
      <button class="hmore ${this.open7 ? 'open' : ''}" data-act="toggle7">
        <span class="chev">▸</span> Next 7 days <span class="count">${soonAll.length}</span>
      </button>
      ${this.open7 ? `<div class="rows hnext">${soon.map(t => this.taskRow(t, s)).join('')}${
        soonAll.length > soon.length
          ? `<button class="row hquietrow" data-act="go-tasks"><span class="rico"></span><span class="rmain">${
              soonAll.length - soon.length} more in Tasks</span></button>` : ''}</div>` : ''}` : '';

    const overdue = list.filter(t => UI.overdue(t.due)).length;
    return `<h2>Today${list.length ? ` <span class="count">${list.length}</span>` : ''}${
      overdue ? `<span class="pill danger">${overdue} overdue</span>` : ''}
      <span class="actions"><button class="b sm ghost" data-act="go-tasks">All tasks</button></span></h2>
      ${body}${next7}`;
  },

  taskRow(t, s) {
    const id = UI.esc(t.id);
    const proj = t.projectId && s.projects[t.projectId];
    const mine = (t.assignee || 'me') === 'me';
    return `
      <div class="row htask ${t.status === 'done' ? 'done' : ''}" data-nav data-navkey="t:${id}" data-kind="task" data-id="${id}">
        <button class="check ${t.status === 'done' ? 'on' : ''} ${t.status === 'doing' ? 'doing' : ''}"
                data-act="toggle" data-id="${id}" title="Complete (x)">✓</button>
        <span class="rmain htitle" data-act="edit" data-id="${id}" title="Click to rename">${UI.esc(t.title || 'Untitled')}</span>
        <span class="rend">
          ${proj ? `<span class="pill soft" data-act="open-project" data-id="${UI.esc(proj.id)}">${UI.esc(proj.name)}</span>` : ''}
          ${duePill(t)}
          ${mine ? '' : who(t.assignee)}
          <span class="racts"><button class="b ico sm" data-act="open-task" data-id="${id}" title="Open">→</button></span>
        </span>
      </div>`;
  },

  // ------------------------------------------------------- 3. projects

  projectsHTML(s, m) {
    const projects = Work.sel.projects(s).filter(p => p.status === 'active');
    const { openCount, nextDue, unread } = m;

    const shown = projects.slice(0, CAP.projects);
    const rows = shown.map(p => {
      const n = { total: m.total[p.id] || 0, done: m.done[p.id] || 0 };
      const pct = n.total ? Math.round((n.done / n.total) * 100) : 0;
      const due = nextDue[p.id];
      return `
        <button class="row hproj" data-nav data-navkey="p:${UI.esc(p.id)}" data-kind="project"
                data-act="open-project" data-id="${UI.esc(p.id)}">
          <span class="rico"><span class="pdot" style="background:${p.color ? UI.esc(p.color) : 'var(--ink-3)'}"></span></span>
          <span class="rmain">${UI.esc(p.name)}</span>
          <span class="rend">
            ${unread[p.id] ? `<span class="pill accent">${unread[p.id]} unread</span>` : ''}
            ${due ? `<span class="pill ${UI.overdue(due) ? 'danger' : ''}">${UI.esc(UI.day(due))}</span>` : ''}
            <span class="rsub">${openCount[p.id] || 0} open</span>
            <span class="hbar" title="${n.done} of ${n.total} done"><i style="width:${pct}%"></i></span>
          </span>
        </button>`;
    }).join('');

    return `<h2>Projects${projects.length ? ` <span class="count">${projects.length}</span>` : ''}</h2>
      ${rows ? `<div class="rows">${rows}</div>` : ''}
      ${projects.length > shown.length
        ? `<button class="hmore" data-act="go-tasks">${projects.length - shown.length} more</button>` : ''}
      <div class="qa"><input class="inp" id="newProject" data-keep="newproject"
           placeholder="New project" autocomplete="off" spellcheck="false"></div>`;
  },

  // ------------------------------------------------------- 4. jump back in

  jumpHTML() {
    const recent = UI.lib.recent(CAP.jump + 2);
    const last = UI.settings && UI.settings.lastBoard;
    let items = recent;
    if (last) {
      const hit = UI.lib.find(last);
      if (hit) items = [hit].concat(recent.filter(e => e.path !== last));
    }
    items = items.slice(0, CAP.jump);
    if (!items.length) return '';

    return `<h2>Jump back in</h2>
      <div class="rows">${items.map(e => `
        <button class="row hjump" data-nav data-navkey="l:${UI.esc(e.path)}" data-kind="lib"
                data-act="open-lib" data-path="${UI.esc(e.path)}" data-type="${UI.esc(e.type)}">
          <span class="rico">${e.type === 'note' ? '▤' : '▦'}</span>
          <span class="rmain">${UI.esc(e.name)}</span>
          <span class="rend"><span class="rsub">${UI.esc(UI.ago(e.modified))}</span></span>
        </button>`).join('')}</div>`;
  },

  // ------------------------------------------------------- 5. agents

  agentsHTML(s) {
    const now = Date.now();
    const agents = Object.values(s.agents || {}).sort((a, b) => b.t - a.t);
    const running = Work.sel.runs(s, { status: 'running' }).slice(0, CAP.runs);
    if (!agents.length && !running.length) return '';
    /* Who a device has offered to start on request — the selector's rule, not a
       re-reading of the `runner` flag, so "summonable" means here what it means
       in Run with ▸. */
    const summonable = new Set(Work.sel.summonable(s, now).map(a => a.agent));

    const runRows = running.map(r => {
      const task = r.taskId && s.tasks[r.taskId];
      const tail = tailText(r.tail, 2);
      return `
        <div class="row two-line hrun" data-nav data-navkey="r:${UI.esc(r.id)}" data-kind="run" data-id="${UI.esc(r.id)}">
          <span class="rico">▸</span>
          <div class="rbody">
            <div class="rmain hclamp" data-act="tail">${UI.esc(r.to || 'run')}${task ? ' — ' + UI.esc(task.title) : ''}</div>
            <div class="rsub">running · ${UI.esc(UI.ago(r.startedAt || r.created))}</div>
            ${tail ? `<pre class="htail" data-act="tail">${UI.esc(tail)}</pre>` : ''}
          </div>
        </div>`;
    }).join('');

    /* Two lines, because this section is the one that lands in a 300px column on
       a wide window: a name, what it is doing and when it last spoke do not fit
       on one line there, and a name squeezed to an ellipsis is a useless row. */
    const agentRows = agents.slice(0, CAP.agents).map(a => {
      const online = now - a.t < ONLINE;
      return `
      <div class="row two-line hagent" data-nav data-navkey="a:${UI.esc(a.agent)}" data-kind="agent" data-id="${UI.esc(a.agent)}">
        <span class="rico"><span class="hdot ${online ? 'on' : 'off'}"
              title="${online ? 'online' : 'last seen ' + UI.esc(UI.ago(a.t))}"></span></span>
        <div class="rbody">
          <div class="rmain hclip">${UI.esc(a.agent)}</div>
          <div class="rsub">${[a.doing, UI.ago(a.t), summonable.has(a.agent) ? 'summonable' : '']
            .filter(Boolean).map(x => UI.esc(x)).join(' · ')}</div>
        </div>
      </div>`;
    }).join('');

    return `<h2>Agents <span class="count">${agents.length}</span></h2>
      ${runRows ? `<div class="rows">${runRows}</div>` : ''}
      ${agentRows ? `<div class="rows">${agentRows}</div>` : ''}`;
  },

  // ------------------------------------------------------------------ input

  onClick(e) {
    const act = e.target.closest('[data-act]');
    if (act && this.el.contains(act)) { this.run(act.dataset.act, act); return; }
    /* A row you can type in is not a row you can click through. The reply box
       and the quick-adds are forms sitting inside a list row, and a click that
       lands a few pixels off the field used to count as "open this" — which
       navigated away and took the half-typed reply with it. */
    if (e.target.closest(FORM)) return;
    const row = e.target.closest('[data-nav]');
    if (row) { this.navKey = row.dataset.navkey; this.applyCursor(); this.open(row); }
  },

  run(act, el) {
    const id = el.dataset.id;
    switch (act) {
      case 'toggle': this.toggleTask(id); break;
      case 'resolve': this.resolve(id); break;
      case 'reply': this.sendReply(id); break;
      case 'edit': this.editTitle(id, el); break;
      case 'open-msg': UI.go('inbox', { id }); break;
      case 'open-task': {
        const t = Work.state.tasks[id];
        UI.go(t && t.projectId ? 'project' : 'tasks', t && t.projectId ? { id: t.projectId } : { task: id });
        break;
      }
      case 'open-project': UI.go('project', { id }); break;
      case 'open-lib': UI.go(el.dataset.type === 'note' ? 'note' : 'board', { path: el.dataset.path }); break;
      case 'go-tasks': UI.go('tasks'); break;
      case 'go-inbox': UI.go('inbox'); break;
      case 'toggle7': this.open7 = !this.open7; this.sig.today = null; this.paint(); break;
      case 'tail': el.closest('.row')?.querySelector('.htail')?.classList.toggle('open'); break;
    }
  },

  /** Typing lands here: the capture field, a reply, the new-project box. */
  onFieldKey(e) {
    const t = e.target;
    if (t.id === 'homeCapture') {
      if (e.key === 'Enter' && !e.altKey) { e.preventDefault(); this.capture(t); }
      else if (e.key === 'Escape') { e.preventDefault(); t.value = ''; this.capBits(); t.blur(); }
      return;
    }
    if (t.dataset && t.dataset.reply) {
      if (e.key === 'Enter') { e.preventDefault(); this.sendReply(t.dataset.reply, t); }
      else if (e.key === 'Escape') { e.preventDefault(); t.value = ''; t.blur(); }
      return;
    }
    if (t.id === 'newProject') {
      if (e.key === 'Enter') { e.preventDefault(); this.newProject(t); }
      else if (e.key === 'Escape') { e.preventDefault(); t.value = ''; t.blur(); }
    }
  },

  onInput(e) { if (e.target.id === 'homeCapture') this.capBits(); },

  /** What the field will become, shown as you type it — same tokens as capture. */
  capBits() {
    const box = this.el && this.el.querySelector('#homeCapBits');
    const field = this.el && this.el.querySelector('#homeCapture');
    if (!box || !field) return;
    const p = (window.parseCapture || (() => ({})))(field.value);
    const bits = [];
    if (p.project) bits.push('#' + p.project);
    if (p.due) bits.push(UI.day(p.due));
    if (p.priority !== null && p.priority !== undefined) bits.push('p' + p.priority);
    box.innerHTML = bits.map(b => `<span class="pill accent">${UI.esc(b)}</span>`).join('');
  },

  async capture(field) {
    const text = field.value.trim();
    if (!text) return;
    const made = await captureTask(text);
    if (made) { field.value = ''; this.capBits(); }
    field.focus();
  },

  // ------------------------------------------------------------------ actions

  toggleTask(id) {
    const t = Work.state.tasks[id];
    if (!t) return;
    const was = t.status;
    Work.put('task', id, { status: was === 'done' ? 'todo' : 'done' });
    UI.toast(was === 'done' ? 'Back on the list' : 'Done', {
      action: { label: 'Undo', run: () => Work.put('task', id, { status: was }) },
    });
  },

  resolve(id) {
    const m = Work.state.messages[id];
    if (!m) return;
    Work.put('msg', id, { resolved: true });
    UI.toast('Resolved', { action: { label: 'Undo', run: () => Work.put('msg', id, { resolved: null }) } });
  },

  /* A reply is a message in the same channel, addressed back to whoever asked,
     and the question it answers is handled — one step, not three. */
  sendReply(id, input) {
    const m = Work.state.messages[id];
    /* Called from the field by Return, and from the Reply button beside it —
       which knows the message but not the box, so find it. */
    if (!input && this.el) {
      input = Array.from(this.el.querySelectorAll('[data-reply]')).find(i => i.dataset.reply === id);
    }
    if (!m || !input) return;
    const text = (input.value || '').trim();
    if (!text) { input.focus(); return; }
    Work.put('msg', null, {
      channel: m.channel || 'general',
      to: m.by,
      text,
      kind: 'note',
      replyTo: m.id,
      taskId: m.taskId,
    });
    Work.put('msg', id, { resolved: true });
    input.value = '';
    input.blur();
    UI.toast('Replied to ' + whoName(m.by));
  },

  newProject(input) {
    const name = (input.value || '').trim();
    if (!name) return;
    const id = Work.put('project', null, { name, status: 'active' });
    input.value = '';
    UI.toast('Project created', { action: { label: 'Open', run: () => UI.go('project', { id }) } });
    input.focus();
  },

  /* Renaming a task is clicking its title. The row is redrawn around the input
     as usual — the section holding the caret is left alone until it is done. */
  editTitle(id, span) {
    const t = Work.state.tasks[id];
    if (!t || !span || span.tagName === 'INPUT') return;
    const input = UI.h(`<input class="inp hedit" value="${UI.esc(t.title || '')}" spellcheck="false">`);
    span.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = save => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (save && v && v !== t.title) Work.put('task', id, { title: v });
      this.sig.today = null;
      input.blur();
      this.paint();
    };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  },

  // ------------------------------------------------------------------ keyboard

  rows() { return this.el ? Array.from(this.el.querySelectorAll('[data-nav]')) : []; },

  /* The cursor is a row's identity, not its index, so a redraw does not move it.
     When the row it was on goes away — ticked, resolved, taken by an agent — it
     stays at that place in the list instead of jumping back to the top, which is
     what makes ticking your way down Today with `x` work. */
  applyCursor() {
    const rows = this.rows();
    let at = rows.findIndex(r => r.dataset.navkey === this.navKey);
    if (at < 0 && this.navKey) {
      at = Math.min(this.navAt, rows.length - 1);
      this.navKey = at >= 0 ? rows[at].dataset.navkey : null;
    }
    rows.forEach((r, i) => r.classList.toggle('on', at >= 0 && i === at));
    if (at >= 0) this.navAt = at;
  },

  move(d) {
    const rows = this.rows();
    if (!rows.length) return;
    let i = rows.findIndex(r => r.dataset.navkey === this.navKey);
    i = i < 0 ? (d > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + d));
    this.navKey = rows[i].dataset.navkey;
    this.applyCursor();
    rows[i].scrollIntoView({ block: 'nearest' });
  },

  current() { return this.rows().find(r => r.dataset.navkey === this.navKey) || null; },

  open(row) {
    const id = row.dataset.id;
    switch (row.dataset.kind) {
      case 'msg': UI.go('inbox', { id }); break;
      case 'task': this.run('open-task', row); break;
      case 'project': UI.go('project', { id }); break;
      case 'lib': UI.go(row.dataset.type === 'note' ? 'note' : 'board', { path: row.dataset.path }); break;
      case 'run': row.querySelector('.htail')?.classList.toggle('open'); break;
      case 'agent': UI.go('inbox'); break;
    }
  },

  keys(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    const k = e.key;
    if (k === '/' || k === 'n') {
      const cap = this.el && this.el.querySelector('#homeCapture');
      if (cap) { cap.focus(); cap.select(); return true; }
      return false;
    }
    if (k === 'j' || k === 'ArrowDown') { this.move(1); return true; }
    if (k === 'k' || k === 'ArrowUp') { this.move(-1); return true; }
    if (k === 'x' || k === ' ') {
      const row = this.current();
      if (!row) return false;
      if (row.dataset.kind === 'task') this.toggleTask(row.dataset.id);
      else if (row.dataset.kind === 'msg') this.resolve(row.dataset.id);
      else return false;
      return true;
    }
    if (k === 'Enter') {
      const row = this.current();
      if (!row) return false;
      this.open(row);
      return true;
    }
    if (k === 'Escape' && this.navKey) { this.navKey = null; this.applyCursor(); return true; }
    return false;
  },
};

UI.register('home', Home);
window.Home = Home;

})();
