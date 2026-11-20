// The public form page's HTML, as hub/shared/databaseFormHtml.ts renders it today. The cases and the HTML
// expected for each are in a file the Rust test (krnl-api functions/database_form_html/tests.rs) checks
// form_html against, so the two renderers are held to the same bytes. A change to the TS renderer shows up
// here; the file then takes the new HTML, and the Rust test says whether the core renders it too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { formHtml } from '../../../../hub/shared/databaseFormHtml.ts';

const SOURCE_HTML = new URL('../../../crates/krnl-api/src/functions/database_form_html/source_html.json', import.meta.url);

test('every case renders exactly the HTML the Rust test expects', () => {
  const entries = JSON.parse(fs.readFileSync(SOURCE_HTML, 'utf8'));
  assert.equal(entries.length, 12);
  for (const [i, { case: c, html }] of entries.entries()) {
    assert.equal(formHtml(c.form, c.token, c.submitted ?? false, c.feedback, c.siteKey), html, `case ${i}`);
  }
});
