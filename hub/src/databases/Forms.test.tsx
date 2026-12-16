// @vitest-environment happy-dom
// The form editor offered Move up on the first question, where there is nowhere to move it, and showed hidden
// defaults as a line of "Empty" that did not look like something to fill in.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import type { FormField } from '../../convex/databaseForms';
import { FormBuilder, Forms } from './Forms';

vi.mock('convex/react', () => ({
  useQuery: () => [],
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: async () => ({}) }),
}));

// Hosted unless a test says the workspace is the desktop's Local home.
const place = vi.hoisted((): { locality: 'hosted' | 'local' } => ({ locality: 'hosted' }));
vi.mock('@/shell/locality', async (original) => ({
  ...(await original<object>()),
  useLocality: () => place.locality,
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  place.locality = 'hosted';
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const database = {
  _id: 'db1' as Id<'databases'>,
  workspaceId: 'w1' as Id<'workspaces'>,
  name: 'Leads',
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'email', name: 'Email', type: 'email' },
    { id: 'budget', name: 'Budget', type: 'number' },
  ],
} as unknown as Doc<'databases'>;

const question = (propertyId: string, label: string): FormField => ({ propertyId, label, help: '', required: false });

function render(fields?: FormField[]) {
  const form = fields
    ? ({ _id: 'f1', name: 'Leads', fields, defaults: {} } as unknown as Doc<'databaseForms'>)
    : undefined;
  act(() => root.render(<FormBuilder database={database} form={form} saved={() => {}} />));
}

const moveUps = () => [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Move up');

test('a single question offers no Move up', () => {
  render();
  expect(host.querySelectorAll('ol > li')).toHaveLength(1);
  expect(moveUps()).toHaveLength(0);
});

test('only a question with one above it offers Move up', () => {
  render([question('title', 'Your name'), question('email', 'Your email')]);
  expect(moveUps()).toHaveLength(1);
  expect(moveUps()[0].closest('li')?.querySelector('input')?.value).toBe('Your email');
});

test('each hidden default is a framed field', () => {
  render([question('title', 'Your name')]);
  const frames = host.querySelectorAll('.db-form-default');
  expect(frames).toHaveLength(2);
  for (const frame of frames) expect(frame.querySelector('[aria-label^="Edit "]')).not.toBeNull();
});

// A Local home serves its forms only on this computer, so nothing there may call a link public.
test.each([
  ['hosted', 'Public links start off.', 'The public link stops'],
  ['local', 'Links start off.', 'The link stops'],
] as const)('in a %s workspace the form sheet says "%s"', (locality, intro, limit) => {
  place.locality = locality;
  act(() => root.render(<Forms database={database} open onOpenChange={() => {}} />));
  expect(document.body.textContent).toContain(`Collect responses as rows. ${intro}`);
  expect(document.body.textContent).toContain(limit);
});
