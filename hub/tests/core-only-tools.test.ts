// The legacy backend shares the agent tools file with the Rust core, which has tools and arguments the legacy backend
// does not (shared/coreOnlyTools.ts). It must not list those tools or take those arguments: one it took and ignored
// would let a retried post repeat, or skip a schema guard, without a word (KOB-69).
import { expect, test } from 'vitest';
import { createTools } from '../public/agent/atlas-tools.mjs';
import {
  CORE_ONLY_ARGUMENTS,
  CORE_ONLY_TOOLS,
  coreOnlyToolError,
  legacyArgumentsError,
  legacyTools,
} from '../shared/coreOnlyTools';

const all = createTools();
const legacy = legacyTools(all);
const byAction = (tools: typeof all, action: string) => tools.find((t) => t.action === action)!;
type Schema = {
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: unknown[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  additionalProperties?: Schema | boolean;
};

/** What a schema takes inside it: its properties, its items as `[]`, its alternatives and its free keys as `{}`. */
function inside(schema: Schema, path: string): string[] {
  const free = typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined;
  return [
    ...argumentsOf(schema, `${path}.`),
    ...(schema.items ? argumentsOf(schema.items, `${path}[].`) : []),
    ...(schema.items?.anyOf ?? schema.items?.oneOf ?? []).flatMap((s) => argumentsOf(s, `${path}[].`)),
    ...(schema.anyOf ?? schema.oneOf ?? []).flatMap((s) => argumentsOf(s, `${path}.`)),
    ...(free ? argumentsOf(free, `${path}{}.`) : []),
  ];
}

/** Every argument a schema takes, nested ones as `edits[].id`, each with its allowed values when it lists them. */
function argumentsOf(schema: Schema, prefix = ''): string[] {
  return Object.entries(schema.properties ?? {}).flatMap(([key, inner]) => {
    const path = `${prefix}${key}`;
    const values = inner.enum ? `(${inner.enum.join('|')})` : '';
    return [`${path}${values}`, ...inside(inner, path)];
  });
}

test('every core-only tool and argument is still in the tools file, so the list never names something gone', () => {
  for (const action of CORE_ONLY_TOOLS) expect(all.some((t) => t.action === action), action).toBe(true);
  for (const [action, names] of Object.entries(CORE_ONLY_ARGUMENTS))
    for (const name of names) expect(argumentsOf(byAction(all, action).inputSchema as Schema), `${action} ${name}`).toContain(name);
});

test('the legacy catalog lists no core-only tool and no core-only argument, and keeps everything else', () => {
  expect(legacy.map((t) => t.action).filter((a) => CORE_ONLY_TOOLS.includes(a))).toEqual([]);
  expect(legacy).toHaveLength(all.length - CORE_ONLY_TOOLS.length);
  for (const [action, names] of Object.entries(CORE_ONLY_ARGUMENTS)) {
    const kept = argumentsOf(byAction(legacy, action).inputSchema as Schema);
    const full = argumentsOf(byAction(all, action).inputSchema as Schema);
    expect(full.filter((a) => !kept.includes(a)).sort(), action).toEqual([...names].sort());
  }
  // A nested argument goes from each item, and the item keeps the rest.
  const edit = (byAction(legacy, 'db_rows_update').inputSchema as Schema).properties!.edits.items!;
  expect(Object.keys(edit.properties!)).toEqual(['id', 'values', 'order', 'archived', 'archive_children']);
  // The shared catalog itself is left as it is, for the Rust core and the device kit.
  expect(argumentsOf(byAction(all, 'post').inputSchema as Schema)).toContain('dedupe_key');
});

// When this fails, the tools file gained (or lost) a tool or an argument. If hub/convex does what it says, update
// legacy-tools.txt (npx vitest run tests/core-only-tools.test.ts -u) and check the diff. If only the Rust core does,
// add it to shared/coreOnlyTools.ts instead, so the legacy backend refuses it rather than ignoring it.
test('the legacy catalog changes only on purpose', async () => {
  const lines = [...legacy]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => {
      const quiet = (t.quiet ?? []).map((q) => `~${q}`);
      return `${t.name}${t.action === t.name ? '' : ` (${t.action})`}: ${[...argumentsOf(t.inputSchema as Schema), ...quiet].join(', ')}`;
    });
  await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('legacy-tools.txt');
});

test('a refusal says which arguments only the core has', () => {
  const post = byAction(legacy, 'post');
  expect(legacyArgumentsError(post, ['dedupe_key'])).toMatch(
    /^post does not take "dedupe_key"\. It takes: .+\. This server does not have "dedupe_key" yet: only the KRNL OS core does\. Nothing was done\.$/,
  );
  expect(legacyArgumentsError(post, ['txet'])).toMatch(/^post does not take "txet"\. It takes: [^.]+\.$/);
  expect(coreOnlyToolError('ui_page_create')).toBe('ui_page_create is not on this server yet: only the KRNL OS core has it. Nothing was done.');
  expect(coreOnlyToolError('post')).toBeUndefined();
});
