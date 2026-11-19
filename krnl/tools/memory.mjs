#!/usr/bin/env node
/* Memory of a process and everything it started (the desktop app's core and its WebKit processes),
   as proportional set size, so pages shared between processes are counted once overall (Linux).

     node krnl/tools/memory.mjs PID */

import fs from 'node:fs';

const root = Number(process.argv[2]);
if (!root) {
  console.error('usage: memory.mjs PID');
  process.exit(2);
}

const parents = new Map();
const names = new Map();
for (const d of fs.readdirSync('/proc')) {
  if (!/^\d+$/.test(d)) continue;
  try {
    const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    names.set(Number(d), stat.slice(stat.indexOf('(') + 1, close));
    parents.set(Number(d), Number(stat.slice(close + 2).split(' ')[1]));
  } catch {
    // Gone meanwhile.
  }
}
const tree = [root];
for (let i = 0; i < tree.length; i++) for (const [pid, ppid] of parents) if (ppid === tree[i]) tree.push(pid);

let total = 0;
const rows = [];
for (const pid of tree) {
  try {
    const pss = Number(/^Pss:\s+(\d+) kB/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]) / 1024;
    total += pss;
    rows.push({ pid, name: names.get(pid), pssMb: +pss.toFixed(1) });
  } catch {
    // A process we may not read, or gone.
  }
}
console.log(JSON.stringify({ totalPssMb: +total.toFixed(1), processes: rows }, null, 1));
