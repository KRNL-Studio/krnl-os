import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eachLine } from '../public/agent/atlas-watch.mjs';

// A feed file grows without limit: it is read in pieces, and every line comes back once, in order (AG-17).
test('a long feed file is read line by line, across pieces, with the unfinished last line carried', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-feed-'));
  try {
    const file = path.join(dir, 'feed.jsonl');
    const lines = Array.from({ length: 30_000 }, (_, i) => JSON.stringify({ n: i, text: `héllo ${'x'.repeat(i % 200)}` }));
    // Ends mid-line, so the last piece is carried to the next read.
    const body = lines.join('\n') + '\n{"n":"partial';
    fs.writeFileSync(file, body);
    const seen: string[] = [];
    const size = fs.statSync(file).size;
    const carry = eachLine(file, 0, size, (line) => seen.push(line));
    expect(seen).toEqual(lines);
    expect(carry).toBe('{"n":"partial');
    // The next read continues from where this one stopped, with the carry in front.
    fs.appendFileSync(file, '":1}\n');
    const more: string[] = [];
    const rest = eachLine(file, size, fs.statSync(file).size, (line) => more.push(line), carry);
    expect(more).toEqual(['{"n":"partial":1}']);
    expect(rest).toBe('');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
