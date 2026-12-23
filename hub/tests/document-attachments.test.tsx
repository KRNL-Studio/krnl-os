import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { DocumentAttachments } from '../src/knowledge/DocumentAttachments';

vi.mock('../src/backend/react', () => ({
  useQuery: () => [
    { storageId: 'one', name: 'notes.txt', size: null },
    { storageId: 'two', name: 'plan.txt', size: 2048 },
  ],
  useConvex: () => ({}),
  useMutation: () => vi.fn(),
}));
vi.mock('../src/knowledge/attachments', () => ({ useDocumentAttachments: () => ({}) }));

test('a document distinguishes unknown sizes from empty files', () => {
  const html = renderToStaticMarkup(<DocumentAttachments docId={'doc' as never} canEdit={false} />);
  expect(html).toContain('Unknown size');
  expect(html).not.toContain('0 KB');
  expect(html).toContain('2 KB');
});
