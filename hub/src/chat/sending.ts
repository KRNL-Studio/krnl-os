import type { Id } from '../../convex/_generated/dataModel';

/*
 * Messages on their way. A sent message shows at once under a stand-in id ("sending-3"), and the server's copy
 * replaces it a moment later under its own id. The feed keys each row by the id it first had (`rowKey`), so the
 * row is the same row before and after: a menu, a delete question or an editor opened on it in that first second
 * stays open (QH-04). Anything that acts on the message asks for its server id (`serverId`), which waits for the
 * send when the message is still on its way.
 */

const STAND_IN = 'sending-';
let count = 0;
/** The server's id of each message sent from this tab, to the stand-in id it showed under first. */
const firstIds = new Map<string, string>();
/** Each stand-in id, to the server's id it gets. */
const landing = new Map<string, Promise<Id<'messages'>>>();
/** Each stand-in id whose message has landed, to its id on the server. */
const landedAs = new Map<string, Id<'messages'>>();

/** Whether this id is a stand-in for a message still on its way. */
export const isSending = (id: string) => id.startsWith(STAND_IN);

/** One message about to be sent: its stand-in id, and the two ends of its send. */
export function startSending() {
  const id = `${STAND_IN}${++count}` as Id<'messages'>;
  let land!: (id: Id<'messages'>) => void;
  let fail!: (e: unknown) => void;
  const landed = new Promise<Id<'messages'>>((resolve, reject) => {
    land = resolve;
    fail = reject;
  });
  // Nobody may be waiting for it; a failed send is reported where it was sent.
  landed.catch(() => {});
  landing.set(id, landed);
  return {
    id,
    /** The server took it: from now on its own id leads to the same row. */
    landed: (server: Id<'messages'>) => {
      firstIds.set(server, id);
      landedAs.set(id, server);
      land(server);
    },
    failed: (e: unknown) => {
      landing.delete(id);
      fail(e);
    },
  };
}

/** The key a message's row keeps for as long as it shows: the id it first showed under. */
export const rowKey = (id: string) => firstIds.get(id) ?? id;

/** The message's id on the server if it has one now, or null while it is still on its way (or never got one). */
export function knownId(id: Id<'messages'>): Id<'messages'> | null {
  return isSending(id) ? (landedAs.get(id) ?? null) : id;
}

/** The message's id on the server, once it has one. */
export function serverId(id: Id<'messages'>): Promise<Id<'messages'>> {
  if (!isSending(id)) return Promise.resolve(id);
  return landing.get(id) ?? Promise.reject(new Error('That message was not sent'));
}
