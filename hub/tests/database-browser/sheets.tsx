import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { ImportExport } from '../../src/databases/ImportExport';
import type { Doc } from '../../convex/_generated/dataModel';
import '../../src/index.css';

const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
const database = {
  _id: 'database',
  _creationTime: 0,
  workspaceId: 'workspace',
  name: 'Sheet import',
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'number' },
  ],
} as Doc<'databases'>;
const root = createRoot(document.getElementById('root')!);
root.render(
  <ConvexProvider client={client}>
    <BrowserRouter>
      <ImportExport
        database={database}
        request={{}}
        visible={database.properties}
        editable={!location.search.includes('viewer')}
        imported={() => {}}
        members={[]}
      />
    </BrowserRouter>
  </ConvexProvider>,
);
