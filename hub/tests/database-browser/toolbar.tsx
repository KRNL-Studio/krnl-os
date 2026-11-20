import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { DatabaseView, type DatabaseData } from '../../src/databases/DatabasePage';
import { WorkspaceContext, type WorkspaceData } from '../../src/shell/workspace';
import '../../src/index.css';

const table = new URLSearchParams(location.search).has('table');
const database = {
  _id: 'database',
  workspaceId: 'workspace',
  name: 'Example',
  rowCount: table ? 120 : 1,
  properties: [{ id: 'title', name: 'Name', type: 'title' }],
} as DatabaseData['database'];
const view = {
  _id: 'view',
  name: 'List',
  type: table ? 'table' : 'list',
  config: table ? {} : { filters: { propertyId: 'title', op: 'contains', value: 'Example' } },
} as DatabaseData['views'][number];
const workspace = { workspace: { _id: 'workspace' }, me: { role: 'owner' }, projects: [] } as WorkspaceData;
const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });

createRoot(document.getElementById('root')!).render(
  <ConvexProvider client={client}>
    <MemoryRouter>
      <WorkspaceContext value={workspace}>
        <DatabaseView data={{ database, views: [view], canEdit: true, canComment: true, request: {} }} view={view} />
      </WorkspaceContext>
    </MemoryRouter>
  </ConvexProvider>,
);
