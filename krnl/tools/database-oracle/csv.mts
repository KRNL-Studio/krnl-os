// The oracle for krnl-api's reading of a Google Sheet's CSV (functions/database_csv.rs): calls today's
// shared/databaseCsv.ts `readCsv` (PapaParse) and `inferredProperty` on generated text, and writes what
// they answered, or the message they threw, to krnl/crates/krnl-api/src/functions/database_csv/cases.json.
// The same seed gives the same cases.
//
// Run from hub/: ./node_modules/.bin/tsx ../krnl/tools/database-oracle/csv.mts [count]
import { writeFileSync } from 'node:fs';
import { inferredProperty, readCsv } from '../../../hub/shared/databaseCsv';

// The hub server uses UTC for datetimes without an offset.
process.env.TZ = 'UTC';
const count = Number(process.argv[2] ?? 1000);
let seed = 0x63737631;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)];
const upTo = (n: number) => Math.floor(random() * (n + 1));

// Loose text: any mix of the characters PapaParse decides on.
const LOOSE = ['a', 'b', 'é', '😀', ' ', ' ', '　', ',', ',', ';', '\t', '|', '\u001e', '\u001f', '"', '"', '""',
  '\n', '\n', '\r\n', '\r', "'", "'-5", "'=", '﻿', 'x y', '1', 'Name', '#'];
const loose = () => Array.from({ length: upTo(30) }, () => pick(LOOSE)).join('');
// Cells for records shaped like an export: a delimiter, a line ending and quoting chosen per text.
const CELLS = ['Acme', 'Bee', '', ' ', '25', '1,25,000', 'a@example.com', "'-5", "'+91 98", "'=SUM(A1)", 'é😀', 'say "hi"',
  'two\nlines', 'x;y', 'tab\there', 'pipe|cell', '  padded  ', '　', 'Name', 'name', 'NAME'];
function shaped() {
  const delim = pick([',', ',', ',', '\t', ';', '|', '\u001e']);
  const newline = pick(['\n', '\n', '\r\n', '\r']);
  const width = 1 + upTo(5);
  const rows = Array.from({ length: upTo(14) }, () => {
    const n = random() < 0.8 ? width : 1 + upTo(6);
    return Array.from({ length: n }, () => {
      const cell = pick(CELLS);
      const quote = random() < 0.35 || cell.includes(delim) || cell.includes('"') || /[\r\n]/.test(cell);
      if (!quote) return cell;
      const body = `"${cell.replace(/"/g, '""')}"`;
      // Now and then the spacing or the escaping goes wrong, as hand-made files have it.
      const r = random();
      return r < 0.08 ? `${body}  ` : r < 0.12 ? `"${cell}` : r < 0.16 ? `${body}x` : body;
    }).join(delim);
  });
  return (random() < 0.1 ? '﻿' : '') + rows.join(newline) + (random() < 0.3 ? newline : '') + (random() < 0.1 ? newline + '  ' : '');
}

const cases: unknown[] = [];
const csvCase = (text: string) => {
  try {
    cases.push({ fn: 'readCsv', text, ok: readCsv(text) });
  } catch (e) {
    cases.push({ fn: 'readCsv', text, error: (e as Error).message });
  }
};
for (const text of [
  '', ' ', '\n\n', 'Name', 'Name,Amount\n"unterminated', 'Name,Amount\nAcme,25', 'a,b\r\nc,d\r\n', 'a;b;c\n1;2;3', 'a\tb\n1\t2',
  '"a" ,b\n"c"  \n', '"a"x,b', 'Name,Name,\nA,B,C', 'Name\nA,B', 'Name,Quote,Email,Date\r\n"Acme, Ltd","₹1,25,000",lead@acme.test,2026-10-08\r\n',
  `${'a,'.repeat(100)}a`, 'h\n\n  \n\t\nx',
]) csvCase(text);
for (let i = 0; i < count; i++) csvCase(random() < 0.5 ? loose() : shaped());

const VALUES = ['a@example.com', 'b@x.co', 'a@b', '@x.y', 'a@@b.c', 'a b@c.d', 'true', 'FALSE', 'Yes', 'no', 'maybe', '25', '₹1,25,000',
  '$4.50', '50%', ' 7 000 ', '0x1F', '1e3', '+44 20 7946 0958', '020 7946 0958', '(020) 7946-0958', '007', '1,200.50', '1200.50',
  '₹ 500', '12,34,567', '1,5', '12.5%', '-3', '1234567890123456', '-', '$', '', '  ', 'Infinity', '2026-10-08', '2026-02-30', '2026-13-01', '2026-10-08T10:00',
  '2026-10-08T10:00:00Z', '2026-10-08Tlater', '2026-10-08T ', 'https://example.com', 'http://x', 'ftp://x', 'Red', 'Green', 'Blue',
  '-$4.50', '$ 4.50', '0.50%', '1,23,45,678', '3.14159265358979323', '0.1234567890123456', '9876543210', '919876543210',
  '020-7946-0958', '$4', '4'];
// A column's name decides whether plain digits are a phone number (phoneName in shared/databaseCsv.ts).
const NAMES = ['Column', 'Phone', 'phone_number', 'PhoneNumber', 'mobile_no', 'Hotel', 'Telegram', 'whatſapp', 'Téléphone', 'homePhone', 'iPhone', 'hoTel', 'HOTEL', 'TELephone', 'Phone2', 'hotel2', '😀tel', 'Hôtel', 'Phones', 'MOBILES', 'Tels', 'Telstra', 'Phoness', 'homePhonesList'];
for (let i = 0; i < count / 3; i++) {
  const name = pick(NAMES);
  const choices = Array.from({ length: 1 + upTo(4) }, () => pick(VALUES));
  const cells = Array.from({ length: upTo(25) }, () => pick(choices));
  cases.push({ fn: 'inferredProperty', name, cells, ok: inferredProperty(name, cells, 'p_sheet_x') });
}
// And each name with columns that sit on the number rule's edges, so every one is met whatever the seed picks.
const EDGES = [['9876543210'], ['9876543210', '12'], ['020-7946-0958'], ['-$4.50', '$1,200'], ['$ 4.50'], ['0.50%', '12.5%'],
  ['1,23,45,678'], ['3.14159265358979323'], ['0.1234567890123456'], ['$4', '4'], ['$4.50', '6', '$1,200.50']];
for (const name of NAMES) for (const cells of EDGES)
  cases.push({ fn: 'inferredProperty', name, cells, ok: inferredProperty(name, cells, 'p_sheet_x') });

const destination = new URL('../../crates/krnl-api/src/functions/database_csv/cases.json', import.meta.url);
// One case per line, so a change to the TS shows as a readable diff.
writeFileSync(destination, `[\n${cases.map((c) => `  ${JSON.stringify(c)}`).join(',\n')}\n]\n`);
console.log(JSON.stringify({ total: cases.length }));
