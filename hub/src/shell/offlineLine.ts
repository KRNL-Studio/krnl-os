import type { Locality } from './locality';

/** What the offline bar says. In a hosted workspace what is being written stays on the page, and nothing else can
 *  change until the network is back; the desktop app's Local home keeps its data on this computer. */
export function offlineLine(locality: Locality): string {
  return locality === 'local'
    ? 'You are offline. Your work here is saved on this computer.'
    : 'You are offline. What you write stays here.';
}
