import { expect, test } from 'vitest';
import { signedBy } from '../src/lib/signed';

test('what an app did as a person names both, and what the person did names the person', () => {
  expect(signedBy({ mcpClient: 'Claude', mcpVia: 'Rohan' }, 'Rohan Rana')).toBe('Claude via Rohan');
  expect(signedBy({ mcpClient: 'Claude' }, 'Rohan')).toBe('Claude via Rohan');
  expect(signedBy({}, 'Rohan')).toBe('Rohan');
});
