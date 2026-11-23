#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = new URL('../../', import.meta.url);
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// Only the unquoted table names and double-quoted fields used in our Cargo files.
function table(toml, name) {
  return toml.split(/^\[(?!\[)/m).find((part) => part.startsWith(name + ']')) ?? '';
}

function field(toml, name) {
  return new RegExp(`^\\s*${name}\\s*=\\s*"([^"]+)"\\s*(?:#.*)?$`, 'm').exec(toml)?.[1];
}

export function checkReleaseVersion(read, tag) {
  const cargo = 'krnl/Cargo.toml';
  const workspace = read(cargo);
  const version = field(table(workspace, 'workspace.package'), 'version');
  if (!stableVersion.test(version ?? '')) {
    throw new Error(`${cargo} [workspace.package] needs a stable version X.Y.Z`);
  }

  const agree = (source, actual) => {
    if (actual !== version) throw new Error(`${source} has ${actual ?? 'no version'}, expected ${version}`);
  };

  const members = /^\s*members\s*=\s*\[([^\]]+)\]/m.exec(table(workspace, 'workspace'))?.[1];
  const crates = [...(members ?? '').matchAll(/^\s*#.*$|"([^"]+)"/gm)].flatMap((match) => match[1] ?? []);
  if (!crates.includes('crates/krnl-desktop') || !crates.includes('crates/krnld')) {
    throw new Error(`${cargo} [workspace] must list the desktop and runner crates`);
  }
  const lock = read('krnl/Cargo.lock').split(/^\[\[package\]\]/m);
  for (const crate of crates) {
    const path = `krnl/${crate}/Cargo.toml`;
    const pkg = table(read(path), 'package');
    const name = field(pkg, 'name');
    if (!name) throw new Error(`${path} needs a package name`);
    if (!/^\s*version\.workspace\s*=\s*true\s*(?:#.*)?$/m.test(pkg)) {
      agree(path, field(pkg, 'version'));
    }
    const locked = lock.find((entry) => field(entry, 'name') === name && !field(entry, 'source'));
    agree(`krnl/Cargo.lock (${name})`, locked && field(locked, 'version'));
  }

  const desktop = 'krnl/crates/krnl-desktop/tauri.conf.json';
  const config = JSON.parse(read(desktop));
  // When omitted, Tauri uses the version of the desktop Cargo package.
  if (Object.hasOwn(config, 'version')) agree(desktop, config.version);
  agree('hub/package.json', JSON.parse(read('hub/package.json')).version);
  const hubLock = JSON.parse(read('hub/package-lock.json'));
  agree('hub/package-lock.json', hubLock.version);
  agree('hub/package-lock.json (root package)', hubLock.packages?.['']?.version);

  const notes = `docs/release-notes/${version}.md`;
  if (read(notes).split(/\r?\n/, 1)[0] !== `# KRNL OS ${version}`) {
    throw new Error(`${notes} needs the heading "# KRNL OS ${version}"`);
  }
  if (tag && tag !== `app-v${version}` && tag !== `krnld-v${version}`) {
    throw new Error(`tag ${tag} must be app-v${version} or krnld-v${version}`);
  }
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(checkReleaseVersion((path) => readFileSync(new URL(path, repo), 'utf8'), process.argv[2]));
  } catch (error) {
    console.error(`release version: ${error.message}`);
    process.exitCode = 1;
  }
}
