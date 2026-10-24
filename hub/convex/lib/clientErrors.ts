// Error reports (KOB-39): what is kept of an error, and how two reports are recognised as the same one.
//
// Only the error message and where it happened are kept, and both are scrubbed first. A message can
// quote what a person typed (an address inside a database error, the value a check refused).

/** A message is cut to this many characters. */
export const MESSAGE_LIMIT = 500;
const ROUTE_LIMIT = 200;

const EMAIL = /[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A long run with a digit in it: an id, a token, a hash. Plain long words are left alone. */
const OPAQUE = /\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}\b/g;
const BEARER = /\bBearer\s+\S+/gi;
const QUERY_VALUE = /([?&][^=\s&#]+)=[^\s&#]*/g;
/** Convex's check message quotes the refused value between `Value:` and `Validator:`. */
const REFUSED_VALUE = /Value:[\s\S]*?(?=\s*Validator:)/g;

/** The engine's check of a call's arguments or result quotes them: `... expected a string, got {"name":"Ana"} (in issues:create)`. */
const VALIDATION_ERROR = /^(?:Argument|Returns)ValidationError:/;
const QUOTED_DATA = /\bgot\s[\s\S]*?(?=\s*\(in [^()\s]+\)\s*$|$)/;

/** The message with anything that identifies a person or a record taken out, cut to the limit. */
export function cleanMessage(message: string): string {
  return (VALIDATION_ERROR.test(message) ? message.replace(QUOTED_DATA, 'got [removed]') : message)
    .replace(REFUSED_VALUE, 'Value: [removed]')
    .replace(BEARER, 'Bearer [removed]')
    .replace(QUERY_VALUE, '$1=[removed]')
    .replace(EMAIL, '[email]')
    .replace(UUID, '[id]')
    .replace(OPAQUE, '[id]')
    .trim()
    .slice(0, MESSAGE_LIMIT);
}

const ID_SEGMENT = /^(?:\d+|[0-9a-f-]{8,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,})$/i;

/** The page or function an error came from, without what identifies a record: no query string, no
 *  fragment, and every id in a path as `:id` (`/w/:id/docs/:id`). A function path such as
 *  `issues:create` is kept as it is. */
export function cleanRoute(route: string): string {
  const path = route.split(/[?#]/)[0].slice(0, ROUTE_LIMIT);
  return cleanMessage(
    path
      .split('/')
      .map((part) => (ID_SEGMENT.test(part) ? ':id' : part))
      .join('/'),
  );
}

/** The same error from the same place is the same fingerprint, whatever numbers are in the message. */
export async function fingerprintOf(parts: {
  source: string;
  workspaceId?: string;
  message: string;
  route: string;
}): Promise<string> {
  const text = [parts.source, parts.workspaceId ?? '', parts.route, parts.message.replace(/\d+/g, '#')].join('\n');
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
