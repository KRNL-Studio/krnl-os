// What the agent tools file (public/agent/atlas-tools.mjs) offers that only the Rust core in krnl/ does. The legacy
// backend (convex/ and server/, behind os.krnl.studio until the move) reads the same file, so it takes its catalog
// through `legacyTools`: it lists none of these tools and refuses these arguments by name. An argument the legacy
// backend took and then ignored would let a retried post repeat or skip a schema guard without a word (KOB-69).
//
// tests/core-only-tools.test.ts fails when the tools file gains a tool or an argument that is neither in the legacy
// catalog it keeps (tests/legacy-tools.txt) nor named here. Name it here unless hub/convex does what it says.

import { unknownArgumentsError } from '../public/agent/atlas-tools.mjs';

/** Tools only the core has, by action: App Pages and widgets, templates, and waking a cloud agent. */
export const CORE_ONLY_TOOLS: readonly string[] = [
  'agent_wake',
  'agent_wake_clear',
  'agent_wake_set',
  'template_install',
  'ui_page_create',
  'ui_page_get',
  'ui_page_list',
  'ui_page_update',
  'ui_widget_get',
  'ui_widget_list',
  'ui_widget_save',
];

/** Arguments only the core reads, by action. `edits[].expect` is `expect` in each item of `edits`. */
export const CORE_ONLY_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  issue_update: ['revision'],
  post: ['dedupe_key'],
  db_rows_add: ['by_id'],
  db_rows_update: ['by_id', 'schema_hash', 'edits[].expect'],
};

type Schema = Record<string, unknown>;
type Tool = { name: string; action: string; inputSchema: Schema };

/** `schema` without the argument at `path` (`['edits', '[]', 'expect']`), in its properties and its required list.
 *  One the tools file no longer has is left alone here, so the agent API still loads; the test names it. */
function withoutArgument(schema: Schema, [key, ...rest]: string[]): Schema {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  if (!(key in properties)) return schema;
  if (!rest.length) {
    const { [key]: _left, ...kept } = properties;
    const required = Array.isArray(schema.required) ? schema.required.filter((r) => r !== key) : schema.required;
    return { ...schema, properties: kept, ...(required === undefined ? {} : { required }) };
  }
  const inner = properties[key];
  if (rest[0] === '[]' && !inner.items) return schema;
  const changed =
    rest[0] === '[]' ? { ...inner, items: withoutArgument(inner.items as Schema, rest.slice(1)) } : withoutArgument(inner, rest);
  return { ...schema, properties: { ...properties, [key]: changed } };
}

/** The catalog as the legacy backend offers it: no core-only tool, and no core-only argument in any schema. */
export function legacyTools<T extends Tool>(tools: readonly T[]): T[] {
  return tools
    .filter((tool) => !CORE_ONLY_TOOLS.includes(tool.action))
    .map((tool) => {
      const left = CORE_ONLY_ARGUMENTS[tool.action];
      if (!left) return tool;
      const inputSchema = left.reduce((schema, arg) => withoutArgument(schema, arg.replace(/\[\]/g, '.[]').split('.')), tool.inputSchema);
      return { ...tool, inputSchema };
    });
}

/** Why a call to a core-only tool is refused, or undefined for any other action. */
export function coreOnlyToolError(action: string): string | undefined {
  return CORE_ONLY_TOOLS.includes(action)
    ? `${action} is not on this server yet: only the KRNL OS core has it. Nothing was done.`
    : undefined;
}

/** The refusal for arguments a legacy tool does not take, saying which of them only the core has. */
export function legacyArgumentsError(tool: Tool, names: string[]): string {
  const core = names.filter((n) => CORE_ONLY_ARGUMENTS[tool.action]?.includes(n));
  const which = core.map((n) => `"${n}"`).join(', ');
  return core.length
    ? `${unknownArgumentsError(tool, names)} This server does not have ${which} yet: only the KRNL OS core does. Nothing was done.`
    : unknownArgumentsError(tool, names);
}
