// An empty image, video, sound or file block shows the app's own panel (F43): a button that chooses a file, not the
// browser's "Choose File  No file chosen", and while it is open the blocks after it move down so it covers none.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { PANEL_GAP, roomBelow, WEB_LINK } from '../src/docs/filePanelRoom';

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

test('the blocks after the open panel move down by its height and a gap', () => {
  expect(roomBelow('2dc8b576-7c84-486d-ade9-2ac00ca98cf6', 151.2)).toBe(
    `.document-editor .bn-block-outer[data-id="2dc8b576-7c84-486d-ade9-2ac00ca98cf6"] { margin-bottom: ${152 + PANEL_GAP}px; }`,
  );
  // Before the panel is measured nothing moves.
  expect(roomBelow('a', 0)).toBe('');
  // An id cannot break out of the rule.
  expect(roomBelow('a"] { color: red } [x="', 10)).toBe('');
});

test("the editor uses the app's panel in place of BlockNote's, always below its block", () => {
  const render = read('docs/BlockNoteRender.tsx');
  expect(render).toContain('filePanel={false}');
  expect(render).toContain('<FilePanelController filePanel={DocumentFilePanel} floatingUIOptions={FILE_PANEL_BELOW} />');
  expect(render).not.toMatch(/flip\(/);
});

test("the panel's file field is hidden behind a Button, and the panel reserves its room", () => {
  const panel = read('docs/FilePanel.tsx');
  expect(panel).toMatch(/<Input\s+ref=\{picker\}\s+type="file"[\s\S]*?className="hidden"[\s\S]*?tabIndex=\{-1\}/);
  expect(panel).toMatch(/<Button variant="secondary" aria-disabled=\{busy\}[^>]*onClick=\{\(\) => !busy && picker\.current\?\.click\(\)\}>/);
  // While it uploads the label stays and a spinner takes the icon's place (spec 3.8).
  expect(panel).toMatch(/\{busy \? <Loader2 className="size-3\.5 animate-spin" aria-hidden \/> : <Upload aria-hidden \/>\}\s*Choose \{kind\.short\}/);
  expect(panel).toContain('{reserveRoom && <style>{roomBelow(blockId, height)}</style>}');
  // A new panel for each block, so a half-typed link or an error never carries over.
  expect(panel).toContain('<Panel key={blockId} blockId={blockId} reserveRoom={reserveRoom} />');
});

test('a link must be a web address', () => {
  expect(WEB_LINK.test('https://example.com/a.png')).toBe(true);
  expect(WEB_LINK.test('http://example.com/a.png')).toBe(true);
  expect(WEB_LINK.test('javascript:alert(1)')).toBe(false);
  expect(WEB_LINK.test('data:image/png;base64,AAAA')).toBe(false);
  expect(WEB_LINK.test('example.com/a.png')).toBe(false);
  const panel = read('docs/FilePanel.tsx');
  expect(panel).toMatch(/if \(!WEB_LINK\.test\(url\)\)/);
  expect(panel).toContain('noValidate');
});

test("the toolbar's Replace opens the same panel, which then leaves the page's spacing alone", () => {
  const button = read('docs/FileReplaceButton.tsx');
  expect(button).toContain('<DocumentFilePanel blockId={block.id} reserveRoom={false} />');
  expect(button).not.toContain('FilePanel blockId={block.id} />');
});

test('the file removal warning makes sense in a personal home as well as a shared one', () => {
  expect(read('attachments/useRemoveFiles.tsx')).toContain('description="This deletes the file, and it cannot be undone."');
});
