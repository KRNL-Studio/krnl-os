import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { ImportExport } from '../../src/databases/ImportExport';
import type { Doc } from '../../convex/_generated/dataModel';
import '../../src/index.css';
import '../../src/mobile.css';

// Stands in for the database page's ⋯ menu, which opens the import with a mode.
function Harness() {
  const editable = !location.search.includes('viewer');
  const [mode, setMode] = useState<'import' | 'sheet' | null>(null);
  return (
    <>
      {editable && (
        <>
          <button onClick={() => setMode('import')}>Import CSV</button>
          <button onClick={() => setMode('sheet')}>Import from Google Sheets</button>
        </>
      )}
      <ImportExport
        mode={mode}
        onClose={() => setMode(null)}
        database={database}
        request={{}}
        visible={database.properties}
        editable={editable}
        imported={() => {}}
        members={[]}
      />
    </>
  );
}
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
      <Harness />
    </BrowserRouter>
  </ConvexProvider>,
);
