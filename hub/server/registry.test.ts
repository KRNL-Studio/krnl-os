import { describe, expect, it } from 'vitest';
import appSchema from '../convex/schema';
import { APP_NUMBERS, allTables } from './engine/registry';

// An id carries its table's number. A table without a pinned number is numbered by sorted name,
// so adding one shifts every unpinned table after it and their stored ids stop validating.
describe('table numbers', () => {
  it('pins every table in the app schema', () => {
    const names = Object.keys((appSchema as unknown as { tables: Record<string, unknown> }).tables);
    expect(names.filter((n) => APP_NUMBERS[n] === undefined)).toEqual([]);
  });

  it('gives every table its own number', () => {
    const numbers = allTables().map((t) => t.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('keeps the numbers production ids were made with', () => {
    expect([APP_NUMBERS.folders, APP_NUMBERS.runRefusals, APP_NUMBERS.agentSessions]).toEqual([10100, 10101, 10102]);
  });
});
