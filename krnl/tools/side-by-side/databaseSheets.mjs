/* databaseSheets.ts and googleSheets.ts: the refusals of the UI's databaseSheets:load and the agent's
   db_import_sheet that come before any request to Google, on this script's own key and database.
   shx has no membership. No step names a link that parses, or a tab that would be looked up, so neither
   side reaches the network: imports from a sheet are covered by the Rust fixtures
   (database_sheets/tests.rs), which answer for Google as databaseSheets.test.ts does.
   Refusals after `authorize` take one of the member's 20 sheet requests a minute; the run's person and
   the bot each take fewer than 10 here. */
import { agent, by, m, mayFail, signIn, step } from './lib.mjs';
const BOT = 'Sheets Side Bot';
const SHEET = 'https://docs.google.com/spreadsheets/d/side_by_side_sheet/edit';
const properties = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
];
const sheet = (args) => agent('db_import_sheet', (s) => ({ key: s.sheetsKey, agent: BOT, args: args(s) }));
const into = (more) => sheet((s) => ({ database: s.sheetsDb, sheet_link: SHEET, ...more }));
const load = (args) => step('action', 'databaseSheets:load', args);
export default [
  // keys:create returns {key,id}; only this key's first name, BOT, is used afterwards.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Sheets side by side' }), 'sheetsKey', (v) => v.key)),
  // databases:create returns its id; the database is new, with explicit property ids.
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Sheets side by side', properties }), 'sheetsDb'),
  // databaseSheets.ts:89 call, before `authorize`.
  sheet(() => ({ sheet_link: SHEET })),
  sheet(() => ({ database: 5, sheet_link: SHEET })),
  sheet(() => ({ database: 'not-an-id', sheet_link: SHEET })),
  into({ sheet_link: '' }),
  into({ sheet_link: 7 }),
  into({ sheet_link: `${SHEET}#${'x'.repeat(2000)}` }),
  into({ tab: '' }),
  into({ tab: 'x'.repeat(201) }),
  into({ tab: null }),
  into({ shet_link: SHEET }),
  // googleSheets.ts:20 parseSheetLink, after `authorize`.
  into({ sheet_link: 'not a link' }),
  into({ sheet_link: 'https://example.com/spreadsheets/d/abc/edit' }),
  into({ sheet_link: 'http://docs.google.com/spreadsheets/d/abc/edit' }),
  into({ sheet_link: 'https://docs.google.com:8443/spreadsheets/d/abc/edit' }),
  into({ sheet_link: 'https://me@docs.google.com/spreadsheets/d/abc/edit' }),
  into({ sheet_link: 'https://docs.google.com/spreadsheets/d/e/2PACX-abc/pubhtml' }),
  into({ sheet_link: `${SHEET}#gid=abc` }),
  into({ sheet_link: `${SHEET}?gid=12345678901` }),
  // databaseSheets.ts:74 load: arguments, membership, then the link and tab before any fetch.
  load((s) => ({ databaseId: s.sheetsDb })),
  load((s) => ({ databaseId: 'not-an-id', link: SHEET })),
  load((s) => ({ databaseId: s.sheetsDb, link: SHEET, tabs: true })),
  load((s) => ({ databaseId: s.sheetsDb, link: SHEET, tabsOnly: 'yes' })),
  signIn('shx'),
  by('shx', load((s) => ({ databaseId: s.sheetsDb, link: SHEET }))),
  load((s) => ({ databaseId: s.sheetsDb, link: 'https://example.com/x' })),
  load((s) => ({ databaseId: s.sheetsDb, link: 'https://example.com/x', tabsOnly: true })),
  load((s) => ({ databaseId: s.sheetsDb, link: `${SHEET}#gid=007x`, tabsOnly: true })),
  load((s) => ({ databaseId: s.sheetsDb, link: SHEET, tab: '' })),
  load((s) => ({ databaseId: s.sheetsDb, link: SHEET, tab: 'x'.repeat(201) })),
];
