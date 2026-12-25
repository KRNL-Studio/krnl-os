import { expect, test } from 'vitest';
import { parseFormula, evaluateFormula, formulaInput, formulaResult, formulaDependencies, formulaLimits, type FormulaValue } from '../shared/databaseFormula';
import type { Property } from '../shared/databases';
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
    ['dateBetween(date("2026-10-10"), prop("Date"), "days")', 1], ['dateAdd(date("2026-01-31"), 1, "months")', { start: '2026-02-28' }], ['now()', { start: '2026-10-09T12:00:00.000Z' }],
  ];
  for (const [source, expected] of cases) expect(await run(source), source).toEqual(expected);
  expect(formulaResult(4, 'number')).toBe(4);
  expect(() => formulaResult('4', 'number')).toThrow('number');
  expect(formulaDependencies(parseFormula('prop("Amount") + sum(prop("Invoices").prop("Amount"))'))).toEqual({ properties: ['Amount', 'Invoices'], related: [{ relation: 'Invoices', property: 'Amount' }] });
});

test('how long something lasted comes from a date with an end', async () => {
  const minutes = 'if(empty(dateEnd(prop("When"))), null, dateBetween(dateEnd(prop("When")), prop("When"), "minutes"))';
  const lasted = (When: FormulaValue) => evaluateFormula(parseFormula(minutes), { prop: () => When, related: async () => [] });
  expect(await lasted({ start: '2026-12-24T23:10', end: '2026-12-25T06:50', timeZone: 'Asia/Kolkata' })).toBe(460);
  expect(await lasted({ start: '2026-12-24' })).toBeNull();
  expect(await lasted(null)).toBeNull();
  await expect(run('dateEnd("soon")')).rejects.toThrow('ISO date');
});

test('formulas cannot access globals or execute code and all resource limits are enforced', async () => {
  for (const source of ['process.exit()', 'globalThis', 'prop("Name").constructor', 'new Date()', 'Function("return 1")()', 'eval("1")', 'prop("Name")[0]', 'while(true){}', 'prop("Name").prop("X").prop("Y")']) expect(() => parseFormula(source), source).toThrow();
  expect(() => parseFormula('1'.repeat(formulaLimits.length + 1))).toThrow('longer');
  expect(() => parseFormula('('.repeat(40) + '1' + ')'.repeat(40))).toThrow('deeply');
  expect(() => parseFormula(Array.from({ length: 300 }, () => '1').join('+'))).toThrow();
  await expect(evaluateFormula(parseFormula('1 + 2'), { ...context, steps: 1 })).rejects.toThrow('limit');
  for (const source of ['1 / 0', 'sqrt(-1)', 'pow(10, 1000)', '1 + true', 'round(1, 100)', 'date("bad")', 'date("2026-02-30")', 'now(1)', 'contains(1, 2)', 'prop()', 'replace("x", "", "y")']) await expect(run(source), source).rejects.toThrow();
});

const option = (id: string, name: string) => ({ id, name, color: 'gray' });
const statusProperty = { id: 'status', name: 'Status', type: 'status', settings: { options: [option('o0', 'Scheduled'), option('o1', 'Sent'), option('o6', 'Cancelled (not sent)')] } } as Property;
const tagsProperty = { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: [option('t1', 'Urgent'), option('t2', 'Follow up')] } } as Property;
const evaluate = (source: string, cells: Record<string, FormulaValue>) =>
  evaluateFormula(parseFormula(source), { prop: (name: string): FormulaValue => cells[name] ?? null, related: async () => [], now: Date.parse('2026-10-09T12:00:00Z') });

test('select and status values match by option id or by label, case-sensitively', async () => {
  const scheduled = { Status: formulaInput(statusProperty, 'o0') };
  const cancelled = { Status: formulaInput(statusProperty, 'o6') };
  for (const source of ['prop("Status") == "o0"', 'prop("Status") == "Scheduled"', 'prop("Status") != "Sent"']) expect(await evaluate(source, scheduled), source).toBe(true);
  expect(await evaluate('prop("Status") == "scheduled"', scheduled)).toBe(false);
  expect(await evaluate('prop("Status") != "Cancelled (not sent)"', cancelled)).toBe(false);
  expect(await evaluate('prop("Status") != "o6"', cancelled)).toBe(false);
  expect(await evaluate('prop("Status") == "Sent"', cancelled)).toBe(false);
  expect(await evaluate('prop("Status") == null', { Status: formulaInput(statusProperty, undefined) })).toBe(true);
  // A stored id that no option matches (the option was deleted) stays plain text.
  expect(await evaluate('prop("Status") == "o9"', { Status: formulaInput(statusProperty, 'o9') })).toBe(true);
});

test('multi-select contains and equality accept option ids and labels', async () => {
  const cells = { Tags: formulaInput(tagsProperty, ['t1', 't2']) };
  expect(await evaluate('contains(prop("Tags"), "Urgent")', cells)).toBe(true);
  expect(await evaluate('contains(prop("Tags"), "t2")', cells)).toBe(true);
  expect(await evaluate('contains(prop("Tags"), "urgent")', cells)).toBe(false);
  expect(await evaluate('contains(prop("Tags"), "Missing")', cells)).toBe(false);
  expect(await evaluate('contains(prop("Tags"), "Follow up")', { Tags: formulaInput(tagsProperty, ['t1']) })).toBe(false);
  expect(await evaluate('length(prop("Tags"))', cells)).toBe(2);
});

test('when a label is another option id, the id wins', async () => {
  const ambiguous = { id: 'direction', name: 'Direction', type: 'select', settings: { options: [option('o0', 'o1'), option('o1', 'Inbound')] } } as Property;
  const labelOnly = { Direction: formulaInput(ambiguous, 'o0') };
  const idOnly = { Direction: formulaInput(ambiguous, 'o1') };
  expect(await evaluate('prop("Direction") == "o1"', labelOnly)).toBe(false);
  expect(await evaluate('prop("Direction") == "o1"', idOnly)).toBe(true);
  expect(await evaluate('prop("Direction") == "Inbound"', idOnly)).toBe(true);
  expect(await evaluate('prop("Direction") == "o0"', labelOnly)).toBe(true);
});

test('text output and text operators use the option label', async () => {
  const cells = { Status: formulaInput(statusProperty, 'o1'), Tags: formulaInput(tagsProperty, ['t1', 't2']) };
  expect(await evaluate('format(prop("Status"))', cells)).toBe('Sent');
  expect(await evaluate('concat("Status: ", prop("Status"))', cells)).toBe('Status: Sent');
  expect(await evaluate('prop("Status") + "!"', cells)).toBe('Sent!');
  expect(await evaluate('format(prop("Tags"))', cells)).toBe('Urgent, Follow up');
  expect(await evaluate('upper(prop("Status"))', cells)).toBe('SENT');
  expect(await evaluate('length(prop("Status"))', cells)).toBe(4);
  const selected = await evaluate('prop("Status")', cells);
  expect(formulaResult(selected, 'text')).toBe('Sent');
  expect(() => formulaResult(selected, 'number')).toThrow('number');
});

test('options order by stored id, and dates still compare as dates', async () => {
  const cells = { Status: formulaInput(statusProperty, 'o0') };
  expect(await evaluate('prop("Status") < "o1"', cells)).toBe(true);
  expect(await evaluate('prop("Status") >= "o1"', cells)).toBe(false);
  expect(await evaluate('dateBetween(prop("Due"), date("2026-01-01T00:00:00Z"), "minutes")', { Due: { start: '2026-01-02T00:00:00Z' } })).toBe(1440);
});

test('a day and whole days is a day, with no time to be read in another place', async () => {
  const day = { When: { start: '2026-12-28' } };
  expect(await evaluate('dateAdd(prop("When"), 7, "days")', day)).toEqual({ start: '2027-01-04' });
  expect(formulaResult(await evaluate('dateAdd(prop("When"), -1, "month")', day), 'date')).toEqual({ start: '2026-11-28' });
  expect(formulaResult(await evaluate('prop("When")', day), 'date')).toEqual({ start: '2026-12-28' });
  expect(await evaluate('dateAdd(prop("When"), 24, "hours")', day)).toEqual({ start: '2026-12-29T00:00:00.000Z' });
  expect(await evaluate('dateAdd(prop("When"), 7, "days")', { When: { start: '2026-12-28T09:30:00Z' } })).toEqual({ start: '2027-01-04T09:30:00.000Z' });
});

test('formulaInput leaves non-option values untouched', () => {
  const plain = { id: 'n', name: 'N', type: 'number' } as Property;
  expect(formulaInput(plain, 4)).toBe(4);
  expect(formulaInput(plain, undefined)).toBeNull();
  expect(formulaInput(statusProperty, null)).toBeNull();
});

test('a blank number in arithmetic gives a blank result, as the formula guide says (KOB-34)', async () => {
  const blank = { Amount: null, Score: null };
  const filled = { Amount: 100, Score: 0.5 };
  for (const source of [
    'prop("Amount") * 0.18',
    '0.18 * prop("Amount")',
    'prop("Amount") + 1',
    'prop("Amount") - prop("Score")',
    'prop("Score") / (prop("Amount") - prop("Amount"))',
    'prop("Amount") % 7',
    'prop("Amount") ^ 2',
    '-prop("Amount")',
    'abs(prop("Amount"))',
    'round(prop("Amount"), 2)',
    'floor(prop("Amount"))',
    'ceil(prop("Amount"))',
    'sqrt(prop("Amount"))',
    'pow(prop("Amount"), 2)',
    'pow(2, prop("Amount"))',
  ])
    expect(await evaluate(source, blank), source).toBeNull();
  // A filled number still calculates, and a real mistake is still an error.
  expect(await evaluate('prop("Amount") * 0.18', filled)).toBeCloseTo(18);
  await expect(evaluate('prop("Score") / (prop("Amount") - prop("Amount"))', filled)).rejects.toThrow('not finite');
  await expect(evaluate('prop("Name") + 1', { Name: 'Acme' })).rejects.toThrow('Expected a number');
  await expect(evaluate('prop("Amount") + true', blank)).rejects.toThrow('Expected a number');
  // sum and average already skip blanks.
  expect(await evaluate('sum(prop("Amount"), 5)', blank)).toBe(5);
});
