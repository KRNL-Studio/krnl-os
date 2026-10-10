import { expect, test } from 'vitest';
import { parseFormula, evaluateFormula, formulaResult, formulaDependencies, formulaLimits, type FormulaValue } from '../shared/databaseFormula';
const context = { prop: (name: string): FormulaValue => ({ Amount: 12, Name: 'Acme', Paid: true, Date: { start: '2026-10-09' } } as Record<string, FormulaValue>)[name] ?? null, related: async () => [2, null, 4], now: Date.parse('2026-10-09T12:00:00Z') };
const run = (source: string) => evaluateFormula(parseFormula(source), context);

test('safe formula syntax, lazy branches, typed math, text, dates and related values', async () => {
  const cases: [string, FormulaValue][] = [
    ['2 + 3 * 4', 14], ['-(2 + 3)', -5], ['2 ^ 3 ^ 2', 512], ['prop("Amount") / 2', 6],
    ['if(prop("Paid"), "Yes", 1 / 0)', 'Yes'], ['false and (1 / 0 > 0)', false], ['true or (1 / 0 > 0)', true], ['and(true, not(false))', true], ['or(false, true)', true],
    ['empty(prop("Missing"))', true], ['empty(false)', false], ['length(prop("Name"))', 4], ['contains(prop("Name"), "cm")', true], ['format(prop("Amount"))', '12'],
    ['concat(lower("A"), upper("b"), trim(" c "))', 'aBc'], ['replace("abcabc", "ab", "X")', 'XcXc'], ['substring("abc", 1, 2)', 'b'],
    ['abs(-3) + floor(1.8) + ceil(1.2) + round(1.234, 2) + sqrt(4) + pow(2, 3)', 17.23],
    ['sum(prop("Invoices").prop("Amount"))', 6], ['average(prop("Invoices").prop("Amount"))', 3], ['min(4, 2)', 2], ['max(4, 2)', 4],
    ['dateBetween(date("2026-10-10"), prop("Date"), "days")', 1], ['dateAdd(date("2026-01-31"), 1, "months")', { start: '2026-02-28T00:00:00.000Z' }], ['now()', { start: '2026-10-09T12:00:00.000Z' }],
  ];
  for (const [source, expected] of cases) expect(await run(source), source).toEqual(expected);
  expect(formulaResult(4, 'number')).toBe(4);
  expect(() => formulaResult('4', 'number')).toThrow('number');
  expect(formulaDependencies(parseFormula('prop("Amount") + sum(prop("Invoices").prop("Amount"))'))).toEqual({ properties: ['Amount', 'Invoices'], related: [{ relation: 'Invoices', property: 'Amount' }] });
});

test('formulas cannot access globals or execute code and all resource limits are enforced', async () => {
  for (const source of ['process.exit()', 'globalThis', 'prop("Name").constructor', 'new Date()', 'Function("return 1")()', 'eval("1")', 'prop("Name")[0]', 'while(true){}', 'prop("Name").prop("X").prop("Y")']) expect(() => parseFormula(source), source).toThrow();
  expect(() => parseFormula('1'.repeat(formulaLimits.length + 1))).toThrow('longer');
  expect(() => parseFormula('('.repeat(40) + '1' + ')'.repeat(40))).toThrow('deeply');
  expect(() => parseFormula(Array.from({ length: 300 }, () => '1').join('+'))).toThrow();
  await expect(evaluateFormula(parseFormula('1 + 2'), { ...context, steps: 1 })).rejects.toThrow('limit');
  for (const source of ['1 / 0', 'sqrt(-1)', 'pow(10, 1000)', '1 + true', 'round(1, 100)', 'date("bad")', 'date("2026-02-30")', 'now(1)', 'contains(1, 2)', 'prop()', 'replace("x", "", "y")']) await expect(run(source), source).rejects.toThrow();
});
