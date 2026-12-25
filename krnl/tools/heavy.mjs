#!/usr/bin/env node
// Runs one heavy command when this computer has room for it.
//
//   node krnl/tools/heavy.mjs cargo test -p krnl-store
//
// Several agents work on one computer, each in a worktree of its own. One rustc on krnl-api takes 4 to 7 GB,
// so a few builds at once push the computer into swap, and then tests in every worktree run into their time
// limits. This keeps a small number of places for all of them. A command waits for a place, runs, and gives
// it back. Its input, output and exit code are its own.
//
// KRNL_HEAVY_PLACES sets the number of places. CI has a machine to itself, so there the command just runs.
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const GB = 1024 ** 3;
// What one build may need, from krnl-api's own compile.
const CORES = 4;
const MEMORY = 7 * GB;
// On a full disk cargo can leave a cut-off binary that a later run takes for a good one.
const LEAST_DISK = 5 * GB;

/** How many heavy commands may run at once: as many as fit in both the cores and the memory. */
export function places(asked, cores, memory) {
  if (asked) {
    if (!/^[1-9]\d*$/.test(asked)) throw new Error('KRNL_HEAVY_PLACES must be a whole number, 1 or more');
    return Number(asked);
  }
  return Math.max(1, Math.min(Math.floor(cores / CORES), Math.floor(memory / MEMORY)));
}

export const hasRoom = (freeBytes) => freeBytes >= LEAST_DISK;

/** A place, or null when all are taken. SQLite's lock is the system's own, so a dead holder gives it back. */
function take(DatabaseSync, folder, count) {
  for (let number = 1; number <= count; number++) {
    const place = new DatabaseSync(path.join(folder, `place-${number}`), { timeout: 0 });
    try {
      place.exec('BEGIN EXCLUSIVE');
      return place;
    } catch (error) {
      place.close();
      if (error.errcode !== 5) throw error; // SQLITE_BUSY: another command has it.
    }
  }
  return null;
}

function run([command, ...rest], env) {
  return new Promise((resolve) => {
    // Windows starts npm's programs through a .cmd file, which only a shell can run.
    const child = spawn(command, rest, { env, stdio: 'inherit', shell: process.platform === 'win32' });
    // The terminal sends Ctrl-C to the command too, so wait for it to end in its own way.
    process.on('SIGINT', () => {});
    for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
    child.on('error', (error) => {
      console.error(`heavy: ${command}: ${error.code === 'ENOENT' ? 'command not found' : error.message}`);
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(code ?? 128 + os.constants.signals[signal]));
  });
}

async function main(command) {
  if (!command.length) {
    console.error('usage: heavy.mjs <command> [arguments]');
    return 2;
  }
  // A command inside one that holds a place must not wait for a second: that could never end.
  if (process.env.CI || process.env.KRNL_HEAVY_HELD) return run(command, process.env);
  const count = places(process.env.KRNL_HEAVY_PLACES, os.availableParallelism(), os.totalmem());
  const disk = statfsSync('.');
  if (!hasRoom(disk.bavail * disk.bsize)) {
    console.error('heavy: under 5 GB of disk is free, so this did not start. Old krnl/target folders are the usual cause.');
    return 75;
  }
  const folder = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'krnl-heavy');
  mkdirSync(folder, { recursive: true });
  // Node 22 warns that its SQLite is new each time it is loaded.
  process.removeAllListeners('warning');
  const { DatabaseSync } = await import('node:sqlite');
  let place = take(DatabaseSync, folder, count);
  if (!place) console.error(`heavy: waiting for one of this computer's ${count} places for heavy commands`);
  while (!place) {
    await wait(1000);
    place = take(DatabaseSync, folder, count);
  }
  try {
    return await run(command, { ...process.env, KRNL_HEAVY_HELD: '1' });
  } finally {
    place.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`heavy: ${error.message}`);
      process.exit(2);
    },
  );
}
