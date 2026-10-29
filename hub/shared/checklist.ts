// An issue's "Done when" list as a checklist (KOB-127). The bullets under a "Done when" line in the description are
// its items. Ticks are kept by each item's text, so editing the description keeps the ticks of the items it left alone.
// Pure functions only: the server, the page and the tests all use these.

export type ChecklistItem = { text: string; depth: number };

/** The most items one description gives. */
export const CHECKLIST_MAX = 50;
const ITEM_MAX = 300;

/** "Done when", "**Done when:**", "## Done when", "_Done when_:" and the like, alone on its line. */
const HEADING = /^\s*(?:#{1,6}\s*)?[*_]{0,2}\s*done when\s*:?\s*[*_]{0,2}\s*:?\s*$/i;
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

/** One item's text as ticks keep it: spaces run together, nothing at either end. */
export const itemKey = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The items of the first "Done when" list in a description, nested ones too, in order. */
export function checklistOf(description: string | undefined): ChecklistItem[] {
  if (!description) return [];
  const lines = description.split('\n');
  const start = lines.findIndex((l) => HEADING.test(l));
  if (start < 0) return [];
  const items: ChecklistItem[] = [];
  let blank = false;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const m = BULLET.exec(line);
    if (m) {
      const text = itemKey(m[2]).slice(0, ITEM_MAX);
      if (text) items.push({ text, depth: Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2)) });
      blank = false;
      if (items.length >= CHECKLIST_MAX) break;
      continue;
    }
    // An indented line carries on the item above it. Anything else ends the list, as does a gap before plain text.
    if (items.length && !blank && /^\s{2,}\S/.test(line)) {
      const last = items[items.length - 1];
      last.text = itemKey(`${last.text} ${line}`).slice(0, ITEM_MAX);
      continue;
    }
    if (items.length || !blank) break;
  }
  return items;
}

/** The item's words without Markdown's bold, italics and code marks, for showing it in a line. */
export const plainItem = (text: string) => text.replace(/(\*\*|__|`)/g, '');
