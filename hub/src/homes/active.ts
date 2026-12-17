/* The open home's client, for code outside React (file uploads, downloads, file links). HomesRoot sets it when a
   home opens and clears it when it closes; with none set, requests go to the page's own API as they always did.
   Code that awaits should take the client once, before its first await (`activeHomeClient()`), and use that one
   throughout, so a home switched mid-way never gets the rest of the work. */
import type { ConvexReactClient } from '../backend/client';
import { LOCAL_HOME_ID } from './types';

let current: ConvexReactClient | null = null;

export function setActiveHomeClient(client: ConvexReactClient | null) {
  current = client;
}

/** Forget `client` as the open home's, unless another has already taken its place. */
export function clearActiveHomeClient(client: ConvexReactClient) {
  if (current === client) current = null;
}

/** The open home's client right now, or null outside HomesRoot. */
export function activeHomeClient(): ConvexReactClient | null {
  return current && !current.isClosed ? current : null;
}

/** The open home's id, Local outside HomesRoot. */
export function activeHomeId(): string {
  return current?.homeId ?? LOCAL_HOME_ID;
}

const apiBase = () => (import.meta.env.VITE_ATLAS_API_URL || '').replace(/\/+$/, '');

/** The address of `path` on the page's own API: where a request to the Local home goes (localTransport). */
export function pageApiUrl(path: string): string {
  return `${apiBase()}${path}`;
}

/** A request to `client`'s home, or to the page's own API with none. On a remote home its transport sets the
 *  sign-in, whatever `init` carries, and the request is aborted if that home closes. */
export function fetchOn(client: ConvexReactClient | null, path: string, init?: RequestInit): Promise<Response> {
  return client ? client.fetch(path, init) : fetch(`${apiBase()}${path}`, init);
}

/** A request to the open home. */
export function homeFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetchOn(activeHomeClient(), path, init);
}

/** Whether the open home is a remote one. */
export function activeHomeIsRemote(): boolean {
  return !!current?.transport.remote;
}

/** The origin of the open remote home's links, or null for the Local home. */
export function activeHomeOrigin(): string | null {
  return current?.transport.remote ? current.transport.origin : null;
}
