#!/usr/bin/env node
/*
 * Import the first Atlas's workspace (projects, tasks, messages) into a hub
 * workspace.
 *
 *   node scripts/import-atlas.mjs <workspaceId> [~/Atlas]
 *
 * Uses the deployment in .env.local (npx convex run). Safe to run twice.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [workspaceId, libraryArg] = process.argv.slice(2);
if (!workspaceId) {
  console.error('usage: node scripts/import-atlas.mjs <workspaceId> [library, default ~/Atlas]');
  process.exit(1);
}
const library = path.resolve((libraryArg || '~/Atlas').replace(/^~/, os.homedir()));
const require = createRequire(import.meta.url);
const W = require(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../legacy/app/web/work-core.js'));
const state = W.replay(fs.readFileSync(path.join(library, '.workspace', 'log.jsonl'), 'utf8'));

const payload = {
  workspaceId,
  looseTasksProject: 'Personal',
  projects: Object.values(state.projects).map((p) => ({ id: p.id, name: p.name, status: p.status, ...(p.notes ? { notes: p.notes } : {}) })),
  tasks: Object.values(state.tasks).map((t) => {
    const o = { id: t.id, title: t.title, status: t.status };
    for (const k of ['projectId', 'assignee', 'due', 'priority', 'notes', 'by', 'created', 'doneAt']) if (t[k] !== undefined && t[k] !== null) o[k] = t[k];
    return o;
  }),
  messages: Object.values(state.messages).map((m) => {
    const o = { id: m.id, channel: m.channel || 'general', by: m.by || 'me', text: m.text || '', kind: m.kind || 'note', created: m.created || Date.now() };
    for (const k of ['needsReply', 'resolved', 'replyTo']) if (m[k]) o[k] = m[k];
    return o;
  }),
};
const out = execFileSync('npx', ['convex', 'run', 'importer:workspaceLog', JSON.stringify(payload)], { cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), encoding: 'utf8' });
console.log(out.trim());
