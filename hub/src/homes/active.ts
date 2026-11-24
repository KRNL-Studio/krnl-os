/* The open home's client, for code outside React (file uploads, file links). HomesRoot sets it when a home
   opens and clears it when it closes; with none set, requests go to the page's own API as they always did. */
import type { ConvexReactClient } from '../backend/client';

let current: ConvexReactClient | null = null;

export function setActiveHomeClient(client: ConvexReactClient | null) {
  current = client;
}

const apiBase = () => (import.meta.env.VITE_ATLAS_API_URL || '').replace(/\/+$/, '');

/** A request to the open home. On a remote home its transport sets the sign-in, whatever `init` carries. */
export function homeFetch(path: string, init?: RequestInit): Promise<Response> {
  return current ? current.fetch(path, init) : fetch(`${apiBase()}${path}`, init);
}

/** Whether the open home is a remote one. */
export function activeHomeIsRemote(): boolean {
  return !!current?.transport.remote;
}

/** The origin of the open remote home's links, or null for the Local home. */
export function activeHomeOrigin(): string | null {
  return current?.transport.remote ? current.transport.origin : null;
}
