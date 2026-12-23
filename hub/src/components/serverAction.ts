import { createContext, useContext } from 'react';

export const OFFLINE = "You're offline";

/** The desktop's own core still works without a network. A home that stops answering keeps the last page on screen. */
export function serverReason(local: boolean, online: boolean, answering: boolean) {
  if (!local && !online) return OFFLINE;
  if (!answering) return local ? 'Waiting for KRNL OS on this computer' : 'Cannot reach the server';
  return undefined;
}

export const ServerReason = createContext<string | undefined>(undefined);
export const useServerReason = () => useContext(ServerReason);
