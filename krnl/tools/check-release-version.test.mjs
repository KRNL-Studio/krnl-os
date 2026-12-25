import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkGitHubApp, checkReleaseVersion } from './check-release-version.mjs';

const repo = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, repo), 'utf8');
const change = (path, edit) => (name) => name === path ? edit(read(name)) : read(name);

test('the checkout agrees, with or without either release tag', () => {
  const version = checkReleaseVersion(read);
  assert.equal(checkReleaseVersion(read, `app-v${version}`), version);
  assert.equal(checkReleaseVersion(read, `krnld-v${version}`), version);
});

test('a desktop release checks only the App slug, and only on an app tag', () => {
  assert.throws(() => checkGitHubApp('app-v1.2.3', 'Atlas KRNL'), /KRNL_GITHUB_APP_SLUG/);
  for (const slug of [undefined, '', '  ', 'atlas-krnl']) checkGitHubApp('app-v1.2.3', slug);
  // Pull requests, manual runs and the runner's own tags are not checked.
  for (const tag of [undefined, '', 'krnld-v1.2.3']) checkGitHubApp(tag, 'Atlas KRNL');
});

test('releases always use the built-in Client ID, whatever a repository variable holds', () => {
  // The desktop takes KRNL_GITHUB_APP_CLIENT_ID at compile time over its built-in OAuth App, so no release workflow
  // may hand it one: a leftover variable naming the old GitHub App would quietly swap the app people sign in with.
  for (const workflow of ['krnl-release.yml', 'krnld-release.yml', 'krnl-ci.yml', 'krnl-mac.yml', 'krnl-smoke.yml']) {
    const body = read(`.github/workflows/${workflow}`);
    assert.doesNotMatch(body.replace(/^\s*#.*$/gm, ''), /KRNL_GITHUB_APP_CLIENT_ID/, workflow);
  }
});

test('the desktop release puts krnld beside the app, and signs it before the app', () => {
  // The app runs agents with the krnld beside its own executable (krnl-desktop local_runner.rs). Tauri puts it
  // there from tauri.krnld.conf.json's externalBin, so every release bundling must be given that file, with
  // krnld built for its target first. Notarisation refuses an app holding an unsigned program.
  const body = read('.github/workflows/krnl-release.yml').replace(/^\s*#.*$/gm, '');
  assert.deepEqual(JSON.parse(read('krnl/crates/krnl-desktop/tauri.krnld.conf.json')), {
    bundle: { externalBin: ['binaries/krnld'] },
  });
  const bundles = body.split('\n').filter((line) => /"\$TAURI_CLI" build\b/.test(line));
  assert.equal(bundles.length, 2, 'the Linux and Mac release bundling');
  for (const line of bundles) assert.match(line, /--config tauri\.krnld\.conf\.json/, line.trim());
  assert.match(body, /cargo build --release --locked -p krnld\n/);
  assert.match(body, /cp target\/release\/krnld "crates\/krnl-desktop\/binaries\/krnld-\$triple"/);
  // Tauri builds a universal app one half at a time, and each half's build looks for krnld named for that
  // half, so the Mac job must leave all three: both halves and the universal program.
  assert.match(body, /for half in aarch64-apple-darwin x86_64-apple-darwin; do\n\s*cargo build --release --locked -p krnld --target "\$half"\n\s*cp "target\/\$half\/release\/krnld" "crates\/krnl-desktop\/binaries\/krnld-\$half"/);
  assert.match(body, /lipo -create -output crates\/krnl-desktop\/binaries\/krnld-universal-apple-darwin/);
  const krnld = body.indexOf('--sign "$IDENTITY" "$app/Contents/MacOS/krnld"');
  const app = body.indexOf('--sign "$IDENTITY" "$app"\n');
  assert.ok(krnld > 0 && app > krnld, 'krnld is signed, then the app');
  assert.match(body, /bash tools\/verify-linux-krnld-packages\.sh /);
  assert.match(body, /krnld="\$app\/Contents\/MacOS\/krnld"/);
  assert.match(body, /\[ "\$said" = "\$want" \] \|\| \{ echo "krnld says/, 'the Mac check compares krnld with the app');
  // The .deb holds krnld in /usr/bin beside the app, so the launch check must not take whichever comes first.
  const debBin = body.split('\n').find((line) => line.includes('bin=$(dpkg -L "$name"'));
  assert.ok(debBin?.includes('$0 != "/usr/bin/krnld"'), debBin);
});

test('the Mac release signs with the fingerprint of the certificate it imported', () => {
  // A renewed Developer ID keeps its name, so the runner's login keychain can hold another one with the same name.
  // codesign then refuses the name as ambiguous.
  const body = read('.github/workflows/krnl-release.yml');
  const pick = body.split('\n').find((line) => line.includes('security find-identity -v -p codesigning "$kc"'));
  const print = 'A1'.repeat(20);
  const found = `  1) ${print} "Developer ID Application: Example Person (TEAM123456)"\n     1 valid identities found\n`;
  const script = `security() { printf '%s' "$FOUND"; }\n${pick}\nprintf '%s' "$identity"`;
  const run = (FOUND) => execFileSync('bash', ['-c', script], { env: { ...process.env, FOUND }, encoding: 'utf8' });
  assert.equal(run(found), print);
  assert.equal(run(`  1) ${print} "Apple Development: Example Person (TEAM123456)"\n`), '');
  const signs = body.split('\n').filter((line) => /^\s*codesign .*--sign /.test(line));
  assert.equal(signs.length, 3, 'krnld, the app and the .dmg');
  for (const line of signs) assert.match(line, /--keychain "\$KC" --sign "\$IDENTITY" /);
});

test('the Mac release puts its signing keychain first on the search list and keeps the others', () => {
  // codesign finds an identity only in a keychain on the user's search list, even with --keychain.
  const body = read('.github/workflows/krnl-release.yml');
  const from = body.indexOf('# codesign looks only in keychains on the search list');
  const set = 'security list-keychains -d user -s "$kc" "${keychains[@]}"';
  const to = body.indexOf(set, from);
  assert.ok(from > 0 && to > from && to < body.indexOf('security find-identity -v -p codesigning "$kc"'));
  const steps = body.slice(from, to + set.length);
  const run = (listing) => spawnSync('bash', ['-e', '-c', `set -o pipefail
    security() { if [[ " $* " == *" -s "* ]]; then shift 4; printf '%s\\n' "$@"; else ${listing}; fi; }
    kc=/tmp/signing.keychain-db
    ${steps}`], { encoding: 'utf8' });
  const listed = run(`printf '    "/Users/a b/login.keychain-db"\\n    "/tmp/signing.keychain-db"\\n    "/Users/a b/other.keychain"\\n'`);
  assert.equal(listed.stderr, '');
  assert.deepEqual(listed.stdout.trim().split('\n'), [
    '/tmp/signing.keychain-db', '/Users/a b/login.keychain-db', '/Users/a b/other.keychain',
  ]);
  const failed = run('return 1');
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, '', 'a list that cannot be read is never replaced');
});

test('wrong, prefixed and prerelease tag versions fail', () => {
  const version = checkReleaseVersion(read);
  for (const tag of ['app-v999.0.0', 'krnld-v999.0.0', `v${version}`, `app-v${version}-rc.1`]) {
    assert.throws(() => checkReleaseVersion(read, tag), /tag .* must be app-v/);
  }
});

const wrong = '999.0.0';
for (const crate of ['krnl-desktop', 'krnld']) {
  const path = `krnl/crates/${crate}/Cargo.toml`;
  test(`${crate} cannot override the release version with a different one`, () => {
    assert.throws(() => checkReleaseVersion(change(path, (body) =>
      body.replace(/^version(?:\.workspace)?\s*=.*$/m, `version = "${wrong}"`))), { message: new RegExp(path) });
  });
}

test('the Cargo lockfile must carry the workspace package versions', () => {
  const lock = change('krnl/Cargo.lock', (body) =>
    body.replace(/(name = "krnld"\nversion = ")[^"]+/, `$1${wrong}`));
  assert.throws(() => checkReleaseVersion(lock), /krnl\/Cargo.lock \(krnld\)/);
});

test('a Tauri bundle version override must agree', () => {
  const bundle = change('krnl/crates/krnl-desktop/tauri.conf.json', (body) =>
    JSON.stringify({ ...JSON.parse(body), version: wrong }));
  assert.throws(() => checkReleaseVersion(bundle), /tauri\.conf\.json/);
});

test('the Hub package and both lockfile versions must agree', () => {
  const paths = ['hub/package.json', 'hub/package-lock.json'];
  for (const path of paths) {
    const altered = change(path, (body) => JSON.stringify({ ...JSON.parse(body), version: wrong }));
    assert.throws(() => checkReleaseVersion(altered), { message: new RegExp(path) });
  }
  const alteredRoot = change(paths[1], (body) => {
    const lock = JSON.parse(body);
    lock.packages[''].version = wrong;
    return JSON.stringify(lock);
  });
  assert.throws(() => checkReleaseVersion(alteredRoot), /hub\/package-lock\.json \(root package\)/);
});

test('the release notes must name the version', () => {
  const notes = change(`docs/release-notes/${checkReleaseVersion(read)}.md`, () => '# Another release');
  assert.throws(() => checkReleaseVersion(notes), /needs the heading "# KRNL OS/);
});
