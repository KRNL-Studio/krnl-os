// Which commit is being built, so /api/health can say which one is live (server/version.ts).
// A git deployment on Vercel says so itself. A CLI deployment (`npm run deploy`) uploads files
// with no .git, so scripts/deploy.mjs writes the commit to .build-commit first. A local or CI
// build asks git. Anything else is unknown.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const STAMP_FILE = '.build-commit';

export function buildCommit(env = process.env, { read = (file) => readFileSync(file, 'utf8'), git = askGit } = {}) {
  const fromVercel = env.VERCEL_GIT_COMMIT_SHA?.trim();
  if (fromVercel) return fromVercel;
  try {
    const stamp = read(STAMP_FILE).trim();
    if (stamp) return stamp;
  } catch {
    // No stamp: this is not a CLI deployment.
  }
  return git() ?? '';
}

function askGit() {
  try {
    return (
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() ||
      null
    );
  } catch {
    return null;
  }
}
