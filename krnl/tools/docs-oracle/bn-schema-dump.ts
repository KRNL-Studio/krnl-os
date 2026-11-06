import { BlockNoteEditor } from '@blocknote/core';
import { serverDocumentSchema } from '../../../hub/shared/databaseBlock';
const editor = BlockNoteEditor.create({ schema: serverDocumentSchema });
const out: any = { blocks: {}, inline: {}, styles: {} };
for (const [k, b] of Object.entries(editor.schema.blockSchema as any)) out.blocks[k] = { type: (b as any).type, content: (b as any).content, propSchema: Object.fromEntries(Object.entries((b as any).propSchema).map(([p, s]: any) => [p, { default: s.default === undefined ? '__undefined__' : s.default, type: s.type ?? null, values: s.values ?? null }])) };
for (const [k, b] of Object.entries(editor.schema.inlineContentSchema as any)) out.inline[k] = b === 'text' || b === 'link' ? b : { type: (b as any).type, content: (b as any).content, propSchema: (b as any).propSchema };
for (const [k, b] of Object.entries(editor.schema.styleSchema as any)) out.styles[k] = b;
console.log(JSON.stringify(out, null, 1));
