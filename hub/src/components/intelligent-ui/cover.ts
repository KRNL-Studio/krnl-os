/** An app's cover: the drawing and the colour it is known by, and a headline worked out from its own data. */
import type { UiAsk, UiDataSource } from './answers';
import { figure } from './binder';
import { inBraces, type UiCover, type UiFigure } from './schema';
import { during, stretchOf } from './stretch';
import { cellText, propertyFormat, shortValue, type ResolveContext } from './values';

export type CoverWords = { headline: string; line?: string };

const figureAsk = (f: UiFigure, ctx: ResolveContext): UiAsk => {
  const filter = during(f.filter, f.over, f.over && stretchOf(f.over, ctx.today));
  if (f.showPropertyId) return { databaseId: f.databaseId, filter, rows: { propertyIds: [f.showPropertyId], sort: f.sort, limit: 1 } };
  return { databaseId: f.databaseId, filter, measures: [{ aggregation: f.aggregation ?? 'count', propertyId: f.propertyId }] };
};

export const coverAsks = (cover: UiCover | undefined, ctx: ResolveContext): UiAsk[] => (cover?.figures ?? []).map((f) => figureAsk(f, ctx));

const TESTS = {
  equals: (a: number, b: number) => a === b,
  not_equals: (a: number, b: number) => a !== b,
  gt: (a: number, b: number) => a > b,
  gte: (a: number, b: number) => a >= b,
  lt: (a: number, b: number) => a < b,
  lte: (a: number, b: number) => a <= b,
};

/** A figure is never broken over two lines: "7 h 24 min" stays together. A row's name may be. */
const whole = (text: string) => (text.length < 14 ? text.replace(/ /g, '\u00a0') : text);

/**
 * The first thing the cover has to say that is so, with its figures in it. Undefined while an answer is on its way;
 * null when nothing can be said, because a figure's table or column is gone, and then the app's name stands there.
 */
export function resolveCover(cover: UiCover | undefined, source: UiDataSource, ctx: ResolveContext): CoverWords | null | undefined {
  if (!cover) return null;
  const known = new Map<string, { value: number | null; text: string }>();
  for (const f of cover.figures ?? []) {
    if (source.isPending?.(f.databaseId)) return undefined;
    const db = source.getDatabase(f.databaseId);
    if (!db) continue;
    const answer = source.answer(figureAsk(f, ctx), ctx);
    if (!answer) return undefined;
    if (f.showPropertyId) {
      const property = db.properties.find((p) => p.id === f.showPropertyId);
      const row = answer.rows?.[0];
      if (property && row) known.set(f.name, { value: 1, text: property.type === 'title' ? row.title : cellText(row.values[property.id], property, db, ctx.locale) });
      continue;
    }
    const found = figure(answer);
    // Adding up nothing is 0. The average of nothing is no number at all.
    const value = found ?? (f.aggregation === 'sum' || f.aggregation === 'count' ? 0 : null);
    if (value === null) continue;
    const left = f.leftOf === undefined ? value : f.leftOf - value;
    const format = f.format ?? (f.aggregation === 'count' ? 'number' : propertyFormat(db.properties.find((p) => p.id === f.propertyId)));
    known.set(f.name, { value: left, text: shortValue(left, format, ctx.locale) });
  }
  const names = (words?: string) => inBraces(words).map(([name]) => name);
  const fill = (words: string) =>
    words.replace(/\{([^{}]*)\}/g, (_, inside: string) => {
      const [name, one, more] = inside.split('|');
      const figure = known.get(name);
      return one === undefined ? whole(figure?.text ?? '') : figure?.value === 1 ? one : more;
    });
  const said = cover.says.find(({ say, figure: by, op, value }) => {
    if (!names(say).every((name) => known.get(name)?.text)) return false;
    if (by === undefined || op === undefined || value === undefined) return true;
    const now = known.get(by)?.value;
    return now != null && TESTS[op](now, value);
  });
  if (!said) return null;
  const line = said.line && names(said.line).every((name) => known.get(name)?.text) ? fill(said.line) : undefined;
  return { headline: fill(said.say), line };
}

