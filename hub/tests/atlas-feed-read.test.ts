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

// AG-17: the feed file is cut once it passes a size, and a watcher reading it loses no line across the cut.
test('a feed file is cut past its size, and following it reads every line once across the cut', async () => {
  const { follow, rotateFeed, rotatedOf } = await import('../public/agent/atlas-watch.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-feed-'));
  try {
    const file = path.join(dir, 'feed.jsonl');
    const seen: string[] = [];
    fs.writeFileSync(file, 'a\nb\n');
    let at = follow(file, { offset: 0, carry: '' }, (l: string) => seen.push(l));
    expect(seen).toEqual(['a', 'b']);

    // Written after the last read, then cut, then a new file: nothing is lost or repeated.
    fs.appendFileSync(file, 'c\n');
    expect(rotateFeed(file, 4)).toBe(true);
    expect(fs.existsSync(rotatedOf(file))).toBe(true);
    fs.appendFileSync(file, 'd\n');
    at = follow(file, at, (l: string) => seen.push(l));
    expect(seen).toEqual(['a', 'b', 'c', 'd']);

    // A small file is left alone; a second cut replaces the first, so the feed stays bounded.
    expect(rotateFeed(file, 1024)).toBe(false);
    fs.appendFileSync(file, 'e\n');
    expect(rotateFeed(file, 4)).toBe(true);
    expect(fs.readFileSync(rotatedOf(file), 'utf8')).toBe('d\ne\n');
    follow(file, at, (l: string) => seen.push(l));
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
