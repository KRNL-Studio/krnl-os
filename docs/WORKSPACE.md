# Atlas as a workspace

Addendum to SPEC.md. Atlas stops being only a canvas for explainers and becomes
Rohit's one workspace: notes, boards, projects and tasks, an agent message board,
and share links for other people. This **reverses two SPEC non-goals**: there is
now a small server piece (share links only) and collaboration (view, comment,
tick assigned tasks). Everything else in SPEC.md stands, in particular: files are
the truth, zero dependencies, vanilla JS, one applier per kind of data, WebKit is
the target engine.

The bar for every screen: **open the app, do the thing in one step, leave.** No
setup, no required fields, nothing that goes stale if ignored. Every list has
inline quick-add. Everything is reachable from ⌘K.

## 1. What lives where

```
~/Atlas/
  <folders>/
    Name.atlas/        board package (unchanged)
    Name.note/         note package:  note.md  +  media/<sha>.<ext>
  .workspace/
    log.jsonl          projects, tasks, messages, agent pings — append-only
  .atlas/
    settings.json      preferences (disposable)
    share.json         { endpoint, ownerKey, viewer }  chmod 600, never committed
    shares.json        what is published: [{ token, kind, ref, title, created, lastPublished }]
    trash/ themes/
```

### 1.1 The workspace log

`app/web/work-core.js` is the only code that turns events into state. It is pure
and is loaded by the app and by the MCP server. Read it; it is short.

```
{ t, by, ev:'task.put'|'project.put'|'msg.put', id, patch }   upsert, shallow merge; null deletes a field
{ t, by, ev:'task.del'|'project.del'|'msg.del', id }
{ t, by, ev:'agent.ping', agent, doing }
{ t, ev:'snapshot', state }
```

`by` is `'me'` (Rohit), an agent name (`claude-code`, `codex`, …), or a
collaborator's display name prefixed `@` (`@Priya`).

```
Project  { id, name, status: active|paused|done|archived, color?, notes?, refs?: [{kind:'board'|'note', id, path, name}], order? }
Task     { id, title, status: todo|doing|blocked|done, projectId?, assignee? ('me' default | agent | '@Name'),
           due? 'YYYY-MM-DD', priority? 0-3, notes?, order?, doneAt, created, updated, by }
Message  { id, channel ('general' | projectId), by, to? (agent name or 'me'), text, kind: note|status|question|result,
           needsReply?, resolved?, replyTo?, taskId?, ref?: {kind, path, name}, created }
```

Ids come from `WorkCore.id('t'|'p'|'m')`.

### 1.2 Notes

A note is `Name.note/note.md`: plain Markdown, the title is the package name.
Supported blocks: `#`/`##`/`###` headings, paragraphs, `- ` bullets, `1. `
numbered, `- [ ]`/`- [x]` checklists, `> ` quote, ``` fenced code, `---`,
`![](media/<file>)` images. Inline: `**bold**`, `*italic*`, `` `code` ``,
`[text](url)`. An agent or any editor can write the file; the app reloads it
when it changes on disk and the note is not being typed in.

## 2. The bridge (shell ⇄ web)

`Store.call(method, params)`; every method also needs a localStorage `Fallback`
in store.js so the app runs in a plain browser for development and testing.

New methods:

| method | params | returns |
|---|---|---|
| `work.read` | – | `{ text }` whole log |
| `work.append` | `{ lines: string[] }` | `true` — appends, creating the file and folder if missing |
| `work.compact` | `{ snapshot: string }` | `true` — atomically replaces the log with one snapshot line. `snapshot` is the whole JSONL line, `{"t":…,"ev":"snapshot","state":{…}}`, not a bare state object |
| `note.create` | `{ parent?, name, text? }` | `{ path, name }` |
| `note.read` | `{ path }` | `{ path, name, text, modified }` |
| `note.save` | `{ path, text }` | `true` (atomic write) |
| `note.watch` | `{ path }` | `true` — watch this note's `note.md`; `null` path stops watching |
| `share.config` | – | contents of `.atlas/share.json` or `null` |
| `shares.read` / `shares.write` | – / `{ data }` | `.atlas/shares.json` as a string |
| `clipboard.write` | `{ text }` | `true` |
| `open.url` | `{ url }` | `true` — opens in the default browser |

Changed: `library.list` also returns `{ type:'note', name, path, modified, words }`
entries. `board.rename|move|trash|duplicate` accept a `.note` path too.
`media.write` accepts a note path. `library.index` also returns notes
(`{ kind:'note', name, path, folder, text }`; boards gain `kind:'board'`).

Shell → web callbacks (all optional on `window`):
`Work.externalChange()` when `log.jsonl` changes on disk;
`Notes.externalChange(path)` when the open note's file changes — `path` is the
`.note` package, not `note.md`;
`Shell.capture()` when the global hotkey (⌃⌥Space) fires — the shell activates
the app first. `ui.js` wires this one to the capture overlay.

Every watcher re-arms itself on delete or rename, because an atomic write swaps
the inode, and creates the file it is asked to watch so it can start before
anything has written to it. The note watcher ignores events within 800ms of the
app's own save; `Notes.externalChange` should still ignore text equal to what it
last wrote.

## 3. The web app

Classic scripts, globals, no build step, no dependencies. Load order:
`store.js, themes.js, work-core.js, work.js, ui.js, app.js, present.js,` then one
file per screen: `home.js, tasks.js, messages.js, notes.js, share.js`. A screen
file that does not exist yet is a 404 the browser shrugs at, and its route draws
a placeholder until the file lands. Stylesheets: `style.css` then
`workspace.css`. `app.js` boots on `DOMContentLoaded`, so every screen has had
its chance to register before the first route is mounted.

### 3.1 `work.js` — the workspace store

```js
Work.state                       // WorkCore state, always current
Work.me                          // 'me'
Work.load()                      // boot: read + replay
Work.on(fn) -> off               // called after every change (local or external)
Work.put(kind, id|null, patch)   // kind: 'task'|'project'|'msg'; null id creates; returns id
Work.del(kind, id)
Work.externalChange()            // shell calls this; replays only the new lines
Work.sel                         // = WorkCore.sel
```
Writes apply to state immediately, notify, and append to the log (batched ≤150ms).
Compacts to a snapshot when the log passes 5,000 lines.

### 3.2 `ui.js` — navigation shell

A left rail, always present except in Present mode: Home, Inbox, Tasks, Notes,
Boards, then the active projects. The canvas (`#stage` and its chrome) is shown
only while the route is a board. `ui.js` also registers the **boards** screen
itself, so there is one library from the first commit.

```js
UI.register(name, { title, mount(el, params), unmount?(), onWork?(), keys?(e) -> bool })
UI.go(route, params)            // 'home' | 'inbox' | 'tasks' | 'notes' | 'boards' | 'project' {id} | 'note' {path} | 'board' {path}
UI.route                        // { name, params }
UI.palette.add(provider)        // provider(query) -> [{ title, hint, icon, run() }]
UI.capture.open(prefill?)       // quick capture overlay
UI.toast(msg), UI.confirm(msg) -> Promise<bool>, UI.prompt(label, value) -> Promise<string|null>
UI.menu(anchorEl, items)        // [{ label, run, danger? }]
UI.esc(s), UI.ago(t), UI.day(dateStr)   // html escape, '3m ago', 'Today'/'Tomorrow'/'Mon 22 Sep'
```
`onWork` is called when the workspace changes and the screen is mounted. `keys`
gets keydowns when the screen is mounted and no input has focus.

⌘K palette: boards, notes, projects, tasks, commands. ⌘1…⌘5 switch rail items.
⌘N new note, ⇧⌘N new board, ⌘T new task (capture overlay in task mode).

The canvas had most of those keys already, and a menu key equivalent is taken
before the web view ever sees it, so three moved: **Actual Size** is now ⌥⌘0,
**New Folder** is ⌥⌘N, and the old ⇧⌘L library overlay is gone — Boards is ⌘5
and is the one library. Everything README lists (⇧⌘P, ⌥⌘L, ⇧⌘T, ⌘0, ⌘\, ⌘↩,
⌘D, ⌘Z) is untouched and still works whenever a board is open. A canvas command
invoked with no board open says "Open a board first" instead of failing, and
⌘Z / Backspace off a board do nothing at all.

Capture overlay: one text field. Plain text becomes a **task** with no project
(it shows under Inbox in Tasks); `⇥` toggles to **note** (first line is the
title); `#project` assigns a project; `!today`, `!tomorrow`, `!fri`,
`!2026-09-30` set the due date. Enter saves and closes; ⇧Enter saves and keeps
it open. Also: `⌥↩` puts in a real newline, `!+3d` and `!week` are relative
dates, `!p0`…`!p3` set priority, a weekday counts today as the next one of that
day, and a `#tag` no project answers to **creates** that project — capture is one
step, and stopping to make the project first is two.

The window opens on **Home**, always. The last board is one click away there
(`UI.settings.lastBoard`, or `UI.lib.recent()`).

### 3.3 UI kit

Screens are plain DOM built with template strings and `UI.esc`. All colour,
radius, border and type come from the theme's CSS custom properties — never a
literal. `workspace.css` defines the shared classes; the foundation pass fills in
this list so screen authors do not invent their own:

<!-- UI-KIT:BEGIN -->

`workspace.css` defines everything below. It uses **no literal colour, radius or
font** — only `var()` off a theme token — and neither should a screen. Derived
tokens it adds, usable anywhere: `--hover`, `--hover-2` (surfaces mixed from
`--ink`), `--rule`, `--rule-2` (separators mixed down from `--line`, because
Brutalist's line is a 2px near-black rule), `--scrim`, `--rail-w`, `--t-in`
(100ms, the only entrance duration). `--r-ctrl` is defined here as a fallback and
overridden by every theme.

### Writing a screen

```js
UI.register('tasks', {
  title: 'Tasks',                    // string, or (params) => string; sets the window title
  mount(el, params) { … },           // el is #screen, already emptied. Build into it.
  unmount() { … },                   // optional: kill timers, flush writes
  onWork() { … },                    // optional: the workspace changed and you are mounted
  onLibrary() { … },                 // optional: the library was re-walked (UI.refresh)
  keys(e) { … return true; },        // optional: a keydown, only when mounted and nothing has focus
});
```

Register at the top level of your file; the file loads after `ui.js`, and an
already-mounted placeholder for your route is replaced the moment you register.
Screens are plain DOM built with template strings and `UI.esc`. Keep the element
you were given (`this.el = el`) if you want to redraw later, and check
`document.body.contains(this.el)` before touching it from a timer.

Routes and their params: `home`, `inbox`, `tasks` (`{task?}` — the palette sends
the id of a task to reveal), `notes`, `boards`, `note {path, fresh?}`,
`project {id}`, `board {path}`. `UI.go(name, params)` on an unregistered name
draws a "Coming" placeholder rather than failing.

### Beyond the contract in §3.2

```js
UI.settings                     // settings.json as read at boot; .lastBoard is the last board
UI.refresh()      -> Promise    // re-walk the library, then call the mounted screen's onLibrary
UI.lib.entries                  // the library.list tree
UI.lib.flat                     // every board and note, flattened, each with { depth, folder }
UI.lib.folders                  // [{ name, path, depth }]
UI.lib.index                    // library.index rows: { kind:'board'|'note', id, name, path, folder, links, text }
UI.lib.boards() / .notes()      // filtered views of .flat
UI.lib.recent(n = 6)            // boards and notes by modified, newest first
UI.lib.find(path)               // one entry, or null
UI.lib.search(q, type?)         // names first, then full text from the index; '' means recents
UI.h(html)            -> Element        // one element from a template string
UI.today()            -> 'YYYY-MM-DD'   // WorkCore.today(); the only source of "today"
UI.addDays(iso, n)    -> 'YYYY-MM-DD'
UI.overdue(iso)       -> bool
UI.palette.command(title, run, hint?)   // add one command to ⌘K without writing a provider
UI.capture.save(keepOpen) -> Promise<{kind:'task',id} | {kind:'note',path,name} | null>
parseCapture(text)    -> { title, project, due, priority, body }   // pure, global
```

`UI.toast(msg, { action: { label, run }, ms })`, `UI.confirm(msg, { ok, cancel,
danger })` and `UI.prompt(label, value, { ok })` all take an optional options
object. `UI.menu(anchorEl, items)` accepts `{ label, run, danger?, checked?,
hint? }` and `{ sep: true }`. `UI.esc` escapes `"` as well as `&<>`, so it is
safe inside an attribute.

### Classes

Buttons and small controls come from `style.css` unchanged: **`.b`** with
`.primary`, `.danger`, `.ico`, `.wide`, `.on`, plus `.sm` and `.ghost` added
here. `.muted` is small grey text. Everything else:

| class | what it is |
|---|---|
| `.shead` | screen header. `<h1>`, optional `.sub`, and `.actions` (pushed right) |
| `.sect` | a section. `> h2` is a small uppercase label and may hold `.count` and `.actions` |
| `.rows` | a list. Direct `.row` children get a hairline between them |
| `.row` | one list line: `.rico` (16px lead), `.rmain` (grows, ellipsised), `.rsub` (small grey), `.rend` (pushed right), `.racts` (hidden until hover). `.on` selected, `.done` struck through. `.two-line` with a `.rbody` wrapper when the text wraps |
| `.check` | a checkbox. `.on` ticked, `.doing` ringed |
| `.pill` | a small badge: `.accent`, `.danger`, `.done`, `.soft` |
| `.chip` / `.chips` | filter chips and their row. `.on` selected. `.chip` is scoped to `#screen` and the overlays, because style.css has a `.theme .chip` of its own |
| `.who` | a person or agent: `<span class="who"><i>RS</i>Rohit</span>`. `.me`, `.agent` |
| `.inp` | text input. `.big`, `.search`, `.wide`; `textarea.inp` works too |
| `.qa` | inline quick-add row: a `+` and a borderless `.inp` |
| `.empty` | empty state: `<b>` headline, `<p>` line, optional `.b`. `.small` |
| `.two` | two-pane grid: `.twoside` (sticky, 220–300px) and `.twomain`. Stacks under 900px |
| `.grid` / `.tile` | card grid. A `.tile` holds `.thumb`, `.tmeta` (`<b>` name, `<i>` meta) and a `.more` button |
| `.pop` | popover, built by `UI.menu` — `.popitem` (`.danger`, `.on`), `.popsep` |
| `.ovl` / `.modalbox` | the scrim and the box `UI.confirm` / `UI.prompt` build, with `.modaltext` and `.modalacts` |
| `.toast` | built by `UI.toast`; `.tact` is its action |
| `kbd` / `.kbd` | a key, inside `#screen`, `#rail`, `#palette`, `#capture` or `#modal` |

A list row, in full:

```html
<div class="rows">
  <button class="row">
    <span class="check on">✓</span>
    <span class="rmain">Draft the intro</span>
    <span class="rend">
      <span class="pill accent">Today</span>
      <span class="who me"><i>R</i></span>
      <span class="racts"><button class="b ico sm">⋯</button></span>
    </span>
  </button>
</div>
```

A screen, in full:

```html
<header class="shead">
  <h1>Tasks</h1><span class="sub">6 open</span>
  <div class="actions"><button class="b primary">Add</button></div>
</header>
<section class="sect">
  <h2>Today <span class="count">3</span></h2>
  <div class="rows">…</div>
  <div class="qa"><input class="inp" placeholder="Add a task"></div>
</section>
```

### Ids that already exist

`#rail`, `#screen` (yours), `#palette` + `#palettelist`, `#capture`, `#popover`,
`#modal`, `#toasts`. The canvas keeps `#stage`, `#side`, `#status`, `#keys`,
`#toggleSide`, `#presentbar`, `#hint`; `body[data-route]` carries the current
route and hides all of that unless it is `board`. The rail floats **over** the
canvas rather than moving it, so canvas screen coordinates are unchanged and the
camera treats the rail as an inset (`railInset()` in app.js).

<!-- UI-KIT:END -->

## 4. Agents (MCP)

Added to `app/mcp/server.mjs`, all working on the event log through `WorkCore`
(imported from `./work-core.js`, falling back to `../web/work-core.js` in the
source tree). The log is reached through `readEvents()` / `appendEvents()`, which
is `log.jsonl` here and the shared log when §6 applies; no tool knows which.
Every tool takes an optional `agent` name (default `$ATLAS_AGENT` or `agent`, and
see §6 on other devices); every write is attributed to it and also appends an
`agent.ping`, carrying the previous `doing` unless `atlas_checkin` gives a new
one. Writing a note pings too, though it is not a log event.

| tool | does |
|---|---|
| `atlas_checkin` | `{ agent, doing? }` → messages addressed to the agent or replying to its messages and not yet resolved, tasks assigned to it, open-task counts by project. **Call at the start of work.** |
| `atlas_post` | `{ text, kind?, project?, to?, needs_reply?, reply_to?, task? }` post to the board. `needs_reply` puts it in Rohit's Home. |
| `atlas_messages` | `{ project?, since?, limit? }` read a channel, or every channel when `project` is absent |
| `atlas_resolve` | `{ id }` mark a message handled |
| `atlas_tasks` | `{ project?, status?, assignee?, open? }` list; open tasks unless `status` or `open` says otherwise |
| `atlas_task_add` | `{ title, project?, assignee?, due?, priority?, notes?, status? }`, or `tasks: [...]` for several, each inheriting the call's defaults |
| `atlas_task_update` | `{ id, ...patch }`, any field `null` to clear it; `claim: true` sets assignee=agent, status=doing, and fails if another agent holds it |
| `atlas_projects` / `atlas_project_add` / `atlas_project_update` | `{ include_archived? }` / `{ name, status?, notes?, color? }` / `{ project, ...patch }` |
| `atlas_notes` / `atlas_note_read` / `atlas_note_write` | `{ folder? }` / `{ name }` (name, `folder/name` or path) / `{ name, folder?, text, append? }` |
| `atlas_search` | `{ query }` across notes, boards, tasks, messages |

`project` accepts an id or a name (case-insensitive). A name nobody has used is
created by the tools that write (`atlas_task_add`, `atlas_post`, `atlas_summon`)
and is an error on the ones that read or patch; a string shaped like an id
(`p_…`) that resolves to nothing is always an error. A new task with no
`assignee` is Rohit's, per the model default. A reply takes its parent's channel
unless `project` says otherwise.

A claim is decided by position in the log, not by arrival: the tool re-reads
immediately before writing, refuses when the task is already `doing` for someone
else, and — since two agents can both find it free — re-reads after writing and
concedes to the first bid, restoring that agent's claim before reporting who
holds it. Otherwise replay would award the task to whoever wrote last.

The server's `initialize` response carries `instructions` telling agents to check
in, claim before working, post a `result` when done and a `needs_reply` question
when blocked.

## 5. Sharing

One Supabase edge function, `atlas-share`, in project `KRNL Marketing OS`
(`vbdsqeteqvsvvtgyqdkq`), schema `atlas`. Tables have RLS on and no policies; the
function connects with `SUPABASE_DB_URL` and is the only door. A public storage
bucket `atlas-share` holds media. The viewer is a static page on GitHub Pages
(`rohit3a/atlas-share`).

`POST {endpoint}` with JSON `{ action, ... }`. Owner actions send header
`x-atlas-owner: <ownerKey>`; the function compares its SHA-256 to
`atlas.owners.key_hash`. CORS: `*`.

| action | who | body → result |
|---|---|---|
| `publish` | owner | `{ token?, kind:'board'|'note'|'project', ref, title, payload }` → `{ token, url, missingMedia: [name] }` (upsert; new token when absent) |
| `media` | owner | `{ token, name, mime, data(base64) }` → `{ url }` |
| `unpublish` | owner | `{ token }` → `{ ok }` — deletes share, comments, task updates, media |
| `inbox` | owner | `{ since? (ISO) }` → `{ comments:[…], taskUpdates:[…], now }` across all the owner's shares |
| `reply` | owner | `{ token, body, anchor?, parentId? }` → comment (author `Rohit`, `is_owner`) |
| `resolve` | owner | `{ commentId, resolved }` |
| `get` | anyone with token | `{ token }` → `{ kind, title, payload, mediaBase, updatedAt, comments:[…] }` |
| `comment` | anyone with token | `{ token, author, body, anchor?, parentId? }` → comment. `author` 1–40 chars, `body` 1–4000; ≤ 30 comments per token per hour |
| `task` | anyone with token | `{ token, author, taskId, status }` → `{ ok }` — only for a `project` share, only when that task's assignee in the payload is `'@'+author` (case-insensitive) |

Payloads:

- **board** `{ html, css, width, height, cards:[{id,x,y,w,h}] }` — the app renders
  the board to static HTML at publish time (cards absolutely positioned in board
  coordinates, arrows as one SVG, theme variables as `css`). The viewer injects
  it into a sandboxed iframe and provides pan, zoom and fit; it never re-implements
  layout. Media `src` are rewritten to `{mediaBase}/{name}`. Widgets become a
  placeholder.
- **note** `{ markdown }` — viewer renders the §1.2 subset.
- **project** `{ project, tasks:[…], people:[names] }`.

`anchor` on a comment is a card id, a task id, or null (whole item).

The app (`share.js`): Share button on board, note and project → publishes,
copies the link, lists existing shares with Republish / Copy / Stop sharing.
While any share exists it polls `inbox` every 30s and on window focus: new
comments raise a Home "Needs you" item and show in a comments panel for that
item; task updates become `task.put` events `by: '@Name'`. Published items
auto-republish 5s after they change.

## 6. One workspace across devices (added after §1–5; where they conflict, this wins)

Rohit works from a MacBook, a Linux workstation, a Windows desktop and a phone,
with Claude Code, Codex and desktop apps on each. Agents on any of them, and
people on his team, must see the same projects, tasks, deadlines and messages.
So the workspace log has a **shared home in the cloud**, and the local file is a
cache of it. Nothing else changes: same events, same reducer.

```
atlas.events ( seq bigserial pk, owner_id, eid text unique, t bigint, by text, ev text, body jsonb, created_at )
```
An event gains `eid` (`WorkCore.id('e')`), which makes pushes idempotent. `seq`
is the one true order; state is the replay of events in `seq` order.

Edge function actions (owner key in `x-atlas-owner`; this same key is what every
one of Rohit's agents uses, on any device — it is *the workspace key*):

| action | body → result |
|---|---|
| `events.push` | `{ events:[{eid,t,by,ev,…}] }` (≤500) → `{ seq }` — duplicates by `eid` ignored |
| `events.pull` | `{ since? }` → `{ events:[{seq,…}], seq }` (≤5000 per call; loop until empty) |

**Project shares are live, not snapshots.** `publish` of kind `project` stores
only `{ projectId }`; `get` replays the owner's events (work-core.js is bundled
with the function) and returns `{ project, tasks, messages, people }` for that
project. A collaborator's `task` action appends a `task.put` event `by:'@Name'`
(same permission rule as before), and a new `message` action
`{ token, author, text, replyTo? }` appends a `msg.put` in the project's channel
`by:'@Name'`. So for a project, the message board *is* the comment thread: Rohit,
his team and his agents all talk in one place. `task_updates` is not needed.
Board and note shares stay snapshots with `comments`.

**MCP server**: when `ATLAS_URL` and `ATLAS_KEY` are set (env, or
`~/.atlas-agent.json` `{ url, key, agent? }`), workspace tools read with
`events.pull` and write with `events.push` instead of the local file — identical
behaviour otherwise. Board and note tools stay local-only (they need the
library); on a machine with no `~/Atlas` they say so plainly. Registering an
agent is just `atlas_checkin` with a name like `codex@rog` — no accounts.

**The app** (`sync.js`): when `share.json` exists, local writes still apply
instantly and land in `log.jsonl`, and are pushed; it pulls every 5s while
focused, 30s otherwise, and on focus. `log.jsonl` is rewritten in server order
when foreign events arrive, with unsent events kept as the tail. Offline: keeps
working, pushes later.

**Phone / any browser**: the viewer has an owner mode — open
`…/atlas-share/?me`, paste the workspace key once — showing projects, tasks and
the message board with full edit, using `events.pull/push` directly.

## 7. Summoning an agent

The board cannot wake a CLI by itself; something has to be running on the device.
That something is `app/runner/atlas-runner.mjs`: one zero-dependency file, one
per device, started at login. It is the only new moving part.

```
Run { id, to:'claude-code@rog', prompt, taskId?, projectId?, cwd?, status: queued|running|done|failed|cancelled,
      device?, startedAt?, endedAt?, exit?, tail? (last ≤2 KB of output), expires (default created+24h) }
event: run.put / run.del     ping: { ev:'agent.ping', agent, doing, runner:true }
```

`tail` is ANSI-stripped and doubles as the runner's own voice: when a run ends
without the agent having said anything useful it carries a `[atlas-runner] …`
line (`runner restarted`, `runner stopped`, `cancelled`, `timed out after N
minute(s)`, or why a `cwd` was refused).

- **Config** `~/.atlas-agent.json` (override with `--config` / `$ATLAS_AGENT_CONFIG`): `{ url, key, device:'rog', agents:{ 'claude-code':{ cmd:['claude','-p','{prompt}'] }, 'codex':{ cmd:['codex','exec','{prompt}'] } }, dirs:{ '<project name>':'/path', default:'~' }, maxConcurrent:1, timeoutMinutes:60 }`.
  Every field is validated at start and every complaint is printed at once. `maxConcurrent` (default 1) is a limit per runner process, and `timeoutMinutes` (default 60, fractions allowed) is per run. On POSIX the runner refuses to start if the file is group- or world-readable: it holds the workspace key. The runner offers each configured agent as `<name>@<device>` and pings at start and every 60s with `runner:true` — which is how the app knows who can be summoned even when idle — with `doing` either `idle` or `running <task title>` (the run id when there is no task).
- **Loop**: pull every 5s. For a `queued`, unexpired run addressed to one of its agents: push `run.put {status:'running', device, startedAt}`, pull again, and proceed only if its claim is the first by `seq`. The winner is identified by the `eid` of that first claim, not by `device`, so two runner processes on one machine resolve it too; the losers say nothing. An expired run is left `queued`, not failed — the app and the MCP server decide what to do with it.
- **Where**: `cwd` is the run's own, else `dirs[<project name>]`, else `dirs[<project id>]`, else `dirs.default`; `~` is expanded, the result is passed through `fs.realpath`, and it must land inside the real path of one of the `dirs` entries. Symlinks and `..` therefore cannot escape, a missing or out-of-bounds directory fails the run with a message naming what *is* allowed, and there is never a silent fallback.
- **Spawn**: `child_process.spawn(cmd[0], args, { cwd, shell:false, env:{…process.env, ATLAS_AGENT:'<name>@<device>', ATLAS_URL, ATLAS_KEY, ATLAS_RUN_ID} })`. `cmd[0]` is resolved on PATH by hand (on Windows through PATHEXT, preferring a real `.exe` over a `.cmd`/`.bat` shim). `{prompt}` is substituted as one argv element; if no element contains it the prompt is written to the child's stdin, which is then closed. The prompt is prefixed with a fixed preamble: who summoned it, the task and project, and "check in as `<agent>`, claim the task, post a `result` when done or a `question` with `needs_reply` if blocked".
- **While it runs**: stdout and stderr go to a ring buffer; the last ≤2 KB, ANSI-stripped, is pushed as `tail` when it changes, at most every 20s, so the task row shows progress. Overrunning `timeoutMinutes`, or being switched to `cancelled` by someone else, sends SIGTERM and then SIGKILL 10s later. A `cancelled` run keeps that status — the runner only adds `endedAt` and `tail`.
- **On exit**: `run.put {status, exit, endedAt, tail}`. Then, if no message `by` that agent with kind `result` or `question` was posted since the run started, the runner posts a `result` itself — channel = the run's project (else the task's, else `general`), `taskId` set, `to` the summoner, text = the exit status and the tail. That check waits for a successful pull, so an outage delays it rather than losing it; every push is queued and retried with a 5s→60s backoff, and `eid` makes the retry idempotent.
- **Lifecycle**: SIGINT/SIGTERM terminates the children and marks their runs `failed` with `runner stopped` (no result message — a shutdown is not an answer). At startup, any run marked `running` by *this* device that the runner has no child for is marked `failed` with `runner restarted`.
- **CLI**: no flags runs forever; `--once` does one cycle, then waits out whatever it started, then exits (tests, cron); `--check` validates the config, finds each command on PATH, does one authenticated pull, prints what it would offer and exits 0/1; `--verbose` narrates to stderr. `app/runner/install.sh` copies the runner and `work-core.js` to `~/.atlas/runner/` and installs a LaunchAgent (macOS) or a systemd `--user` unit (Linux), prints the Task Scheduler one-liner on Windows, and takes `uninstall`.
- **Who may summon**: only events pushed with the workspace key. Share-link collaborators cannot create runs (the `task`/`message` actions are the only things they can append). What a summoned agent is allowed to do on the device is entirely the command line in that device's config — the runner adds no permissions flags of its own. The key itself never reaches a log, a console or an error; it goes to the `x-atlas-owner` header and the child's environment, nowhere else.
- **Known limitation**: on Windows a `.cmd`/`.bat` shim (how npm installs `claude` and `codex`) cannot be spawned without a shell, so those go through `cmd.exe` — and the prompt is then *never* put on the command line, only on stdin, with the remaining arguments refused if they contain characters `cmd.exe` would reinterpret. Pointing `cmd[0]` at a real executable avoids that path. Untested on real Windows and Linux hosts.
- **From an agent**: MCP tool `atlas_summon { to, prompt, task?, project?, cwd? }`, and `atlas_runs { to?, status? }` to see how it went.
- **From the app**: on a task, **Run with ▸** lists `sel.summonable(state)`; picking one creates the run with a prompt built from the task (editable before sending). The task row shows the run's status and its tail. An offline device simply picks the run up when it is back, unless it has expired.
