// Deterministic local benchmark data, written through the production mutations.
import { newRoot, runMutation, type Identity } from '../server/engine/runtime';
import type { Id } from '../convex/_generated/dataModel';
import { automatic, type Property, type Values } from '../shared/databases';

export const benchmarkProperties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'notes', name: 'Notes', type: 'text' },
  { id: 'amount', name: 'Amount', type: 'number', settings: { format: 'currency', currency: '₹' } },
  {
    id: 'source',
    name: 'Source',
    type: 'select',
    settings: {
      options: [
        { id: 'in', name: 'Inbound', color: 'blue' },
        { id: 'out', name: 'Outbound', color: 'green' },
      ],
    },
  },
  {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] },
  },
  {
    id: 'status',
    name: 'Status',
    type: 'status',
    settings: {
      options: [
        { id: 'todo', name: 'New', color: 'blue', group: 'todo' },
        { id: 'doing', name: 'Contacted', color: 'orange', group: 'in_progress' },
        { id: 'done', name: 'Won', color: 'green', group: 'done' },
      ],
    },
  },
  { id: 'date', name: 'Date', type: 'date' },
  { id: 'person', name: 'Person', type: 'person' },
  { id: 'checked', name: 'Checked', type: 'checkbox' },
  { id: 'url', name: 'Website', type: 'url' },
  { id: 'email', name: 'Email', type: 'email' },
  { id: 'phone', name: 'Phone', type: 'phone' },
  { id: 'files', name: 'Files', type: 'files' },
  { id: 'created_time', name: 'Created', type: 'created_time' },
  { id: 'created_by', name: 'Created by', type: 'created_by' },
  { id: 'edited_time', name: 'Edited', type: 'edited_time' },
  { id: 'edited_by', name: 'Edited by', type: 'edited_by' },
  { id: 'unique', name: 'ID', type: 'unique_id', settings: { prefix: 'LEAD-' } },
  ...Array.from({ length: 7 }, (_, i) => ({ id: `n${i}`, name: `Number ${i + 1}`, type: 'number' as const })),
];
export function benchmarkValues(i: number): Values {
  return {
    title: `Lead ${String(i).padStart(5, '0')}`,
    notes: `Acme quote and call notes ${i}`,
    amount: i,
    source: i % 2 ? 'out' : 'in',
    tags: ['new'],
    status: ['todo', 'doing', 'done'][i % 3],
    date: { start: `2026-10-${String((i % 28) + 1).padStart(2, '0')}` },
    person: [],
    checked: i % 2 === 0,
    url: `https://example.com/leads/${i}`,
    email: `lead${i}@example.com`,
    phone: '+91 9876543210',
    files: [],
    ...Object.fromEntries(Array.from({ length: 7 }, (_, j) => [`n${j}`, (i * (j + 1)) % 10000])),
  };
}
export const importProperties = benchmarkProperties.filter((p) => !automatic(p.type));

export async function seedDatabase(identity: Identity) {
  const call = async (udfPath: string, args: Record<string, unknown>) => {
    const root = newRoot(identity);
    const result: unknown = await runMutation(root, { component: '', udfPath }, args);
    await Promise.allSettled(root.background);
    return result;
  };
  await call('users:ensure', {});
  const workspaceId = (await call('workspaces:create', { name: 'Database benchmark' })) as Id<'workspaces'>;
  const databaseId = (await call('databases:create', {
    workspaceId,
    name: '10,000 leads',
    properties: benchmarkProperties,
  })) as Id<'databases'>;
  const batchId = crypto.randomUUID();
  for (let offset = 0; offset < 10000; offset += 500)
    await call('databases:rowsAdd', {
      databaseId,
      rows: Array.from({ length: 500 }, (_, i) => benchmarkValues(offset + i)),
      batchId,
    });
  for (const view of [
    { name: 'Filtered', type: 'table', config: { filters: { propertyId: 'amount', op: 'gte', value: 5000 } } },
    { name: 'Sorted', type: 'table', config: { sorts: [{ propertyId: 'amount', direction: 'desc' }] } },
    { name: 'Grouped', type: 'table', config: { groupBy: 'status', totals: { amount: 'sum' } } },
    {
      name: 'Board',
      type: 'board',
      config: {
        filters: { propertyId: 'n0', op: 'lt', value: 1000 },
        groupBy: 'status',
        visibleProperties: ['title', 'amount', 'email'],
      },
    },
    { name: 'List', type: 'list', config: { visibleProperties: ['title', 'amount', 'status'] } },
    { name: 'Gallery', type: 'gallery', config: { visibleProperties: ['title', 'amount', 'status'] } },
    {
      name: 'Calendar',
      type: 'calendar',
      config: { settings: { dateProperty: 'date' }, visibleProperties: ['title', 'amount'] },
    },
  ])
    await call('databases:saveView', { databaseId, ...view });
  return { workspaceId, databaseId, rows: 10000, properties: benchmarkProperties.length };
}
