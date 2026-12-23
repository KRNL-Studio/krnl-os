import { useEffect, useState } from 'react';
import { cloudAccess, cloudAnswered, cloudAnswers } from './cloud';
import type { NativeBridge } from './native';

/** Whether KRNL Cloud's dashboard answers from this app (`cloudAnswers`): null while it is asked, false in an app
 *  without the commands, and false when `ask` is false. The question goes to KRNL Cloud over the network, so `ask`
 *  is true only once the person has chosen KRNL Cloud (the add dialog's host). Nothing asks it on its own. */
export function useCloudAnswers(bridge: NativeBridge | null, ask: boolean): boolean | null {
  // The answer that came for this bridge. Asking may start after the page (a host chosen), so nothing is decided
  // until then: a kept answer shows at once, and otherwise it is null while KRNL Cloud is asked.
  const [known, setKnown] = useState<{ bridge: NativeBridge; up: boolean } | null>(null);
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    void cloudAnswers(bridge).then((up) => live && setKnown({ bridge, up }));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
  if (!bridge || !ask) return false;
  return cloudAnswered(bridge) ?? (known?.bridge === bridge ? known.up : null);
}

/** Whether this app can sign in to KRNL Cloud: null while it is asked. An app without the commands says no.
 *  Only this device is asked (its keychain), never KRNL Cloud. */
export function useCloudCommands(bridge: NativeBridge | null, ask = true): boolean | null {
  // An app keeps its commands while it runs, so the answer is kept: a dialog opened again draws its host row at
  // once, rather than a moment after the rest of the form.
  const [available, setAvailable] = useState<boolean | null>(() =>
    bridge && ask ? (commandsKnown.get(bridge) ?? null) : false,
  );
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    const keep = (has: boolean) => {
      commandsKnown.set(bridge, has);
      if (live) setAvailable(has);
    };
    cloudAccess(bridge)
      .account({ list: false })
      .then((a) => keep(a !== 'unavailable'))
      .catch(() => keep(true));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
  return available;
}

const commandsKnown = new WeakMap<NativeBridge, boolean>();
