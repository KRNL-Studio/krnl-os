import type { FunctionReturnType } from 'convex/server';
import type { api, PermissionGroup } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { calendarDay, day } from '@/lib/dates';
import { looksLikeId, tableNumberOf } from '@/lib/ids';

/* A call an AI asks to make, said to the person who allows it or not. Every field of the call is said here in words or by the name
   of the thing it points at, or is on the list of fields that change nothing (QUIET). One this file has never heard of is shown as it
   came. tests/inbox-call.test.ts goes over every tool to hold it to that. */

export type Approval = FunctionReturnType<typeof api.approvals.list>[number];
type Call = Pick<Approval, 'action' | 'about' | 'args'> & Partial<Pick<Approval, 'names'>>;
type Thing = Approval['about'][number];
type Rec = Record<string, unknown>;

export type Sent = {
  /** What it does, in sentences: "Replaces the whole document." */
  notes: string[];
  /** What it is about, by name. */
  things: Thing[];
  /** The rest, each beside the name of its field. `path` opens the thing it names. */
  facts: { name: string; value: string; path?: string }[];
  /** What it would write. `plain` is text to show as it is, and not as Markdown. */
  words: { name: string; text: string; plain?: boolean }[];
};

/** Fields that keep the call straight between two programs, and change nothing. */
const QUIET = new Set(
  `agent cursor limit dry_run dedupe_key batch_id by_id schema_hash not_duplicate confirm confirmation sourceId sourceHash
   baseVersion expected_version expectedRevision expectedMetadataVersion`.split(/\s+/),
);
/** The same in one tool: the version of the issue it has read, so it is refused when that has changed. */
const QUIET_IN = new Set(['issue_update.revision', 'issue_update.description_revision', 'work_result.revision']);

/** Where it all is, or nothing when that is more than one place. */
export function where({ about }: Pick<Approval, 'about'>): string {
  const places = about.flatMap((a) => a.place ?? []);
  const all = new Set(places.length ? places : about.filter((a) => tableOf(a.id) === KINDS.project).map((a) => a.title));
  return all.size === 1 ? [...all][0] : '';
}

/** The tables of the core, by number, as a person calls what is in them. */
const NOUNS: Record<number, [string, string]> = {
  10008: ['issue', 'issues'],
  10005: ['document', 'documents'],
  10110: ['database', 'databases'],
  10111: ['database row', 'database rows'],
  10003: ['canvas', 'canvases'],
  10004: ['channel', 'channels'],
  10012: ['project', 'projects'],
  10100: ['folder', 'folders'],
  10010: ['message', 'messages'],
  10009: ['member', 'members'],
  10014: ['run', 'runs'],
  10112: ['database view', 'database views'],
  10131: ['database form', 'database forms'],
  10130: ['row template', 'row templates'],
  10114: ['comment', 'comments'],
  10390: ['comment', 'comments'],
  10190: ['dev mode site', 'dev mode sites'],
  10320: ['pull request', 'pull requests'],
  10310: ['repository', 'repositories'],
  40010: ['app page', 'app pages'],
  40011: ['widget', 'widgets'],
  40016: ['hand-off', 'hand-offs'],
  540: ['file', 'files'],
};
const KINDS: Record<string, number> = { issue: 10008, doc: 10005, database: 10110, row: 10111, board: 10003, channel: 10004, project: 10012 };
const THINGS: [string, string] = ['thing', 'things'];

/** The things a call's `does` can speak of, longest first, and the table each is in. */
const PHRASES: [string, number][] = [
  ['a comment on a database row', 10114],
  ['a comment on a canvas', 10390],
  ['a database row', 10111],
  ['a database form', 10131],
  ['a database view', 10112],
  ['a row template', 10130],
  ['a dev mode site', 10190],
  ["an agent's run", 10014],
  ['its message', 10010],
  ['a file', 540],
  ['an issue', 10008],
  ['a document', 10005],
  ['a database', 10110],
  ['a canvas', 10003],
  ['an app page', 40010],
  ['a widget', 40011],
  ['a hand-off', 40016],
  ['a project', 10012],
  ['a folder', 10100],
  ['a channel', 10004],
  ['an agent', 10009],
  ['someone', 10009],
];
const PHRASE = new RegExp(`\\b(${[...PHRASES.map(([p]) => p), 'a database property', 'a GitHub repository'].sort((a, b) => b.length - a.length).join('|')})(?=$|'s|\\s)`, 'g');
const MAKES = /_(add|create|import|write|save)$/;

/** The fields that say which thing a call is about, before the ones that say where it goes. */
const SUBJECTS = 'id key ids targets items undo row row_ids rows issue doc database board channel folder comment message storageId view form template site member to project'.split(' ');

const quoted = (name: string) => (/^[“#]/.test(name) ? name : `“${name}”`);
const an = (noun: string) => `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const tableOf = (id: unknown) => (typeof id === 'string' ? (tableNumberOf(id) ?? 0) : 0);
/** Whether it is an id. One of a table with a high number is longer than `looksLikeId` takes. */
const isId = (value: unknown) => typeof value === 'string' && (looksLikeId(value) || tableNumberOf(value) !== null);

/** "GAR-12 Old menu" without the key. */
export const unkeyed = (title: string) => title.replace(/^[A-Z][A-Z0-9]*-\d+ /, '');

/** Whether a thing is what a call calls "GAR-12", "general", "Launch" or by its id. */
function goesBy({ id, title }: Thing, value: string) {
  const [t, v] = [title.toLowerCase(), value.trim().toLowerCase()];
  return id === value || t === v || t === `#${v}` || (/^[a-z][a-z0-9]*-\d+$/.test(v) && t.startsWith(`${v} `));
}
const found = (q: Call, value: unknown) => {
  if (typeof value !== 'string') return undefined;
  // A project goes by its key too, which the core gives the name of.
  const project = q.names?.[value];
  return q.about.find((a) => goesBy(a, value)) ?? (project ? q.about.find((a) => tableOf(a.id) === 10012 && a.title === project) : undefined);
};

/** What each of the things it is about is called by the call: an id, a key or a name, with the kind it gives. */
function subjects(q: Call): { ref: string; table: number }[] {
  const refs = (key: string) =>
    list(q.args[key]).flatMap((v) => {
      const ref: unknown = isRec(v) ? (v.id ?? v.issueId) : v;
      return typeof ref === 'string' ? { ref, table: tableOf(found(q, ref)?.id ?? ref) || (isRec(v) ? (KINDS[String(v.kind)] ?? 0) : 0) } : [];
    });
  return SUBJECTS.flatMap(refs);
}

/* ---------------------------------------------------------------- the headline */

/** The one thing of a table the call is about, by its name, when that is short enough for a headline. */
function nameOf(q: Call, table: number): string | undefined {
  const main = subjects(q).find((s) => s.table === table && found(q, s.ref));
  const thing = main ? found(q, main.ref) : q.about.find((a) => tableOf(a.id) === table);
  if (!thing || thing.title.length > 60 + (table === 10008 ? 10 : 0)) return undefined;
  return table === 10009 ? aiName(thing.title) : quoted(table === 10008 ? unkeyed(thing.title) : thing.title);
}

/** "3 documents", "“Launch plan”", or for what goes "the document “Launch plan”". */
function these(q: Call, refs: { ref: string; table: number }[], full = false): string {
  const tables = [...new Set(refs.map((r) => r.table))];
  const [one, many] = (tables.length === 1 && NOUNS[tables[0]]) || THINGS;
  if (refs.length > 1) return `${refs.length} ${many}`;
  const name = refs[0] && nameOf(q, refs[0].table);
  return name ? (full ? `the ${one} ${name}` : name) : an(one);
}

function does(q: Call & Pick<Approval, 'does' | 'group'>): string {
  const { action, args } = q;
  const targets = subjects({ ...q, args: { targets: args.targets ?? args.items ?? args.ids ?? args.undo ?? (args.kind ? [{ kind: args.kind, id: args.id }] : args.id) } });
  const own = textOf(args.title) ?? textOf(args.name);
  const goes = q.group === 'delete';

  if (action === 'delete_forever') return `delete ${these(q, targets, true)} forever`;
  if (action === 'archive') return `${args.archived === false ? 'restore' : 'archive'} ${these(q, targets, true)}`;
  if (action === 'file' || action === 'issue_move' || action === 'doc_move') {
    const moved = targets.length ? targets : subjects({ ...q, args: Object.fromEntries(['issue', 'doc', 'board', 'channel', 'database'].map((k) => [k, args[k]])) });
    const some = these(q, moved);
    if (args.folder === '') return `take ${some} out of ${moved.length > 1 ? 'their folders' : 'its folder'}`;
    const under = found(q, args.parentId);
    const to = args.folder ? (nameOf({ ...q, args: { folder: args.folder } }, 10100) ?? 'a folder') : action === 'issue_move' && nameOf({ ...q, args: { project: args.project } }, 10012);
    return `move ${some}${under ? ` under ${quoted(under.title)}` : to ? ` to ${to}` : ''}`;
  }
  if (/^(doc|board|channel)_update$/.test(action)) {
    const it = q.does.replace(/^.* (an? \w+)$/, '$1').replace(PHRASE, (p) => phrase(q, p, false));
    if (typeof args.archived === 'boolean') return `${args.archived ? 'archive' : 'restore'} ${it}`;
    return own && Object.keys(args).every((k) => ['id', 'channel', 'project', 'title', 'name', 'agent'].includes(k)) ? `rename ${it} to ${quoted(own)}` : `change ${it}`;
  }
  const channel = nameOf(q, 10004);
  if (action === 'post' && channel) return `post in ${channel}`;
  if (action === 'issue_add' && list(args.issues).length > 1) return `file ${list(args.issues).length} issues`;

  let first = MAKES.test(action) && !args.id && own && own.length <= 60 ? quoted(own) : undefined;
  let said = q.does;
  if (action === 'issue_check' && args.done === false) said = said.replace(/^tick/, 'untick');
  if (targets.length > 1) said = said.replace(/\bseveral issues\b/, `${targets.length} issues`);
  return said.replace(PHRASE, (p) => {
    if (first) {
      const made = first;
      first = undefined;
      return made;
    }
    const table = PHRASES.find(([words]) => words === p)?.[1];
    const same = targets.filter((t) => t.table === table).length;
    if (table && same > 1) return `${same} ${NOUNS[table][1]}`;
    return phrase(q, p, goes);
  });
}

/** "an issue" as its name, where the call says which. */
function phrase(q: Call, words: string, full: boolean): string {
  const { args, names } = q;
  if (words === 'a GitHub repository') return textOf(args.repo) ? `the GitHub repository ${quoted(textOf(args.repo)!)}` : words;
  if (words === 'a database property') {
    const given = textOf(args.property_id) ?? textOf(args.property);
    const name = given && (names?.[given] ?? given);
    return name && name.length <= 60 ? `the database property ${quoted(name)}` : words;
  }
  const table = PHRASES.find(([p]) => p === words)![1];
  const name = nameOf(q, table);
  if (!name) return words;
  return full && table !== 10009 ? `the ${NOUNS[table][0]} ${name}` : name;
}

/** "Claude wants to delete 3 issues forever". */
export const wants = (q: Call & Pick<Approval, 'asker' | 'does' | 'group'>): string => `${aiName(q.asker)} wants to ${does(q)}`;

/** What saying "always" turns off, as a person would put it. */
const BEFORE: Record<PermissionGroup, string> = {
  issues: 'it changes issues',
  docs: 'it changes documents',
  chat: 'it posts in chat',
  databases: 'it changes databases',
  boards: 'it changes canvases',
  pages: 'it changes app pages',
  handoffs: 'it leaves or takes a hand-off',
  workspace: 'it changes projects and settings',
  agents: 'it starts an agent',
  delete: 'it deletes anything',
};
export const always = (q: Pick<Approval, 'asker' | 'group'>) => `Always means ${aiName(q.asker)} stops asking before ${BEFORE[q.group]}.`;

/* ---------------------------------------------------------------- what it sent */

/** What a field is called, where its own name does not say it. */
const LABELS: Record<string, string> = {
  board: 'Canvas',
  boards: 'Canvases',
  parentId: 'Parent',
  assigneeId: 'Assignee',
  issueId: 'Issue',
  databaseId: 'Database',
  storageId: 'File',
  property_id: 'Property',
  template_id: 'Template',
  propertyId: 'Property',
  row_ids: 'Rows',
  key_property: 'Finds a row again by',
  supersededBy: 'Replaced by',
  docType: 'Type',
  sourceUrl: 'Source',
  source: 'Comes from',
  reviewDueAt: 'Review by',
  reply_to: 'In reply to',
  members: 'Who can open it',
  perms: 'Can use',
  max_uses: 'Uses at most',
  expires_in_days: 'Days until it ends',
  html_bundle: 'Its code',
  blocks: 'Contents',
  bundle: 'The template',
  spec: 'The page',
  manifest: 'The widget',
  cwd: 'Works in',
  ref: 'Shown by',
  automation: 'Pull requests move issues',
  no_repository: 'Has no code',
  stray: 'Repository',
  url: 'Address',
  key: 'Key',
  add_labels: 'Adds labels',
  remove_labels: 'Takes off labels',
  accept: 'Links',
  dismiss: 'Turns down',
  dueDate: 'Due',
  markdown: 'Text',
  filters: 'Only where',
  values: 'Sets',
};
const label = (key: string) => LABELS[key] ?? capital(key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase());

/** Nothing, as a person would say it of that field. */
const NONE: Record<string, string> = { assignee: 'Nobody', assigneeId: 'Nobody', due: 'No date', dueDate: 'No date', folder: 'No folder' };

const PRIORITY = ['No priority', 'Urgent', 'High', 'Medium', 'Low'];
const human = (word: unknown) => (typeof word === 'string' ? (word === 'todo' ? 'To do' : capital(word.replace(/_/g, ' '))) : undefined);
const FEED: Record<string, string> = { off: 'Nothing', pulls: 'Merged pull requests', pushes: 'Every push to its main branch' };

/** Values that are a code, by their field, or by the tool and the field. */
const VALUES: Record<string, (value: unknown) => string | undefined> = {
  status: human,
  docType: human,
  verdict: human,
  visibility: human,
  role: human,
  priority: (v) => (typeof v === 'number' ? PRIORITY[v] : undefined),
  due: (v) => (typeof v === 'string' && v ? calendarDay(v) : undefined),
  dueDate: (v) => (typeof v === 'string' && v ? calendarDay(v) : undefined),
  reviewDueAt: (v) => (typeof v === 'number' ? day(v) : undefined),
  'post.kind': human,
  'release_feed_set.mode': (v) => FEED[String(v)],
  'folder_access.members': (v) => (v === null ? 'Everyone in the project' : Array.isArray(v) && !v.length ? 'Only owners and admins' : undefined),
  'member_access.perms': (v) => (v === null ? 'Nothing of their own any more' : undefined),
};

/** Fields that are a yes. Any other answer is said as a fact. */
const YES: Record<string, string> = {
  claim: 'Takes the work, and marks it in progress.',
  take_over: 'Takes it from the person who has it.',
  reopen: 'Opens it again if it is finished.',
  close_with_open_children: 'Closes it although it has open sub-issues.',
  create_project: 'Makes the project if there is none by that name.',
  create_properties: 'Adds the columns the database does not have.',
  needs_reply: 'Asks for an answer.',
  resolved: 'Marks the thread as settled.',
};

const FOREVER = 'What is deleted forever cannot be brought back.';
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What the call does that no single field says, and the fields these sentences have said. */
function sentences(q: Call): { notes: string[]; said: string[] } {
  const { action, args } = q;
  const appends = args.mode === 'append';
  switch (action) {
    case 'delete_forever':
      // The kind of the one thing is in the headline.
      return { notes: [FOREVER], said: args.id !== undefined && args.targets === undefined && KINDS[String(args.kind)] ? ['kind'] : [] };
    case 'doc_write': {
      const there = args.create !== true && (args.id !== undefined || q.about.some((a) => tableOf(a.id) === 10005 && goesBy(a, String(args.title))));
      const said = [...(args.create === true ? ['create'] : []), ...(there || !appends ? ['mode'] : [])];
      return { notes: [!there ? `Makes a new document${args.create === true ? '' : ', as you have none with this title'}.` : appends ? 'Adds to the end.' : 'Replaces the whole document.'], said };
    }
    case 'db_row_page':
      return { notes: [appends ? 'Adds to the end of the page.' : 'Replaces the whole page.'], said: ['mode'] };
    case 'knowledge_import':
      return { notes: [args.expectedRevision === undefined ? 'Makes a new document.' : 'Replaces the document it brought in before.'], said: [] };
    case 'doc_restore':
      return { notes: [`Goes back to version ${String(args.revision)}.`], said: ['revision'] };
    case 'issue_undo':
      return { notes: [`Undoes ${many(list(args.undo).length, 'change')}.`], said: [] };
    case 'issue_check': {
      const item = typeof args.item === 'number' ? `item ${args.item}` : quoted(textOf(args.item) ?? 'an item');
      return { notes: [`${args.done === false ? 'Unticks' : 'Ticks'} ${item}.`], said: ['item', 'done'] };
    }
    case 'folder_delete':
      return { notes: ['What is in it moves up to the folder above.'], said: [] };
    case 'db_property_remove':
      return { notes: ['Every row loses its value.'], said: [] };
    case 'db_property_convert':
      return { notes: ['A value that does not fit the new type is cleared.'], said: [] };
    case 'db_rows_update':
      return args.row_ids || args.edits ? { notes: [], said: [] } : { notes: [`Changes every row that matches, up to ${typeof args.limit === 'number' ? args.limit : 500}.`], said: [] };
    case 'archive':
      return { notes: [], said: ['archived'] };
    case 'doc_update':
    case 'board_update':
    case 'channel_update':
      return { notes: [], said: typeof args.archived === 'boolean' ? ['archived'] : [] };
    default:
      return { notes: [], said: [] };
  }
}

const OPERATORS: Record<string, string> = {
  equals: 'is',
  not_equals: 'is not',
  contains: 'contains',
  not_contains: 'does not contain',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  empty: 'is empty',
  not_empty: 'is not empty',
};

/** What each edit of a board does. */
const EDITS: Record<string, string> = {
  text: 'Change words',
  items: 'Change a list',
  tick: 'Tick an item',
  style: 'Change the look',
  resize: 'Change the size',
  move: 'Move a card',
  delete: 'Take a card away',
  add_part: 'Add a part',
  remove_part: 'Take a part away',
  move_part: 'Move a part',
  connect: 'Draw an arrow',
  disconnect: 'Take an arrow away',
  board: 'Change the canvas',
  frame: 'Add a frame',
  edit_frame: 'Change a frame',
  remove_frame: 'Take a frame away',
};

/** Fields that hold the words that would be written, as Markdown. */
const CONTENT = new Set(['text', 'markdown', 'description', 'body', 'comment', 'prompt']);
/** Fields whose words are what would be written, so an id in them is shown as it is. */
const OWN_WORDS = new Set([...CONTENT, 'title', 'name', 'headline', 'quote', 'code', 'summary', 'what', 'why', 'doing', 'state', 'next', 'outcome']);
const CALLED = new Set(['title', 'name', 'headline']);
/** Of these, what a new text takes the place of. */
const REPLACES = /_update\.description$/;
/** The fields whose things stand in the list of what the call is about, and not beside a field's name. */
const ABOUT = new Set(['id', 'ids', 'targets', 'items', 'row', 'row_ids', 'rows']);
/** The longest value that stands beside its field's name. A longer one gets a box. */
const BESIDE = 160;
/** The core looks at this many things of a list. */
const NAMED = 50;

const cannotSee = (n: number, of = n) => (of > NAMED ? `${n} more` : `${n === 1 ? 'one' : n} you cannot see`);

/** Everything the call sent, in words. */
export function sent(q: Call): Sent {
  const { action, args } = q;
  const { notes, said } = sentences(q);
  const facts: Sent['facts'] = [];
  /** What stands with the things, for the ones that have no name. */
  const unseen: Sent['facts'] = [];
  const words: Sent['words'] = [];
  /** The things said beside a field already. */
  const beside = new Set<Thing>();

  /** A text of the call as a person knows it, or nothing for an id of something they cannot see. */
  const name = (value: string): string | undefined => {
    const thing = found(q, value);
    if (thing) {
      beside.add(thing);
      return aiName(thing.title);
    }
    const inside = q.names?.[value];
    if (inside) return aiName(inside);
    if (value === 'me') return 'You';
    return isId(value) ? undefined : value;
  };
  const shown = (value: unknown, key = ''): string => {
    if (key === 'kind' && value === 'board' && action.startsWith('board_')) return 'canvas';
    const known = (VALUES[`${action}.${key}`] ?? VALUES[key])?.(value);
    if (known !== undefined) return known;
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string' && value.trim()) return OWN_WORDS.has(key) ? value : (name(value) ?? cannotSee(1));
    if (Array.isArray(value) && value.length) {
      if (value.some((v) => typeof v === 'object' && v !== null)) {
        const lines = value.map((v) => shown(v, key));
        return lines.join(lines.length > 1 && lines.some((l) => l.includes('\n')) ? '\n\n' : '\n');
      }
      const names = value.map((v) => (typeof v === 'string' && v.trim() ? name(v) : shown(v)));
      const hidden = names.filter((n) => n === undefined).length;
      return [...names.filter((n) => n !== undefined), ...(hidden ? [cannotSee(hidden, value.length)] : [])].join(', ');
    }
    if (isRec(value) && Object.keys(value).length) return key === 'filters' ? condition(value) : record(value);
    return value === null && action === 'db_view_save' ? 'Cleared' : (NONE[key] ?? 'None');
  };
  /** The fields of a record in one line, or a line for each when one of them has records of its own. */
  const record = (value: Rec): string => {
    // What it is called comes first. The core sends the fields by their names.
    const pairs = Object.entries(value)
      .sort(([a], [b]) => Number(CALLED.has(b)) - Number(CALLED.has(a)))
      .map(([k, v]) => `${q.names?.[k] ?? label(k)}: ${shown(v, k).replace(/\n/g, '\n  ')}`);
    return pairs.join(pairs.some((p) => p.includes('\n')) ? '\n' : ', ');
  };
  const condition = (value: Rec): string => {
    const { op, filters, property, value: than, ...rest } = value;
    if (Array.isArray(filters) && !Object.keys(rest).length) return filters.map((f) => (isRec(f) ? condition(f) : shown(f))).join(op === 'or' ? ' or ' : ' and ');
    if (typeof property !== 'string' || typeof op !== 'string' || Object.keys(rest).length) return record(value);
    return [name(property) ?? cannotSee(1), OPERATORS[op] ?? op, ...(than === undefined ? [] : [shown(than)])].join(' ');
  };
  const fact = (title: string, value: string, path?: string) => {
    if (value.length > BESIDE || value.includes('\n')) words.push({ name: title, text: value, plain: true });
    else facts.push({ name: title, value, ...(path && { path }) });
  };

  /** Things that stand by name in the list above, so only the ones without a name are said here, and what a record says besides. */
  const about = (values: unknown[], key: string) => {
    const hidden = new Map<string, number>();
    for (const value of values) {
      const { id, kind, ...rest } = isRec(value) ? value : { id: value, kind: undefined };
      const table = tableOf(id) || (typeof kind === 'string' ? KINDS[kind] : 0) || 0;
      const [one, some] = NOUNS[table] ?? NOUNS[SUBJECT_OF.find(([a]) => a.test(action))?.[1] ?? 0] ?? THINGS;
      const thing = found(q, id);
      if (!thing && isId(id)) hidden.set(`${one}/${some}`, (hidden.get(`${one}/${some}`) ?? 0) + 1);
      else if (!thing) fact(capital(one), shown(id));
      if (Object.keys(rest).length) fact(thing ? thing.title : capital(one), record(rest), thing?.path);
      else if (kind !== undefined && (typeof kind !== 'string' || !KINDS[kind])) fact(label('kind'), shown(kind));
    }
    for (const [nouns, n] of hidden) {
      const [one, some] = nouns.split('/');
      unseen.push({ name: capital(n === 1 && values.length <= NAMED ? one : some), value: cannotSee(n, values.length) });
    }
    if (!values.length) fact(label(key), 'None');
  };

  /** A list of changes, each beside the thing it changes. */
  const changes = (key: string, items: Rec[]) => {
    for (const item of items) {
      if (key === 'undo' && isRec(item.before)) {
        const { before, after } = item;
        const goesBack = Object.entries(before).filter(([k, v]) => !isRec(after) || JSON.stringify(after[k]) !== JSON.stringify(v));
        const thing = found(q, item.issueId);
        if (thing) beside.add(thing);
        fact(thing?.title ?? 'An issue you cannot see', `Goes back to ${record(Object.fromEntries(goesBack.length ? goesBack : Object.entries(before)))}`, thing?.path);
        continue;
      }
      const { id, op, ...rest } = item;
      const thing = found(q, id);
      if (thing) beside.add(thing);
      const lead = typeof op === 'string' ? (EDITS[op] ?? human(op)!) : (thing?.title ?? (id === undefined ? label(key) : `${capital(NOUNS[tableOf(id)]?.[0] ?? 'thing')}: ${shown(id)}`));
      fact(lead, record(typeof op === 'string' && id !== undefined ? { id, ...rest } : rest) || 'None', thing?.path);
    }
  };

  for (const [key, value] of Object.entries(args)) {
    if (QUIET.has(key) || QUIET_IN.has(`${action}.${key}`) || said.includes(key)) continue;
    if (value === true && YES[key]) {
      notes.push(YES[key]);
      continue;
    }
    const issueKey = key === 'key' && /^(issue|review)_/.test(action);
    if ((ABOUT.has(key) && !(key === 'rows' && list(value).some(isRec))) || issueKey) {
      about(list(value), key);
      continue;
    }
    if (CONTENT.has(key) && textOf(value)) {
      if (REPLACES.test(`${action}.${key}`)) notes.push('Replaces the description.');
      else if (key === 'comment') notes.push('Adds a comment.');
      words.push({ name: label(key), text: textOf(value)! });
      continue;
    }
    if (key === 'blocks' && Array.isArray(value) && value.length) {
      words.push({ name: label(key), text: value.map((b) => blockText(b, shown)).join('\n'), plain: true });
      continue;
    }
    if ((key === 'edits' || key === 'undo' || key === 'changes') && Array.isArray(value) && value.length && value.every(isRec)) {
      changes(key, value);
      continue;
    }
    const thing = found(q, value);
    fact(label(key), shown(value, key), thing?.path);
  }
  // Left out, the folder is none, so what is moved leaves the one it is in.
  if ((action === 'issue_move' || action === 'doc_move') && args.folder === undefined) fact('Folder', NONE.folder);
  return { notes, things: q.about.filter((a) => !beside.has(a)), facts: [...unseen, ...facts], words };
}

/** What `id` is in a tool that takes a name for it too. */
const SUBJECT_OF: [RegExp, number][] = [
  [/^(issue|review|work)_/, 10008],
  [/^doc_/, 10005],
  [/^board_/, 10003],
  [/^db_/, 10111],
  [/^(message_|delete_message|resolve)/, 10010],
  [/^run_/, 10014],
  [/^handoff_/, 40016],
];

const PLAIN_PROPS: Rec = { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' };
/** One block of a document as text: its words, its links, what it shows, and what is inside it. */
function blockText(block: unknown, shown: (value: unknown) => string, deep = ''): string {
  if (!isRec(block)) return deep + shown(block);
  const { type, content, children, props, id: _, ...rest } = block;
  const inline = (part: unknown): string => {
    if (!isRec(part)) return shown(part);
    const { type: __, text, href, content: inner, styles: ___, ...more } = part;
    const said = [text, inner].flatMap((t) => (t === undefined ? [] : Array.isArray(t) ? t.map(inline).join('') : typeof t === 'string' ? t : shown(t))).join('');
    return `${said}${href === undefined ? '' : ` (${shown(href)})`}${Object.keys(more).length ? ` (${shown(more)})` : ''}`;
  };
  const text = content === undefined ? '' : Array.isArray(content) ? content.map(inline).join('') : typeof content === 'string' ? content : shown(content);
  const set = Object.fromEntries(Object.entries(isRec(props) ? props : {}).filter(([k, v]) => PLAIN_PROPS[k] !== v && v !== ''));
  const more = { ...(props !== undefined && !isRec(props) ? { props } : {}), ...set, ...rest };
  const kind = type === 'paragraph' || type === undefined ? '' : `${human(type) ?? shown(type)}: `;
  const line = `${deep}${kind}${text}${Object.keys(more).length ? ` (${shown(more)})` : ''}`;
  return [line, ...list(children).map((c) => blockText(c, shown, `${deep}  `))].join('\n');
}

/** Whether the headline alone says everything the call would do, so it can be allowed without opening it. */
export function saysItAll(q: Call & Pick<Approval, 'asker' | 'does' | 'group'>): boolean {
  const { notes, things, facts, words } = sent(q);
  const said = notes.every((n) => n === FOREVER) && !facts.length && !words.length;
  return said && things.length === 1 && wants(q).includes(unkeyed(things[0].title));
}
