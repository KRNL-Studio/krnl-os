// Explicit live check only; npm test mocks every Google request.
import assert from 'node:assert/strict';
import { sheetCsv, sheetTabs } from '../server/googleSheets';
import { readCsv } from '../shared/databaseCsv';

const link = 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit';
const tabs = await sheetTabs(link);
const sheet = await sheetCsv(link, tabs.gid);
const csv = readCsv(sheet.csv);
assert(csv.headers.includes('Student Name'), 'Expected Google sample headers');
assert(csv.records.length === 30, 'Expected 30 Google sample rows');
assert(csv.records[0][0] === 'Alexandra', 'Expected first Google sample row');
console.log(
  JSON.stringify(
    {
      ok: true,
      tabs: tabs.tabs,
      note: tabs.note,
      gid: sheet.gid,
      columns: csv.headers.length,
      rows: csv.records.length,
    },
    null,
    2,
  ),
);
