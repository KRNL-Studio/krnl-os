import { useEffect, useRef, useState } from 'react';
import { useConvex } from 'convex/react';
import { toast } from 'sonner';
import type { ShareLevel } from '../../shared/api';

/* Who KRNL Cloud lets in to this workspace, and how to change it (docs/cloud.md). Settings, People and the Share window both ask here. */

export type GuestPlaces = { limit: number; used: number; left: number };
type Change =
  | { action: 'invite'; email: string; role: string; member?: string; projects?: string[]; level?: ShareLevel }
  | { action: 'role'; id: string; role: string; projects?: string[]; level?: ShareLevel }
  | { action: 'remove'; id: string };
export type { Change as PeopleChange };

const path = '/api/cloud/people';
const changed = 'krnl.cloud.people';

/** Asks again, wherever the answer shows. */
const askPeopleAgain = () => void window.dispatchEvent(new Event(changed));

/** False when an open invitation was changed instead, which sends no second email. */
export async function changePeople(client: ReturnType<typeof useConvex>, change: Change): Promise<boolean> {
  const response = await client.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-KRNL-People': '1' },
    body: JSON.stringify(change),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? 'Could not update access. Please try again.');
  }
  if (response.status === 202) toast('Access will update when the workspace reconnects.');
  askPeopleAgain();
  return response.status !== 200;
}

/** What KRNL Cloud answers to `query`, or nothing to ask when it is null. Asked again when `key`, this page or another window changes it. */
export function useCloudPeople<T>(query: string | null, key = '') {
  const client = useConvex();
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // Refresh all open views, but only report a failed retry where it was requested.
  const requested = useRef(false);
  const retry = () => {
    requested.current = true;
    setRetrying(true);
    askPeopleAgain();
  };
  useEffect(() => {
    if (query === null) return;
    let current = 0;
    const refresh = async () => {
      const request = ++current;
      try {
        const res = await client.fetch(path + query);
        if (!res.ok) throw new Error();
        const answer = (await res.json()) as T;
        if (request === current) {
          setData(answer);
          setFailed(false);
        }
      } catch {
        if (request === current) {
          setFailed(true);
          if (requested.current) toast.error('KRNL Cloud still has not answered. Try again later.');
        }
      } finally {
        if (request === current && requested.current) {
          requested.current = false;
          setRetrying(false);
        }
      }
    };
    const run = () => void refresh();
    run();
    window.addEventListener(changed, run);
    window.addEventListener('focus', run);
    return () => {
      ++current;
      window.removeEventListener(changed, run);
      window.removeEventListener('focus', run);
    };
  }, [client, query, key]);
  return { data, failed, retry, retrying };
}
