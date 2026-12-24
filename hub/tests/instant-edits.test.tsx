// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { toast } from 'sonner';
import { ConvexProvider, ConvexReactClient } from '../src/backend/react';
import { WorkspaceContext } from '../src/shell/workspace';
import { useMarkDone, useMarkRead, useReopen, useSnooze, useUnsnooze } from '../src/inbox/actions';
import { useUpdateIssue, useMoveIssues, useTriageIssue } from '../src/issues/optimistic';
import { useFileItem } from '../src/folders/model';
import { useEditMessage, useRemoveMessage, useRemoveMessages, useResolveMessage } from '../src/chat/optimistic';
import { useAddRows } from '../src/databases/optimistic';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const workspaceId = 'w';
const issueId = 'i';
const projectId = 'p';
const databaseId = 'db';
const open = { workspaceId, done: false };
const done = { workspaceId, done: true };
const page = { channelId: 'c', paginationOpts: { cursor: null, numItems: 10 } };
const thread = { rootId: 'm' };
const view = { databaseId, request: { cursor: null } };
const issue = { _id: issueId, workspaceId, projectId, status: 'triage', rank: 1 };
const message = { _id: 'm', body: 'Before', replyCount: 1 };
const reply = { _id: 'r', body: 'Reply', parentId: 'm' };
const item = { n: { _id: 'n', kind: 'question' }, source: { key: 'key' } };

function useEdits() {
  return {
    done: useMarkDone(),
    read: useMarkRead(),
    reopen: useReopen(),
    snooze: useSnooze(),
    unsnooze: useUnsnooze(),
    update: useUpdateIssue(),
    move: useMoveIssues(),
    file: useFileItem(),
    triage: useTriageIssue(),
    edit: useEditMessage(),
    remove: useRemoveMessage(),
    removeMany: useRemoveMessages(),
    resolve: useResolveMessage(),
    add: useAddRows({}),
  };
}

const cases: [keyof ReturnType<typeof useEdits>, unknown[], string, object, unknown][] = [
  ['done', [['n']], 'inbox:list', open, []],
  ['read', [['n']], 'inbox:list', open, [{ n: { readAt: expect.any(Number) } }]],
  ['reopen', [['d']], 'inbox:list', done, []],
  ['snooze', [['n'], 'hour'], 'inbox:list', open, []],
  ['unsnooze', [['s']], 'inbox:snoozed', { workspaceId }, []],
  [
    'update',
    [{ issueId, assigneeId: 'bea' }],
    'issues:list',
    { projectId },
    { rows: [{ assignee: { name: 'Bea' }, issue: { assigneeId: 'bea' } }] },
  ],
  ['update', [{ issueId, dueDate: '2027-01-03' }], 'issues:get', { issueId }, { issue: { dueDate: '2027-01-03' } }],
  ['update', [{ issueId, description: 'Draft' }], 'issues:get', { issueId }, { issue: { description: 'Draft' } }],
  ['file', ['issue', issueId, 'folder'], 'issues:get', { issueId }, { issue: { folderId: 'folder' } }],
  [
    'triage',
    [{ issueId, decision: 'accept', status: 'todo' }],
    'issues:get',
    { issueId },
    { issue: { status: 'todo' } },
  ],
  ['move', [{ issueIds: [issueId], projectId: 'other' }], 'issues:list', { projectId }, { rows: [] }],
  ['edit', [{ id: 'm', body: 'After' }], 'messages:list', page, { page: [{ message: { body: 'After' } }] }],
  ['edit', [{ id: 'r', body: 'After' }], 'messages:thread', thread, { replies: [{ message: { body: 'After' } }] }],
  ['resolve', [{ id: 'm', resolved: true }], 'messages:thread', thread, { root: { message: { resolved: true } } }],
  ['remove', [{ id: 'm' }], 'messages:list', page, { page: [{ message: { deletedAt: expect.any(Number) } }] }],
  ['remove', [{ id: 'r' }], 'messages:thread', thread, { replies: [] }],
  ['edit', [{ id: 'm', body: 'After' }], 'messages:threads', page, { page: [{ message: { body: 'After' } }] }],
  ['remove', [{ id: 'r' }], 'messages:threads', page, { page: [{ message: { replyCount: 0 } }] }],
  ['removeMany', [{ workspaceId, ids: ['r'] }], 'messages:thread', thread, { replies: [] }],
  [
    'add',
    [{ databaseId, rows: [{ title: 'New' }] }],
    'databases:view',
    view,
    { total: 1, rows: [{ values: { title: 'New' } }] },
  ],
];

test.each(cases)(
  '%s %j changes %s before the reply and rolls back a refusal',
  async (action, args, query, params, expected) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const client = new ConvexReactClient('');
    const root = createRoot(document.createElement('div'));
    const seed = (name: string, a: object, value: unknown) => client.prime(name, a, value, { ref: name, args: a });
    seed('issues:get', { issueId }, { issue });
    seed('issues:list', { projectId }, { rows: [{ issue }] });
    seed('members:mentionable', { workspaceId }, [{ id: 'bea', name: 'Bea', kind: 'human' }]);
    seed('inbox:list', open, [item]);
    seed('inbox:list', done, [{ ...item, n: { _id: 'd', doneAt: 1 } }]);
    seed('inbox:snoozed', { workspaceId }, [{ ...item, n: { _id: 's', snoozedUntil: 1 } }]);
    seed('messages:list', page, { page: [{ message }] });
    seed('messages:threads', page, { page: [{ message }] });
    seed('messages:thread', thread, { root: { message }, replies: [{ message: reply }] });
    seed('databases:view', view, { total: 0, rows: [], cursor: null });
    const edits = {} as Record<typeof action, (...args: unknown[]) => Promise<unknown>>;
    function Probe() {
      Object.assign(edits, useEdits());
      return null;
    }
    const answer = Promise.withResolvers<Response>();
    vi.spyOn(globalThis, 'fetch').mockReturnValue(answer.promise);
    vi.mocked(toast.error).mockClear();
    try {
      await act(() =>
        root.render(
          <ConvexProvider client={client}>
            <WorkspaceContext value={{ workspace: { _id: workspaceId }, me: { _id: 'me' } } as never}>
              <Probe />
            </WorkspaceContext>
          </ConvexProvider>,
        ),
      );
      const current = () => client.current(query, params).value;
      const before = current();
      const sent = edits[action](...args).catch((error: unknown) => error);
      expect.soft(current()).toMatchObject(expected as object);
      answer.resolve(Response.json({ results: [{ status: 'error', errorMessage: 'Refused', errorData: 'Refused' }] }));
      const result = await sent;
      expect(current()).toBe(before);
      if (query.startsWith('inbox:') || action === 'file') expect(toast.error).toHaveBeenCalledWith('Refused');
      else expect(result).toBeInstanceOf(Error);
    } finally {
      await act(() => root.unmount());
      await client.close();
    }
  },
);
