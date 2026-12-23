import { useCallback, useEffect, useState } from 'react';

/** How a signed-out browser gets in here: with an account, through KRNL Cloud, with an access token, or only in the app on this
 *  computer. The core says which (krnl-api lib.rs, config), so a page never offers a way that is not there. */
export type WayIn = {
  signIn: 'account' | 'cloud' | 'token' | 'app';
  /** The one workspace at this address. A server that holds several names none. */
  workspace?: string;
};

const WAYS = new Set<unknown>(['account', 'cloud', 'token', 'app'] satisfies WayIn['signIn'][]);

export function readWayIn(body: unknown): WayIn | null {
  const { signIn, workspace } = (body ?? {}) as Record<string, unknown>;
  if (!WAYS.has(signIn)) return null;
  return { signIn: signIn as WayIn['signIn'], ...(typeof workspace === 'string' && workspace && { workspace }) };
}

let asked: Promise<WayIn | null> | undefined;
/** Null when the server does not answer, or is too old to say. A failure is asked again next time. */
export function wayIn(): Promise<WayIn | null> {
  asked ??= fetch('/api/config', { cache: 'no-store', credentials: 'omit' })
    .then(async (res) => (res.ok ? readWayIn(await res.json()) : null))
    .catch(() => null)
    .then((way) => {
      if (!way) asked = undefined;
      return way;
    });
  return asked;
}

/** Whether this address is one workspace's own, so its first page is the way into it and not the page about KRNL OS. */
export const isOwnDoor = (way: WayIn | null) => !!way?.workspace;

/** The way in, once the server has said: undefined while it is asked, null when it did not answer. */
export function useWayIn() {
  const [way, setWay] = useState<WayIn | null>();
  const ask = useCallback(() => {
    setWay(undefined);
    void wayIn().then(setWay);
  }, []);
  useEffect(() => {
    let here = true;
    void wayIn().then((found) => here && setWay(found));
    return () => void (here = false);
  }, []);
  return { way, ask };
}
