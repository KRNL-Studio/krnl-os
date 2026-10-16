// Mutations in different workspaces abort each other under SERIALIZABLE, although they share no
// rows. docs/contention.md (at the repository root) explains why (Postgres's predicate locks cover whole pages of the one
// `documents` table and its indexes) and what could be done about it.
//
// `test.fails` keeps the reproduction in the suite: it passes while the aborts happen, and starts
// failing once a fix removes them, as a prompt to make it an ordinary test.
import { expect, test } from 'vitest';
import { api } from '../convex/_generated/api';
import { setup, signIn } from '../tests/setup';
import { conflicts } from './engine/runtime';

test.fails('posts in two workspaces at the same moment do not abort each other', async () => {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  const sam = await signIn(t, 'Sam');
  const general = async (as: typeof rohit, name: string) => {
    const ws = await as.mutation(api.workspaces.create, { name });
    return (await as.query(api.workspaces.get, { workspaceId: ws }))!.channels.find((c) => !c.projectId)!._id;
  };
  const krnl = await general(rohit, 'KRNL');
  const studio = await general(sam, 'Studio');
  conflicts.clear();
  for (let i = 0; i < 20; i++) {
    await Promise.all([
      rohit.mutation(api.messages.send, { channelId: krnl, body: `krnl ${i}` }),
      sam.mutation(api.messages.send, { channelId: studio, body: `studio ${i}` }),
    ]);
  }
  // Every post lands in the end (the engine retries), but each retry was a wasted transaction.
  expect(conflicts.get('app') ?? 0).toBe(0);
});
