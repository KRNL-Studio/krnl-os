#!/usr/bin/env node
/* Cold start and idle memory of the desktop app (Linux). It launches the app, waits for its
   timing lines (the shell, the keychain, the database, the core, the window, the first answer),
   lets it settle, sums its memory with its WebKit processes, and closes it. Repeated --runs times.

     node krnl/tools/startup.mjs --bin PATH [--db PATH] [--windows 1] [--runs 5] [--settle 10] [--out FILE]

   It needs a display (WAYLAND_DISPLAY or DISPLAY) and the OS keychain, as the app does. */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const BIN = arg('--bin');
const DB = arg('--db');
const WINDOWS = arg('--windows', '1');
const RUNS = Number(arg('--runs', 5));
const SETTLE = Number(arg('--settle', 10));
const OUT = arg('--out');
if (!BIN) {
  console.error('usage: startup.mjs --bin PATH [--db PATH] [--windows N] [--runs N] [--settle SECONDS] [--out FILE]');
  process.exit(2);
}
const memoryTool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory.mjs');

const MARKS = [
  ['shell', /shell ready at (\d+) ms/],
  ['key', /key from the keychain at (\d+) ms/],
  ['database', /database open at (\d+) ms/],
  ['core', /core listening on \S+ at (\d+) ms/],
  ['window', /window main-0 loaded at (\d+) ms/],
  ['firstAnswer', /first answer at (\d+) ms/],
];

function once() {
  return new Promise((resolve, reject) => {
    const args = ['--windows', WINDOWS, ...(DB ? ['--db', DB] : [])];
    // KRNL_NO_DIALOG: an app that can't start says why on stderr and quits, rather than wait on a dialog.
    const env = { ...process.env, RUST_LOG: 'info', NO_COLOR: '1', KRNL_NO_DIALOG: '1' };
    const child = spawn(BIN, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const marks = {};
    let text = '';
    const onData = (chunk) => {
      text += chunk.toString().replace(/\x1b\[[0-9;]*m/g, '');
      for (const [name, re] of MARKS) {
        const m = re.exec(text);
        if (m && marks[name] === undefined) marks[name] = Number(m[1]);
      }
      if (marks.window !== undefined && marks.firstAnswer !== undefined && !child.settling) {
        child.settling = true;
        setTimeout(() => {
          let memory = null;
          try {
            memory = JSON.parse(execFileSync('node', [memoryTool, String(child.pid)], { encoding: 'utf8' })).totalPssMb;
          } catch {
            // Reported as null.
          }
          child.kill('SIGTERM');
          resolve({ ...marks, idlePssMb: memory });
        }, SETTLE * 1000);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (!child.settling) reject(new Error(`the app exited (${code}) before its window loaded:\n${text.slice(-2000)}`));
    });
    setTimeout(() => {
      if (!child.settling) {
        child.kill('SIGKILL');
        reject(new Error(`no window after 60 s:\n${text.slice(-2000)}`));
      }
    }, 60_000);
  });
}

const runs = [];
for (let i = 0; i < RUNS; i++) {
  const r = await once();
  runs.push(r);
  console.log(`run ${i + 1}: shell ${r.shell} ms, key ${r.key} ms, database ${r.database} ms, core ${r.core} ms, window ${r.window} ms, first answer ${r.firstAnswer} ms, idle ${r.idlePssMb} MB`);
  // Let the previous instance's WebKit processes go before the next one starts.
  await new Promise((f) => setTimeout(f, 2000));
}
const median = (k) => {
  const xs = runs.map((r) => r[k]).filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return xs.length ? xs[Math.floor(xs.length / 2)] : null;
};
const summary = Object.fromEntries([...MARKS.map(([k]) => k), 'idlePssMb'].map((k) => [k, median(k)]));
console.log('median', JSON.stringify(summary));
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ bin: BIN, windows: WINDOWS, runs, median: summary }, null, 1));
