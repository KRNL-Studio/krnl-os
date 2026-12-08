// Helpers for tests of .github/workflows/*.yml: read a workflow, and take the shell script of one
// step so a test can run it against stand-ins for `gh`, `curl` and the rest.
import { readFileSync } from 'node:fs';

export const workflowPath = (file: string) => new URL(`../../.github/workflows/${file}`, import.meta.url).pathname;
export const workflowText = (file: string) => readFileSync(workflowPath(file), 'utf8');

/** A stand-in `gh` for the shell of a step: it answers from files in $STATE (open, previous, body, comments),
 *  as the GitHub CLI would from the API, and notes every call as one line of JSON in $STATE/gh. */
export const GH_STAND_IN = `for a in "$@"; do printf '%s' "$a" | jq -Rs .; done | jq -sc . >> "$STATE/gh"
expr=''
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do [ "\${args[i]}" = --jq ] && expr="\${args[i + 1]}"; done
case "$1 $2" in
  "issue list") json=$(jq -n --arg n "$(cat "$STATE/open")" 'if $n == "" then [] else [{number: ($n | tonumber)}] end') ;;
  "run list") json=$(jq -n --arg c "$(cat "$STATE/previous")" 'if $c == "" then [] else [{conclusion: $c}] end') ;;
  "issue view") json=$(jq -n --arg b "$(cat "$STATE/body")" --argjson c "$(cat "$STATE/comments")" '{body: $b, comments: $c}') ;;
  *) exit 0 ;;
esac
printf '%s' "$json" | jq -r "$expr"`;

/** The `run: |` script of the step called `name` (in `job`, when two jobs have a step of that name), as the
 *  runner would hand it to bash. */
export function stepScript(file: string, name: string, job?: string): string {
  let lines = workflowText(file).split('\n');
  if (job) {
    const start = lines.findIndex((line) => line === `  ${job}:`);
    if (start < 0) throw new Error(`${file} has no job "${job}"`);
    const end = lines.findIndex((line, i) => i > start && /^ {2}[\w-]+:\s*$/.test(line));
    lines = lines.slice(start, end < 0 ? undefined : end);
  }
  const at = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`${file} has no step "${name}"`);
  const run = lines.findIndex((line, i) => i > at && /^\s+run: \|\s*$/.test(line));
  if (run < 0) throw new Error(`step "${name}" has no run block`);
  const indent = lines[run].match(/^\s*/)![0].length;
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.match(/^\s*/)![0].length <= indent) break;
    body.push(line);
  }
  const base = Math.min(...body.filter((line) => line.trim()).map((line) => line.match(/^\s*/)![0].length));
  return (
    body
      .map((line) => line.slice(base))
      .join('\n')
      .trimEnd() + '\n'
  );
}
