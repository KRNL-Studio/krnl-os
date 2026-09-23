#!/usr/bin/env node
/*
 * Import boards (and their pictures) from the first Atlas's library.
 *
 *   node scripts/import-boards.mjs <workspaceId> '<board name>=<project>' ...
 *
 * Each argument names a board folder in ~/Atlas (without .atlas) and the hub
 * project it goes into. Safe to run twice: a board with the same name in that
 * project is reused, and pictures are matched by name.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [workspaceId, ...pairs] = process.argv.slice(2);
if (!workspaceId || !pairs.length) {
  console.error("usage: node scripts/import-boards.mjs <workspaceId> 'Board name=Project' ...");
  process.exit(1);
}
const here = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const run = (fn, args) => {
  const out = execFileSync('npx', ['convex', 'run', fn, JSON.stringify(args)], { cwd: here, encoding: 'utf8' }).trim();
  return out ? JSON.parse(out) : null;
};
const library = path.join(os.homedir(), 'Atlas');
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

for (const pair of pairs) {
  const [name, project] = pair.split('=');
  const dir = path.join(library, `${name}.atlas`);
  const board = fs.readFileSync(path.join(dir, 'board.json'), 'utf8');
  const { boardId, created } = run('importer:board', { workspaceId, project, name, board });
  let pictures = 0;
  const mediaDir = path.join(dir, 'media');
  for (const file of fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : []) {
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!MIME[ext]) continue;
    const url = run('importer:uploadUrl', {});
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': MIME[ext] }, body: fs.readFileSync(path.join(mediaDir, file)) });
    const { storageId } = await res.json();
    run('importer:attachMedia', { boardId, name: file, storageId });
    pictures++;
  }
  console.log(`${created ? 'imported' : 'already there'}: ${name} → ${project} (${pictures} picture${pictures === 1 ? '' : 's'})`);
}
