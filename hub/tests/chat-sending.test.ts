// A message on its way shows under a stand-in id, and the server's copy takes the same row (src/chat/sending.ts):
// the row keeps its key, and anything done to the message waits for the id the server gave it.
import { expect, test } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { isSending, rowKey, serverId, startSending } from '../src/chat/sending';

const id = (s: string) => s as Id<'messages'>;

test('the server copy keeps the row key its stand-in had', async () => {
  const a = startSending();
  const b = startSending();
  expect(a.id).not.toBe(b.id);
  expect(isSending(a.id)).toBe(true);
  expect(rowKey(a.id)).toBe(a.id);
  const waiting = serverId(a.id);
  a.landed(id('k57abc'));
  expect(rowKey('k57abc')).toBe(a.id);
  await expect(waiting).resolves.toBe('k57abc');
  await expect(serverId(a.id)).resolves.toBe('k57abc');
  // A message that was never on its way here is its own key and id.
  expect(rowKey('k99other')).toBe('k99other');
  expect(isSending('k99other')).toBe(false);
  await expect(serverId(id('k99other'))).resolves.toBe('k99other');
});

test('acting on a message whose send failed says so', async () => {
  const a = startSending();
  const waiting = serverId(a.id);
  a.failed(new Error('offline'));
  await expect(waiting).rejects.toThrow('offline');
  await expect(serverId(a.id)).rejects.toThrow('That message was not sent');
});
