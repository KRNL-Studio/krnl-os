import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { BlockNoteEditor, createExtension } from '@blocknote/core';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { DatabaseView, type DatabaseData } from '../../src/databases/DatabasePage';
import { BlockNoteRender } from '../../src/docs/BlockNoteRender';
import { atlasDocumentSchema, DatabaseBlockContext } from '../../src/docs/databaseBlock';
import { ThemeProvider } from '../../src/lib/theme';
import { RunLimitsDialog } from '../../src/agents/DeviceRunLimits';
import { filePaste } from '../../src/docs/filePaste';
import { fileId } from '../../src/knowledge/attachments';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { ComponentProps, CSSProperties } from 'react';
import { WorkspaceContext, type WorkspaceData } from '../../src/shell/workspace';
import '../../src/index.css';

const params = new URLSearchParams(location.search);
const table = params.has('table');
const hidden = params.has('hidden');
const paste = new URLSearchParams(location.search).has('paste');
const doc = paste || new URLSearchParams(location.search).has('doc');
const list = new URLSearchParams(location.search).has('properties');
const agents = new URLSearchParams(location.search).has('agents');
const database = {
  _id: 'database',
  workspaceId: 'workspace',
  name: 'Example',
  rowCount: table ? 120 : 1,
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    ...(hidden || params.has('undo') ? [{ id: 'notes', name: 'Notes', type: 'text' }] : []),
    ...(list ? ['City', 'Contact', 'Venue', 'Notes'].map((name) => ({ id: name.toLowerCase(), name, type: 'text' })) : []),
  ],
} as DatabaseData['database'];
const view = {
  _id: 'view',
  name: 'List',
  type: table ? 'table' : 'list',
  config: hidden ? { visibleProperties: ['notes'] }
    : params.has('filtered') ? { filters: { propertyId: 'title', op: 'contains', value: 'Row' } }
    : table || list ? {} : { filters: { propertyId: 'title', op: 'contains', value: 'Example' } },
} as DatabaseData['views'][number];
const workspace = { workspace: { _id: 'workspace' }, me: { _id: 'me', role: 'owner' }, projects: [] } as WorkspaceData;
const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
const editor = doc ? BlockNoteEditor.create({
  schema: atlasDocumentSchema,
  initialContent: [{ type: 'paragraph', content: 'Database notes' }, { type: 'databaseView' }],
  extensions: paste ? [createExtension({
    key: 'documentFilePaste',
    prosemirrorPlugins: [filePaste(
      fileId,
      (storageIds) => client.mutation(api.filesAccess.copyBatch, { docId: 'doc' as Id<'docs'>, storageIds: storageIds as Id<'_storage'>[] }),
      (error) => { throw error; },
    )],
  })] : [],
}) : undefined;
if (paste) Object.assign(window, { documentEditor: editor });
const device = {
  keyId: 'device',
  label: 'Studio',
  access: { used: 0, limit: null },
  usage: [],
  settings: { allowed: [], push: [], dailyLimit: 10, overrides: [] },
} as ComponentProps<typeof RunLimitsDialog>['device'];
const members = [{ member: { _id: 'second', kind: 'human', name: 'Priya' } }] as ComponentProps<typeof RunLimitsDialog>['members'];

createRoot(document.getElementById('root')!).render(
  <ConvexProvider client={client}>
    <MemoryRouter>
      <WorkspaceContext value={workspace}>
        {agents ? (
          <RunLimitsDialog device={device} members={members} onClose={() => {}} />
        ) : editor ? (
          <ThemeProvider>
            <DatabaseBlockContext.Provider value={{ docId: 'doc' as never, workspaceId: database.workspaceId, editable: true }}>
              <BlockNoteRender editor={editor} editable projectId={null} onInsertLink={() => {}} linkPickerOpen={false} />
            </DatabaseBlockContext.Provider>
          </ThemeProvider>
        ) : (
          // The page's own frame (DatabasePage): from md up a table fills the panel's height and scrolls inside it.
          <div className="db-page flex min-w-0 flex-col" data-fill="" style={{ '--shell-h': '100dvh' } as CSSProperties}>
            <div className="db-page-body min-w-0 px-4 pt-6 sm:px-6">
              <DatabaseView data={{ database, views: [view], canEdit: true, canComment: true, request: {} }} view={view} />
            </div>
          </div>
        )}
      </WorkspaceContext>
    </MemoryRouter>
  </ConvexProvider>,
);
