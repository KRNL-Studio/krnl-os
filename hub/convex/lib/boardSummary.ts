/** One card of a board as the list of boards draws it: a box with a label. */
export type BoardPreviewBox = { x: number; y: number; w: number; h: number; label: string };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** The first `n` UTF-16 units of a label, never half a character: the core's js_slice is the same. */
const head = (s: string, n: number) => {
  const cut = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/**
 * What the list of boards shows of one board: its key, how many cards it holds, and up to 24 of those cards
 * as boxes with a label. A snapshot is anyone's to write, so a value is read only when it has the type the
 * list shows. A card that is not an object, or has no numeric place, is left out; a size that is not a number
 * is the default; a label that is not text is empty. The Rust core's board_summary (boards.rs) is the same.
 */
export function boardSummary(board: unknown): { key: string; cards: number; preview: BoardPreviewBox[] } {
  const b = isObject(board) ? board : {};
  const cards = Array.isArray(b.cards) ? (b.cards as unknown[]) : [];
  const preview: BoardPreviewBox[] = [];
  for (const c of cards.slice(0, 24)) {
    if (!isObject(c) || !finite(c.x) || !finite(c.y)) continue;
    const size = (key: string, fallback: number) => {
      const box = c[key];
      const v = isObject(box) ? box.value : undefined;
      return finite(v) ? v : fallback;
    };
    const first = Array.isArray(c.components) ? (c.components as unknown[])[0] : undefined;
    const label = isObject(first) ? (text(first.text) ?? text(first.title) ?? '') : '';
    preview.push({
      x: c.x,
      y: c.y,
      w: Math.max(100, Math.min(760, size('width', 380))),
      h: Math.max(80, Math.min(500, size('height', 180))),
      label: head(label, 36),
    });
  }
  return { key: text(b.id) ?? '', cards: cards.length, preview };
}
