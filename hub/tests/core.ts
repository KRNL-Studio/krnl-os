// Run conversions in the same Rust code that handles them in KRNL OS.
// The helper lives under examples and is only built for hub tests.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { debugDir } from '../scripts/localCore';

export function core(action: string, args?: unknown, cwd?: string, key?: string) {
  const exe = path.join(debugDir, 'examples', process.platform === 'win32' ? 'hub-tests.exe' : 'hub-tests');
  return JSON.parse(
    execFileSync(exe, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      input: JSON.stringify({ action, args }),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      cwd,
      env: { SYSTEMROOT: process.env.SYSTEMROOT, KRNL_DB_KEY_HEX: key },
    }),
  );
}

export const newId = (number: number): string => core('Ids', number)[0][0];
export const markdownToBlocks = (markdown: string) => core('Markdown', markdown);
export const blocksToMarkdown = (blocks: unknown[]) => core('Blocks', blocks);
export const internalDocTargets = (text: string) => core('Links', text);
export const issueKeys = (text: string) => core('Keys', text);
export const boardSummary = (board: unknown) => core('Summary', JSON.stringify(board));
