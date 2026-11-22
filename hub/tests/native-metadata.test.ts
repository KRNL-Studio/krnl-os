import { expect, test } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { metadataRequest } from '../src/docs/nativeMetadata';

const args = { docId: 'fixture' as Id<'docs'>, expectedMetadataVersion: 3, tags: ['draft'] };

test('web and single-device native metadata keep the same integer-version mutation', () => {
  expect(metadataRequest(args, false, undefined)).toEqual({ kind: 'legacy', args });
  expect(metadataRequest(args, true, { kind: 'standalone' })).toEqual({ kind: 'legacy', args });
});

test('a shared draft keeps the signed base it opened with', () => {
  expect(metadataRequest(args, true, { baseToken: 'new-frontier', waiting: false }, 'opened-frontier')).toEqual({
    kind: 'native', args: { ...args, baseToken: 'opened-frontier' },
  });
});

test('a native editor waits for an explicit mode and a complete base', () => {
  expect(() => metadataRequest(args, true, undefined)).toThrow(/still syncing/);
  expect(() => metadataRequest(args, true, { baseToken: 'partial', waiting: true })).toThrow(/still syncing/);
});
