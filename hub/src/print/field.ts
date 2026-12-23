import fieldUrl from './field.bin?url';
import { unpackField, type Field } from './fieldFormat';

let loading: Promise<Field> | undefined;

/** The field, fetched and unpacked once for the page. A failed fetch is tried again by the next caller. */
export function loadField(): Promise<Field> {
  loading ??= (async () => {
    // The same kind of request as the page's preload link, or Safari downloads the file twice.
    const response = await fetch(fieldUrl, { mode: 'no-cors', credentials: 'include' });
    if (!response.ok || !response.body) throw new Error('The print field did not load');
    const stream = response.body.pipeThrough(new DecompressionStream('deflate-raw'));
    return unpackField(new Uint8Array(await new Response(stream).arrayBuffer()));
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
