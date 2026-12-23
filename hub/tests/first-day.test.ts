// The first day (src/today/firstDayModel.ts): who gets it, which things it offers, and that each goes once it is done.
import { describe, expect, test } from 'vitest';
import { isNewHere, JOINED_MS, justJoined, stepsOf, type FirstDayFacts } from '../src/today/firstDayModel';

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 11, 14, 10);
type Who = Parameters<typeof isNewHere>[0];

function who({ joined = NOW - DAY, made = NOW - 300 * DAY, maker = 'u1', kind = 'human', projects = 2 } = {}): Who {
  return {
    me: { _id: 'm7', userId: 'u7', _creationTime: joined, kind },
    workspace: { _id: 'w1', _creationTime: made, createdBy: maker, name: 'Northwind' },
    projects: Array.from({ length: projects }, () => ({})),
  } as unknown as Who;
}

describe('who it is for', () => {
  test('a person in their first two weeks, or in a workspace with nothing in it', () => {
    expect(isNewHere(who(), NOW)).toBe(true);
    expect(isNewHere(who({ joined: NOW - 14 * DAY }), NOW)).toBe(false);
    expect(isNewHere(who({ joined: NOW - 90 * DAY, projects: 0 }), NOW)).toBe(true);
    expect(isNewHere(who({ kind: 'agent' }), NOW)).toBe(false);
  });

  test('someone has joined when another person made the workspace, for two days', () => {
    expect(justJoined(who(), NOW)).toBe(true);
    expect(justJoined(who({ joined: NOW - JOINED_MS }), NOW)).toBe(false);
    expect(justJoined(who({ maker: 'u7' }), NOW)).toBe(false);
    // An import or an old server names no maker. A row made with the workspace is its maker's.
    expect(justJoined(who({ made: NOW - DAY - 60_000 }), NOW)).toBe(false);
    expect(justJoined(who({ made: NOW - DAY - 60_001 }), NOW)).toBe(true);
    expect(justJoined(who({ kind: 'agent' }), NOW)).toBe(false);
  });
});

describe('what it offers', () => {
  const facts: FirstDayFacts = {
    projectless: false,
    ai: null,
    told: true,
    project: 'Harbour',
    planned: false,
    bring: ['pages', 'chats'],
  };
  const ids = (over: Partial<FirstDayFacts>, hidden: string[] = []) =>
    stepsOf({ ...facts, ...over }, hidden).map((step) => step.id);

  test('asking an AI to plan is not offered before one has signed in', () => {
    expect(ids({})).toEqual(['connect', 'bring']);
    expect(ids({ ai: 'Claude' })).toEqual(['plan', 'bring']);
    expect(stepsOf({ ...facts, ai: 'Claude' }, [])[0].title).toBe('Ask Claude to plan Harbour');
  });

  test('each goes once it is really done', () => {
    expect(ids({ ai: 'Claude', planned: true })).toEqual(['bring']);
    expect(ids({ ai: 'Claude', planned: true, bring: [] })).toEqual([]);
    expect(ids({ ai: 'Claude', project: undefined, projectless: true })).toEqual(['project', 'bring']);
  });

  test('what every AI reads first comes after an AI to read it, and before asking one to plan', () => {
    expect(ids({ told: false })).toEqual(['connect', 'about', 'bring']);
    expect(ids({ told: false, ai: 'Claude' })).toEqual(['about', 'plan', 'bring']);
  });

  test('one hidden by hand stays away, and there are never more than three', () => {
    expect(ids({}, ['connect'])).toEqual(['bring']);
    expect(ids({ greet: '#general', projectless: true })).toEqual(['hello', 'project', 'connect']);
    expect(ids({ greet: '#general', projectless: true }, ['hello'])).toEqual(['project', 'connect', 'bring']);
  });
});
