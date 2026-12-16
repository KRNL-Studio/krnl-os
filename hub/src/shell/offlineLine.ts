import type { Locality } from './locality';

/** What the offline bar says. A hosted workspace's changes wait for the network; the desktop app's Local home keeps
 *  its data on this computer, so nothing there waits to sync. */
export function offlineLine(locality: Locality): string {
  return locality === 'local'
    ? 'You are offline. Your work here is saved on this computer.'
    : 'You are offline. Changes will sync when you reconnect.';
}
