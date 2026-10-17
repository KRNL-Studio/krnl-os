export type CommandRequest = { type: 'wc:command'; id: string; command: string; args: Record<string, unknown> };
export function commandRequest(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  origin: string,
  source: Window | null,
): CommandRequest | null {
  if (!source || event.source !== source || event.origin !== origin) return null;
  const d = event.data;
  if (
    !d ||
    d.type !== 'wc:command' ||
    typeof d.id !== 'string' ||
    d.id.length > 100 ||
    typeof d.command !== 'string' ||
    d.command.length > 100 ||
    !d.args ||
    typeof d.args !== 'object' ||
    Array.isArray(d.args)
  )
    return null;
  return d;
}
