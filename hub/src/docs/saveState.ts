/** A blank title saves as "Untitled", so the two are the same title. */
export function normalizeTitle(value: string) {
  return value.trim() || 'Untitled';
}

/**
 * What a change of the server's title does to the title field the reader may be typing in:
 * - `same`: nothing changed.
 * - `echo`: this is our own save coming back; the field already shows it.
 * - `take`: the field was clean, so it follows the server.
 * - `offer`: the reader has unsaved typing; keep it and offer the new title instead.
 */
export function serverTitleChange(draft: string, previous: string, next: string): 'same' | 'echo' | 'take' | 'offer' {
  if (previous === next) return 'same';
  if (normalizeTitle(draft) === normalizeTitle(next)) return 'echo';
  if (normalizeTitle(draft) === normalizeTitle(previous)) return 'take';
  return 'offer';
}

/**
 * Resolves once `pending()` is false. Rejects when that takes longer than `timeoutMs`: the
 * edits behind it have not reached the server, so the caller must not discard them.
 */
export function untilSaved(pending: () => boolean, timeoutMs = 10_000, intervalMs = 150): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (!pending()) return resolve();
      if (Date.now() - started > timeoutMs)
        return reject(new Error('Some edits have not saved yet. Wait a moment, then try again.'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}
