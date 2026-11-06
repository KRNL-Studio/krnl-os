// Reads what yrs wrote for each corpus document with y-prosemirror, as the editor would, and
// checks it is the same document and the same Yjs layout:
//   KRNL_DOCS_YRS_OUT=/tmp/yrs.json cargo test -p krnl-docs --test oracle
//   ./node_modules/.bin/tsx check-yrs.ts /tmp/yrs.json
import { readFileSync } from 'node:fs';
import * as Y from 'yjs';
import { yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror';
import { documentMarkdown, documentSchema } from '../../../hub/convex/lib/document';
import { dumpFragment } from './ydump';

const written = JSON.parse(readFileSync(process.argv[2], 'utf8')) as Record<
  string,
  { update: string; pm: string; ydump: unknown; markdown: string }
>;
const schema = documentSchema();
let failed = 0;
for (const [name, { update, pm, ydump, markdown }] of Object.entries(written)) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  const fragment = doc.getXmlFragment('document-store');
  const node = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  const read = JSON.stringify(node.toJSON());
  const layout = JSON.stringify(dumpFragment(fragment)) === JSON.stringify(ydump);
  const same = read === pm;
  const md = documentMarkdown(node) === markdown;
  const ok = same && layout && md;
  if (!ok) failed++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${same ? '' : ' (document differs)'}${layout ? '' : ' (layout differs)'}${md ? '' : ' (markdown differs)'}`,
  );
}
console.log(`${Object.keys(written).length - failed}/${Object.keys(written).length} read back by y-prosemirror unchanged, with the same markdown`);
process.exit(failed ? 1 : 0);
