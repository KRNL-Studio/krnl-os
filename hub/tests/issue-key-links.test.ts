// Issue keys such as WR-12 in chat, comments and descriptions become links only when the core names an issue the
// reader may see; everywhere else, and on a backend without `issues:keys`, they stay plain text.
import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { ConvexProvider, type ConvexReactClient } from '../src/backend/react';
import { Markdown } from '../src/chat/Markdown';
import { MarkdownRich } from '../src/chat/MarkdownRich';
import { keysIn, splitKeys, type IssueRef } from '../src/chat/issueKeys';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const WR12: IssueRef = {
  key: 'WR-12',
  current: 'WR-12',
  issueId: 'issue12',
  projectId: 'proj1',
  title: 'Fix the login',
  status: 'in_progress',
};
const known = new Map([['WR-12', WR12]]);

test('keys are whole upper-case words, each once, in a stable order', () => {
  expect(keysIn('WR-12 and APO-2, then WR-12 again')).toEqual(['APO-2', 'WR-12']);
  expect(keysIn('covid-19, x-1, WR-0, WR-12-3, aWR-12, WR-12b, ab-WR-4, UTF-8')).toEqual(['UTF-8']);
  expect(keysIn('(WR-12) "WR-13". WR-14!')).toEqual(['WR-12', 'WR-13', 'WR-14']);
});

test('only known keys are cut out of the text', () => {
  expect(splitKeys('see WR-12 and WR-13.', known)).toEqual(['see ', WR12, ' and WR-13.']);
  expect(splitKeys('see WR-12', new Map())).toEqual(['see WR-12']);
});

const html = (node: ReactNode) => renderToStaticMarkup(h(MemoryRouter, null, node));

test('markdown links known keys and leaves code, links and unknown keys alone', () => {
  const out = html(
    h(MarkdownRich, {
      body: 'Fixed in **WR-12**, not WR-13.\n\n`WR-12` and [WR-12](https://example.com) stay.\n\n```\nWR-12\n```',
      issues: known,
      workspaceId: 'ws1',
    }),
  );
  expect(out.match(/href="\/w\/ws1\/p\/proj1\/issues\/issue12"/g)).toHaveLength(1);
  expect(out).toContain('aria-label="WR-12: Fix the login (In progress)"');
  expect(out).toContain('<code>WR-12</code>');
  expect(out).toContain('href="https://example.com"');
  expect(out).toContain('not WR-13.');
});

test('a hand-written issue link to an issue the reader cannot see is plain text', () => {
  const out = html(h(MarkdownRich, { body: 'See [secret](issue:HR-1).', issues: known, workspaceId: 'ws1' }));
  expect(out).not.toContain('href');
  expect(out).toContain('See <span>secret</span>.');
});

/** A client whose `issues:keys` answers with `value`, or fails as a backend without the function does. */
function client(answer: { value?: IssueRef[]; error?: Error }) {
  const asked: unknown[] = [];
  const fake = {
    subscribe: () => () => {},
    // A server render reads the snapshot without subscribing, so what was asked is read here.
    current: (name: string, args: unknown) => {
      asked.push({ name, args });
      return { value: answer.value, error: answer.error ?? null, loaded: true };
    },
  };
  return { fake: fake as unknown as ConvexReactClient, asked };
}

const workspace = { workspace: { _id: 'ws1' } } as unknown as WorkspaceData;
const inWorkspace = (c: ConvexReactClient, body: string) =>
  html(h(ConvexProvider, { client: c }, h(WorkspaceContext.Provider, { value: workspace }, h(Markdown, { body }))));

test('a chat line asks the core about its keys and links the ones it names', () => {
  const { fake, asked } = client({ value: [WR12] });
  const out = inWorkspace(fake, 'WR-12 is done, APO-2 is not');
  expect(asked).toContainEqual({ name: 'issues:keys', args: { workspaceId: 'ws1', keys: ['APO-2', 'WR-12'] } });
  expect(new Set(asked.map((a) => JSON.stringify(a))).size).toBe(1);
  expect(out).toContain('href="/w/ws1/p/proj1/issues/issue12"');
  expect(out).toContain('is done, APO-2 is not');
});

test('on a backend without issues:keys the keys stay plain text and nothing is thrown', () => {
  const { fake } = client({ error: new Error("Could not find public function for 'issues:keys'") });
  const out = inWorkspace(fake, 'WR-12 is done');
  expect(out).not.toContain('href');
  expect(out).toContain('WR-12 is done');
});

test('text with no keys asks nothing', () => {
  const { fake, asked } = client({ value: [] });
  inWorkspace(fake, 'nothing to see here');
  expect(asked).toEqual([]);
});
