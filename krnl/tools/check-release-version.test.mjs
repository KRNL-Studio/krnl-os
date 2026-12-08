import assert from 'node:assert/strict';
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

test('a desktop release takes the built-in Client ID, or a well-formed one from the variable', () => {
  for (const malformed of ['Iv23 li', 'Iv23li"', 'Ov23li/x']) {
    assert.throws(() => checkGitHubApp('app-v1.2.3', malformed), /KRNL_GITHUB_APP_CLIENT_ID/);
  }
  assert.throws(() => checkGitHubApp('app-v1.2.3', 'Iv23liAbC', 'Atlas KRNL'), /KRNL_GITHUB_APP_SLUG/);
  // Unset: the build uses KRNL OS's own OAuth App.
  for (const unset of [undefined, '', '  ']) checkGitHubApp('app-v1.2.3', unset);
  checkGitHubApp('app-v1.2.3', 'Ov23lir7k88ivS78wafV');
  checkGitHubApp('app-v1.2.3', 'Iv23liAbC');
  checkGitHubApp('app-v1.2.3', 'Iv1.0a1b2c', 'atlas-krnl');
  // Pull requests, manual runs and the runner's own tags are not checked.
  for (const tag of [undefined, '', 'krnld-v1.2.3']) checkGitHubApp(tag, 'not a client id');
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
