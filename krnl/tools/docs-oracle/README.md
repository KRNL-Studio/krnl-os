# docs-oracle

Scripts that run today's document, Markdown and search code (`hub/convex/lib/document.ts`,
`hub/convex/lib/blocknote.ts`, `hub/convex/lib/knowledge.ts`, on BlockNote and y-prosemirror) so `krnl-docs` can be checked
against it. They import hub's code and its packages, so link hub's `node_modules` first:

    ln -s ../../../hub/node_modules node_modules

| Script | What it does |
|---|---|
| `gen-fixtures.ts` | Writes `crates/krnl-docs/tests/fixtures/documents.json`: blocks, ProseMirror JSON, Markdown and y-prosemirror's Yjs bytes for a corpus, and today's refusals. |
| `gen-knowledge.ts` | Writes `crates/krnl-docs/tests/fixtures/knowledge.json`: what the search helpers give for a corpus. |
| `gen-markdown.ts` | Writes `crates/krnl-docs/tests/fixtures/markdown.json`: what `markdownToBlocks` and `documentMarkdown` give for every CommonMark and GFM spec example and a corpus of their own. Takes the two spec files as arguments (the script's first lines say where they are). |
| `gen-steps.ts` | Writes `crates/krnl-docs/tests/fixtures/steps.json`: ProseMirror steps (from the transform helpers, mutated, raw and hand-written hostile ones) run through a copy of today's `transformSteps` on the corpus, with the document or refusal each gives, and which cases `krnl-docs` refuses on purpose. The seed is fixed, so the file only changes when the code does. |
| `check-yrs.ts` | Reads what yrs wrote (`KRNL_DOCS_YRS_OUT=... cargo test -p krnl-docs --test oracle`) with y-prosemirror and checks the document, the Yjs layout and the Markdown are today's. |
| `schema-dump.ts`, `bn-schema-dump.ts` | Print today's ProseMirror and BlockNote schemas, which `krnl-docs/src/pm/schema.rs` and `nodes.rs` are written from. Rerun them when BlockNote is upgraded. |
| `ydump.ts` | The Yjs layout as JSON, shared by the scripts above. |

Run each with `./node_modules/.bin/tsx <script>`.
