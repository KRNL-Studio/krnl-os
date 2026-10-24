// Which commit a build stamps into the server (scripts/build-commit.mjs), and how /api/health
// reads it back (server/version.ts).
import { expect, test } from 'vitest';
import { buildCommit } from '../scripts/build-commit.mjs';
import { deployedCommit } from '../server/version';

const none = () => {
  throw new Error('ENOENT');
};

test('a git deployment names its commit, ahead of everything else', () => {
  expect(buildCommit({ VERCEL_GIT_COMMIT_SHA: ' abc123 ' }, { read: () => 'stamped', git: () => 'fromgit' })).toBe(
    'abc123',
  );
});

test('a CLI deployment carries the stamp deploy.mjs wrote, because its upload has no .git', () => {
  expect(buildCommit({}, { read: () => 'deadbeef-dirty\n', git: () => 'fromgit' })).toBe('deadbeef-dirty');
});

test('a local or CI build asks git, and a build that cannot know says so', () => {
  expect(buildCommit({}, { read: none, git: () => 'fromgit' })).toBe('fromgit');
  expect(buildCommit({}, { read: () => '  \n', git: () => 'fromgit' })).toBe('fromgit');
  expect(buildCommit({}, { read: none, git: () => null })).toBe('');
});

test('the running server reports the environment first, then what the build baked in, else null', () => {
  expect(deployedCommit({ VERCEL_GIT_COMMIT_SHA: 'live1234' })).toBe('live1234');
  // Nothing baked in here (the bundler does that), and no variable: unknown, not a made-up value.
  expect(deployedCommit({})).toBeNull();
  expect(deployedCommit({ VERCEL_GIT_COMMIT_SHA: '  ' })).toBeNull();
});
