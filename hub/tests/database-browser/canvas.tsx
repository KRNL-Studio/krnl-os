import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { ROW_HEIGHT } from '../../src/databases/rowLayout';
import { TableGrid } from '../../src/databases/TableGrid';
import { gridRelationChips } from '../../src/databases/gridLabels';
import type { DatabaseRow, Property, Values, ViewConfig } from '../../shared/databases';
import '../../src/index.css';
import '../../src/databases/databases.css';

const targets = ['Acme', 'Bee', 'Cobalt', 'Delta', 'Echo'].map((title, i) => ({
  id: `target-${i}`,
  title,
  href: `/rows/target-${i}`,
}));
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'rel', name: 'Companies', type: 'relation', settings: { relation: { databaseId: 'target-database' } } },
  { id: 'score', name: 'Score', type: 'formula', settings: { formula: { expression: '1 / 0', resultType: 'number' } } },
  { id: 'number', name: 'Amount', type: 'number' },
];
function App() {
  const location = useLocation();
  const [cards, setCards] = useState(false);
  const [editable, setEditable] = useState(true);
  const [opened, setOpened] = useState('');
  const [lastEdit, setLastEdit] = useState('');
  const [config, setConfig] = useState<ViewConfig>({ widths: { title: 240, rel: 360, score: 200, number: 180 } });
  const [rows, setRows] = useState<DatabaseRow[]>(() =>
    Array.from({ length: 100 }, (_, i) => ({
      _id: `source-${i}`,
      _creationTime: 0,
      workspaceId: 'workspace',
      databaseId: 'database',
      values: {
        title: `Lead ${i}`,
        rel: i === 2 ? targets.slice(0, 4).map((r) => r.id) : ['target-0', 'private-id'],
        score: i ? i * 2 : null,
        number: i,
      },
      order: i,
      sequence: i + 1,
      createdBy: 'owner',
      editedBy: 'owner',
      editedAt: 0,
      archived: false,
      searchText: `Lead ${i}`,
      relations: {
        rel: { rows: i === 2 ? targets.slice(0, 4) : targets.slice(0, 1), hidden: i === 2 ? 0 : 1, available: true },
      },
      computedErrors: i ? {} : { score: 'Division by zero' },
    })),
  );
  const edit = (row: DatabaseRow, values: Values) => {
    setLastEdit(JSON.stringify({ rowId: row._id, values }));
    setRows((rows) =>
      rows.map((r) =>
        r._id !== row._id
          ? r
          : {
              ...r,
              values: { ...r.values, ...values },
              relations:
                values.rel && Array.isArray(values.rel)
                  ? {
                      rel: {
                        rows: targets.filter((t) => (values.rel as string[]).includes(t.id)),
                        hidden: values.rel.filter((id) => !targets.some((t) => t.id === id)).length,
                        available: true,
                      },
                    }
                  : r.relations,
            },
      ),
    );
  };
  useEffect(() => {
    (window as unknown as { canvasQA: unknown }).canvasQA = {
      rowHeight: ROW_HEIGHT,
      chips: (index: number) => {
        const context = document.querySelector('canvas')!.getContext('2d')!;
        return gridRelationChips(
          rows[index],
          properties[1],
          config.widths!.rel,
          (text) => context.measureText(text).width,
          editable,
        );
      },
    };
  }, [rows, config.widths, editable]);
  return (
    <main className="p-4">
      <button onClick={() => setEditable((value) => !value)}>Toggle editing</button>
      <button
        onClick={() =>
          setRows((rows) =>
            rows.map((row, i) =>
              i === 0
                ? { ...row, contextOnly: true, hasChildren: true }
                : i === 1
                  ? { ...row, parentId: rows[0]._id, ancestors: [rows[0]._id] }
                  : row,
            ),
          )
        }
      >
        Enable hierarchy
      </button>
      <button onClick={() => setCards(!cards)}>{cards ? 'Table' : 'Cards'}</button>
      <output id="mode">{editable ? 'Editor' : 'Viewer'}</output>
      <output id="location">{location.pathname}</output>
      <output id="opened">{opened}</output>
      <output id="last-edit">{lastEdit}</output>
      <TableGrid
        cards={cards}
        rows={rows}
        offset={0}
        properties={properties}
        config={config}
        metadata={{ rows, total: rows.length, cursor: null, groups: [], aggregates: {} }}
        editable={editable}
        members={[]}
        loading={false}
        hasMore={false}
        loadMore={() => {}}
        edit={edit}
        paste={() => {}}
        open={(r) => setOpened(r._id)}
        configure={setConfig}
      />
    </main>
  );
}
const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
createRoot(document.getElementById('root')!).render(
  <ConvexProvider client={client}>
    <MemoryRouter>
      <App />
    </MemoryRouter>
  </ConvexProvider>,
);
