// What ui_page_create tells an AI about a page spec, held to what the renderer takes. An AI that knows nothing of
// KRNL OS writes its page from these words alone, so a field named here that is not one costs it a refused call.
import { expect, test } from 'vitest';
import { createTools } from '../public/agent/atlas-tools.mjs';
import { BLOCK_TYPES, FILTER_OPS, validateUiPageSpec } from '../src/components/intelligent-ui/schema';

const tools = createTools() as { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
const text = tools.find((t) => t.name === 'ui_page_create')!.inputSchema.properties.spec.description!;

/** The fields a block takes, as its own refusal lists them. */
function fieldsOf(type: string): string[] {
  const root = { type, id: 'b', nonsense: 1, ...(type === 'tabs' ? { tabs: [] } : { children: [] }) };
  const r = validateUiPageSpec({ specVersion: 1, id: 'p', title: 'P', root });
  if (r.ok) throw new Error(`${type} took a field it does not have`);
  return r.errors.find((e) => e.path === 'root.nonsense')!.message.replace('Unknown field. Use ', '').split(', ');
}

test('the page spec text names every block, and only fields that block takes', () => {
  for (const type of BLOCK_TYPES) {
    const said = new RegExp(`\\b${type}(?::|\\{) ?([^\\n]*)`).exec(text);
    expect(said, `${type} is not described`).not.toBeNull();
    const takes = fieldsOf(type);
    const layout = ['stack', 'section', 'tabs', 'grid'].includes(type);
    // A layout is written name{field, field: ...}; a data block name: field, field?, then what it is for after a stop.
    const list = layout ? said![1].split('}')[0].replace(/\[.*/, '') : said![1].split('. ')[0].replace(/^only /, '').replace(/[[({].*?[\])}]/g, '');
    const named = [...list.matchAll(/(?:^|, )([a-zA-Z]+)/g)].map((m) => m[1]);
    expect(named.length, type).toBeGreaterThan(0);
    for (const field of named) expect(takes, `${type} has no ${field}`).toContain(field);
  }
});

test('the page spec text names every filter condition but the two that others cover', () => {
  const said = text.slice(text.indexOf('filter: {'));
  expect(FILTER_OPS.filter((op) => !new RegExp(`\\b${op}\\b`).test(said))).toEqual(['not_contains']);
});
