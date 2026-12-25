// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { IssueTitle } = await import('../src/issues/IssueSheet');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test("an issue page's main heading reads the issue's title, and the title stays an editable field", () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const props = {
    title: 'Write the launch checklist',
    saved: true,
    canEdit: true,
    onChange: () => undefined,
    onDone: () => undefined,
  };
  act(() => root!.render(createElement(IssueTitle, props)));
  // A heading that only wraps a text field has no name: screen readers and the browser tests read it as empty.
  expect(host.querySelector('h1')?.textContent).toBe('Write the launch checklist');
  expect(host.querySelector<HTMLTextAreaElement>('#issue-title-edit')?.value).toBe('Write the launch checklist');
  expect(host.querySelector('label[for=issue-title-edit]')?.textContent).toBe('Title');

  // A Mac window that nobody looks at may end its page once these words are the issue's own (src/shell/sleep.ts).
  const kept = () => host.querySelector('#issue-title-edit')!.hasAttribute('data-kept');
  expect(kept()).toBe(true);
  act(() => root!.render(createElement(IssueTitle, { ...props, saved: false })));
  expect(kept()).toBe(false);

  act(() => root!.render(createElement(IssueTitle, { ...props, title: '  ' })));
  expect(host.querySelector('h1')?.textContent).toBe('Untitled');
});
