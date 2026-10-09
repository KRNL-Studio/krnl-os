// Offline interaction fixture. The production grid, canvas, cells and menus are
// real; mutation transport records arguments (engine tests cover their effects).
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { ConvexProvider, type ConvexReactClient } from '../../src/backend/react';
import { getFunctionName } from 'convex/server';
import { TableGrid } from '../../src/databases/TableGrid';
import type { Id } from '../../convex/_generated/dataModel';
import type { DatabaseRow, Property, Values } from '../../shared/databases';
import '../../src/index.css';
import '../../src/databases/databases.css';

const calls: { path: string; args: unknown }[] = [];
const events: { kind: string; row?: string; values?: Values; start?: number; rows?: string[] }[] = [];
const client = {
  mutation: async (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    calls.push({ path: getFunctionName(ref), args });
    return { ids: ['created'] };
  },
} as unknown as ConvexReactClient;
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
  ...Array.from({ length: 5 }, (_, i) => ({ id: `note${i}`, name: `Note ${i}`, type: 'text' as const })),
];
const rows: DatabaseRow[] = Array.from({ length: 500 }, (_, i) => ({
  _id: `row${i}`,
  _creationTime: Date.now() - (i === 3 ? 1000 : 120000),
  databaseId: 'database',
  workspaceId: 'workspace',
  values: {
    title:
      i === 0 ? 'Parent A' : i === 1 ? 'Child A' : i === 2 ? 'Grandchild A' : i === 3 ? 'Fresh root B' : `Root ${i}`,
    amount: i,
    note0: 'Some text',
  },
  order: i,
  createdBy: 'owner',
  editedBy: 'owner',
  editedAt: Date.now(),
  archived: false,
  sequence: i + 1,
  searchText: '',
  ...(i === 0
    ? { hasChildren: true, contextOnly: true }
    : i === 1
      ? { parentId: 'row0', ancestors: ['row0'], hasChildren: true }
      : i === 2
        ? { parentId: 'row1', ancestors: ['row0', 'row1'] }
        : {}),
}));
const root = createRoot(document.getElementById('root')!);
let version = 0;
function render(frozen = 1, editable = true) {
  calls.length = 0;
  events.length = 0;
  root.render(
    <ConvexProvider client={client}>
      <MemoryRouter>
        <main className="p-6">
          <h1>Database canvas interaction check</h1>
          <TableGrid
            key={++version}
            databaseId={'database' as Id<'databases'>}
            rows={rows}
            offset={0}
            properties={properties}
            config={{ frozen, widths: { title: 300 } }}
            metadata={{ rows, total: 499, cursor: null, groups: [], aggregates: {} }}
            editable={editable}
            members={[]}
            loading={false}
            hasMore={false}
            loadMore={() => {}}
            edit={(row, values) => events.push({ kind: 'edit', row: row._id, values })}
            paste={(selected, start, values) =>
              events.push({ kind: 'paste', rows: selected.map((r) => r._id), start, values: values[0] })
            }
            open={(row) => events.push({ kind: 'open', row: row._id })}
            configure={() => {}}
          />
        </main>
      </MemoryRouter>
    </ConvexProvider>,
  );
}
Object.assign(window, { subitemsQC: { render, calls, events } });
render();
