import { addDays, type UiCellValue, type UiDatabaseSnapshot } from '@/components/intelligent-ui';
import type { Property } from '../../shared/databases';
import { evaluateFormula, formulaInput, formulaResult, parseFormula } from '../../shared/databaseFormula';

/** The databases a template makes, as its bundle has them. */
export type TemplateDatabase = { ref: string; name: string; properties: Property[] };
/** Made-up rows for each of them, by its `ref`: a value for each column. They show a template before it is installed. */
export type TemplateExamples = Record<string, { columns: string[]; rows: UiCellValue[][] }>;

const WHEN = /^@(-?\d+)(T\d{2}:\d{2})?(?:\/@(-?\d+)(T\d{2}:\d{2})?)?$/;

/** The day the made-up rows are told on: today, or late last month while this one is too young to have much in it. */
export const exampleDay = (today: string) => (Number(today.slice(8)) >= 15 ? today : `${addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-25`);

/** An example's date is written from today, "@-3" or "@-3T23:10/@-2T06:50", so it is never out of date. */
function dated(value: UiCellValue | undefined, today: string): UiCellValue {
  const found = typeof value === 'string' ? WHEN.exec(value) : null;
  if (!found) return value ?? null;
  const at = (day: string, time = '') => `${addDays(today, Number(day))}${time}`;
  const [, from, fromTime, to, toTime] = found;
  return { start: at(from, fromTime), ...(to && { end: at(to, toTime) }) };
}

/** What the formulas of a table say of one row. Examples leave them out, so they cannot fall out of step. */
async function worked(properties: Property[], values: Record<string, UiCellValue>): Promise<Record<string, UiCellValue>> {
  const out = { ...values };
  for (const { id, settings } of properties) {
    if (!settings?.formula) continue;
    const { expression, resultType } = settings.formula;
    const read = (name: string) => {
      const property = properties.find((p) => p.name === name);
      return property ? formulaInput(property, out[property.id]) : null;
    };
    out[id] = formulaResult(await evaluateFormula(parseFormula(expression), { prop: read, related: () => Promise.resolve([]) }), resultType);
  }
  return out;
}

/** A template's databases with its example rows in them, for a page to be drawn from. */
export function withExamples(databases: TemplateDatabase[], examples: TemplateExamples, today: string, labels?: Record<string, string>): Promise<UiDatabaseSnapshot[]> {
  return Promise.all(
    databases.map(async ({ ref, name, properties }) => {
      const { columns, rows } = examples[ref] ?? { columns: [], rows: [] };
      const filled = rows.map((row) => Object.fromEntries(columns.map((id, k) => [id, dated(row[k], today)])));
      return { id: ref, name, properties, labels, rows: await Promise.all(filled.map(async (values, i) => ({ id: `${ref}_${i}`, values: await worked(properties, values) }))) };
    }),
  );
}
