import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const read = (path) => readFileSync(path, 'utf8');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function previousBaseline(path) {
  const base =
    process.env.GITHUB_EVENT_NAME === 'pull_request'
      ? JSON.parse(read(process.env.GITHUB_EVENT_PATH)).pull_request.base.sha
      : undefined;
  // Hub CI checks out only the merge commit. Fetch the pinned public base if it is missing.
  if (base) {
    try {
      git('cat-file', '-e', base);
    } catch {
      git('fetch', '--no-tags', '--depth=1', 'origin', base);
    }
  }
  const main = git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin/main');
  for (const ref of [base ?? main, 'HEAD']) {
    if (ref && git('ls-tree', ref, '--', path)) return JSON.parse(git('show', ref + ':hub/' + path));
  }
  // Only the initial import has no committed baseline.
  return undefined;
}
