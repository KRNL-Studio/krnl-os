/* Sample database for the design preview: one database with a table, a board and a calendar view.
   Rows and views are answered from here; mutations in the preview do nothing. */
type Any = any;

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const WS = 'ws1';
const DB = 'db_roadmap';

const options = (list: [string, string, string][]) => list.map(([id, name, color]) => ({ id, name, color }));
const properties: Any[] = [
  { id: 'title', name: 'Name', type: 'title' },
  {
    id: 'status',
    name: 'Status',
    type: 'status',
    settings: {
      options: options([
        ['todo', 'To do', '#8a8496'],
        ['progress', 'In progress', '#eab308'],
        ['review', 'In review', '#a855f7'],
        ['done', 'Done', '#22c55e'],
        ['blocked', 'Blocked', '#ef4444'],
      ]),
    },
  },
  { id: 'owner', name: 'Owner', type: 'person' },
  { id: 'due', name: 'Due', type: 'date' },
  {
    id: 'priority',
    name: 'Priority',
    type: 'select',
    settings: {
      options: options([
        ['high', 'High', '#ef4444'],
        ['medium', 'Medium', '#f97316'],
        ['low', 'Low', '#3b82f6'],
      ]),
    },
  },
  {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: {
      options: options([
        ['design', 'Design', '#a855f7'],
        ['design-qa', 'Design, QA', '#14b8a6'],
        ['backend', 'Backend', '#6366f1'],
      ]),
    },
  },
  { id: 'estimate', name: 'Estimate (days)', type: 'number' },
  { id: 'shipped', name: 'Shipped', type: 'checkbox' },
];

const people = ['m1', 'm2', 'm3'];
const titles: [string, string, string, string[], number, boolean, string][] = [
  ['Ship the new table grid', 'progress', 'high', ['design', 'backend'], 5, false, '2026-10-14'],
  ['Personal views stay local until saved', 'review', 'high', ['design-qa'], 2, false, '2026-10-12'],
  ['Paste from spreadsheets without shifting rows', 'done', 'medium', ['backend'], 3, true, '2026-10-02'],
  ['Phone card list for database tables', 'todo', 'medium', ['design'], 4, false, '2026-10-20'],
  ['Board columns for removed options', 'todo', 'low', ['backend'], 1, false, '2026-10-22'],
  ['Confirm destructive actions', 'done', 'high', ['design-qa', 'design'], 1, true, '2026-10-05'],
  ['Calendar week mode', 'blocked', 'low', [], 3, false, '2026-10-28'],
  ['Filter builder with groups', 'progress', 'medium', ['design'], 6, false, '2026-10-18'],
  ['Stop duplicate rows on retry', 'review', 'high', ['backend'], 2, false, '2026-10-11'],
  ['Export CSV without context rows', 'done', 'low', ['backend'], 1, true, '2026-09-30'],
  ['Timeline zoom presets', 'todo', 'low', ['design'], 2, false, ''],
  ['Keyboard Tab leaves the grid', 'progress', 'medium', ['design-qa'], 1, false, '2026-10-15'],
];

const rows = titles.map(([title, status, priority, tags, estimate, shipped, due], i) => ({
  _id: `r${i + 1}`,
  _creationTime: NOW - (30 - i) * DAY,
  databaseId: DB,
  workspaceId: WS,
  values: {
    title,
    status,
    owner: [people[i % people.length]],
    ...(due ? { due: { start: due } } : {}),
    priority,
    tags,
    estimate,
    shipped,
  },
  order: (i + 1) * 1024,
  createdBy: 'm1',
  editedBy: 'm1',
  editedAt: NOW - i * 3600_000,
  archived: false,
  sequence: i + 1,
  searchText: title.toLowerCase(),
}));

export const databaseMembers = [
  { id: 'm1', name: 'Rohit Goyal' },
  { id: 'm2', name: 'Maya Shah' },
  { id: 'm3', name: 'Anirudh Dash' },
];

/** The same people as members:list rows, for the members the database rows point at. */
export const databaseMemberRows = databaseMembers.map((m) => ({
  member: { _id: m.id, name: m.name, kind: 'human', role: 'member' },
  email: undefined,
  status: undefined,
  grants: [],
}));


const views: Any[] = [
  { _id: 'v_all', databaseId: DB, name: 'All tasks', type: 'table', config: {}, visibility: 'shared', order: 1 },
  {
    _id: 'v_board',
    databaseId: DB,
    name: 'Board',
    type: 'board',
    config: { groupBy: 'status' },
    visibility: 'shared',
    order: 2,
  },
  {
    _id: 'v_cal',
    databaseId: DB,
    name: 'Calendar',
    type: 'calendar',
    config: { settings: { dateProperty: 'due' } },
    visibility: 'shared',
    order: 3,
  },
  {
    _id: 'v_time',
    databaseId: DB,
    name: 'Timeline',
    type: 'timeline',
    config: { settings: { dateProperty: 'due', timelineZoom: 'week' } },
    visibility: 'shared',
    order: 4,
  },
  {
    _id: 'v_gallery',
    databaseId: DB,
    name: 'Gallery',
    type: 'gallery',
    config: { settings: { cardSize: 'medium' } },
    visibility: 'shared',
    order: 5,
  },
];

const database = {
  _id: DB,
  _creationTime: NOW - 40 * DAY,
  workspaceId: WS,
  projectId: 'p_atlas',
  name: 'Roadmap',
  description: 'What ships next, who owns it, and when',
  properties,
  rowCount: rows.length,
  nextSequence: rows.length + 1,
  archived: false,
  createdBy: 'm1',
  storedComputed: [],
};

function groupsFor(property: string) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = JSON.stringify((row.values as Any)[property] ?? null);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => ({ value: JSON.parse(key), count }));
}

function view(args: Any) {
  const request = args?.request ?? {};
  const search = String(request.search ?? '').toLowerCase();
  const picked = rows.filter((r) => !search || r.searchText.includes(search));
  return {
    rows: picked,
    cursor: null,
    total: picked.length,
    groups: request.groupBy ? groupsFor(request.groupBy) : [],
    aggregates: {},
  };
}

/* An App Page on the roadmap, so the preview shows the Apps tab's cards: three figures, the open work, and a table
   whose filter matches nothing. */
const appPage = {
  _id: 'ui_roadmap',
  workspaceId: WS,
  projectId: 'p_atlas',
  title: 'Roadmap at a glance',
  icon: null,
  pinned: true,
  version: 1,
  createdAt: NOW - 3 * DAY,
  updatedAt: NOW - DAY,
};
const appPageSpec = {
  specVersion: 1,
  id: 'page_roadmap',
  title: 'Roadmap at a glance',
  locale: 'en-US',
  root: {
    id: 'grid',
    type: 'grid',
    columns: 3,
    children: [
      { id: 'kpi_open', type: 'kpi_card', title: 'Tasks', databaseId: DB, aggregation: 'count', format: 'number' },
      {
        id: 'kpi_estimate',
        type: 'kpi_card',
        title: 'Estimate',
        databaseId: DB,
        propertyId: 'estimate',
        aggregation: 'sum',
        format: 'number',
        caption: 'Days, all tasks',
      },
      {
        id: 'kpi_done',
        type: 'kpi_card',
        title: 'Done',
        databaseId: DB,
        aggregation: 'count',
        format: 'number',
        filter: { propertyId: 'status', op: 'equals', value: 'done' },
      },
      {
        id: 'table_open',
        type: 'data_table',
        span: 3,
        title: 'In progress',
        databaseId: DB,
        propertyIds: ['title', 'status', 'owner', 'due'],
        filter: { propertyId: 'status', op: 'equals', value: 'progress' },
      },
      {
        id: 'table_blocked',
        type: 'data_table',
        span: 3,
        title: 'Blocked and high priority',
        databaseId: DB,
        propertyIds: ['title', 'status', 'owner'],
        filter: {
          op: 'and',
          filters: [
            { propertyId: 'status', op: 'equals', value: 'blocked' },
            { propertyId: 'priority', op: 'equals', value: 'high' },
          ],
        },
      },
    ],
  },
};

export const databaseAnswers: Record<string, (args: Any) => Any> = {
  // The App Page reads the database's name and the record page its rights, as `databases:open` gives them.
  'databases:get': () => ({ database, views, memberId: 'm1', canEdit: true, canComment: true }),
  'uiPages:list': (a) => (!a?.projectId || a.projectId === 'p_atlas' ? [appPage] : []),
  'uiPages:get': (a) =>
    a?.pageId === appPage._id
      ? {
          ...appPage,
          spec: appPageSpec,
          widgets: [],
          bindings: [{ path: 'root', databaseId: DB, databaseName: database.name, status: 'ok', write: false }],
          canEdit: true,
        }
      : null,
  'databases:open': () => ({
    database,
    views,
    memberId: 'm1',
    canEdit: true,
    canComment: true,
    request: {},
    initial: undefined,
  }),
  'databases:view': view,
  'databases:prepareView': () => null,
  'databaseSubitems:list': () => [],
  'databaseTemplates:list': () => [],
  'databaseRelations:targets': () => [],
};
